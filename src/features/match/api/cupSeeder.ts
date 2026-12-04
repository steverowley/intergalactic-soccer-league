// ── match/api/cupSeeder.ts ────────────────────────────────────────────────────
// WHY: After Season 1's league phase finishes, the top 3 finishers in each of
// the 4 round-robin leagues qualify for the Celestial Cup; 4th–6th go to the
// Solar Shield. This module is the bridge between league standings and a
// playable knockout: it queries standings, applies the 1..12 seeding rule,
// runs `drawSingleElim()` to build the bracket, persists the JSON to
// `competitions.bracket`, inserts the First Round fixtures, and (later)
// advances the bracket as each match completes, through to the Final.
//
// SEEDING RULE (deterministic across the 4 leagues):
//   For each league, the top finisher is seeded ahead of the runner-up, etc.
//   Then leagues are interleaved in a fixed order so the Rocky Inner #1 is
//   the overall #1 seed, the Gas/Ice Giants #1 is #2, the Asteroid Belt #1 is
//   #3, the Kuiper Belt #1 is #4, then Rocky Inner #2 is #5, and so on.
//   This produces a stable seed list of length 12 (Celestial: positions 1–3
//   per league; Shield: 4th–6th per league).
//
// DB WRITES (seeding):
//   1. INSERT INTO matches (...) the First Round fixtures, in one insert, at
//      the next matchday time (12:00 UTC) with the in-round stagger. Later
//      rounds are inserted by `advanceCupBracket` as winners emerge: the
//      matches table has a UNIQUE(competition_id, home_team_id, away_team_id)
//      index, so TBD placeholder rows cannot be pre-inserted.
//   2. INSERT INTO competition_teams (...) for all 12 qualifiers, with
//      `seeding` set to their bracket seed.
//   3. UPDATE competitions SET bracket = <full JSON with match ids>,
//      status = 'active'.
//
// ADVANCING: `advanceCupBracket` runs the pure `progressBracket`
// (logic/cupProgress.ts) over the stored bracket and every match row of the
// cup: it decides finished ties (a level match by a seeded penalty shootout),
// creates the fixtures now ready, and on the Final records the champion and
// sets the competition to 'completed'.
//
// IDEMPOTENCY: Re-seeding a competition that already has a bracket is a no-op.
// Advancing works from every row of the cup, adopts existing fixtures and
// never re-decides a tie, so repeated or missed runs converge.

import type { IslSupabaseClient } from '@shared/supabase/client';
import type { Json, TablesUpdate } from '@/types/database';
import {
  drawSingleElim,
  type BracketTeam,
  type StoredBracket,
} from '../logic/cupDraw';
import {
  CUP_KICKOFF_STAGGER_MS,
  progressBracket,
  type CupMatchRow,
  type DecidedTie,
  type PendingCupFixture,
} from '../logic/cupProgress';

// ── Constants ────────────────────────────────────────────────────────────────

/**
 * Canonical ISL league order, by stable `teams.league_id` slug. This is the
 * order in which league standings are interleaved into the cup seed list
 * (Rocky Inner #1 = overall seed 1, Gas/Ice Giants #1 = seed 2, etc.), so it
 * is load-bearing: changing it would reshuffle every bracket.
 *
 * It MUST equal the order of the old hardcoded `LEAGUE_COMPETITION_IDS`
 * (Rocky Inner → Gas/Ice Giants → Asteroid Belt → Kuiper Belt). The third
 * slug is `outer-reaches`, which is the slug carrying the Asteroid Belt clubs
 * (see src/data/leagueData.ts). Season-scoped league competitions are sorted
 * by their `league_id`'s index here before seeding, so the qualifier
 * interleaving is byte-identical to the Season-1 hardcoded path.
 */
const LEAGUE_ID_ORDER = ['rocky-inner', 'gas-giants', 'outer-reaches', 'kuiper-belt'] as const;

/**
 * Offset of each cup's kickoffs after the matchday time. The Celestial Cup
 * starts on the matchday time and the Solar Shield half a stagger step later,
 * so the two cups' ties interleave (one kickoff every 7.5 minutes) the way the
 * four leagues interleave theirs, instead of two sims starting at once.
 */
const CUP_KICKOFF_OFFSET_MS = {
  celestial: 0,
  shield: Math.floor(CUP_KICKOFF_STAGGER_MS / 2),
} as const;

// ── Standings query ──────────────────────────────────────────────────────────

interface MatchRow {
  home_team_id: string;
  away_team_id: string;
  home_score: number;
  away_score: number;
}

/** One row in the league table. Teams sorted descending by points → GD → GF. */
interface StandingRow {
  team_id: string;
  team_name: string;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  gf: number;
  ga: number;
  gd: number;
  points: number;
}

/**
 * Pure standings calculator. Takes raw completed-match rows and a team-name
 * lookup, returns sorted standings. Mirrors the JS `getStandings()` algorithm
 * in `src/lib/supabase.js:666–725` exactly: 3/1/0 points, tiebreaker chain
 * points → goal difference → goals scored.
 *
 * Extracted from the DB call so it can be unit-tested without Supabase.
 */
function computeStandings(matches: MatchRow[], teamNames: Map<string, string>): StandingRow[] {
  const table = new Map<string, StandingRow>();

  const ensure = (teamId: string): StandingRow => {
    let row = table.get(teamId);
    if (!row) {
      row = {
        team_id: teamId,
        team_name: teamNames.get(teamId) ?? teamId,
        played: 0,
        won: 0,
        drawn: 0,
        lost: 0,
        gf: 0,
        ga: 0,
        gd: 0,
        points: 0,
      };
      table.set(teamId, row);
    }
    return row;
  };

  for (const m of matches) {
    const h = ensure(m.home_team_id);
    const a = ensure(m.away_team_id);

    h.played++;
    a.played++;
    h.gf += m.home_score;
    h.ga += m.away_score;
    a.gf += m.away_score;
    a.ga += m.home_score;

    if (m.home_score > m.away_score) {
      h.won++;
      h.points += 3;
      a.lost++;
    } else if (m.home_score < m.away_score) {
      a.won++;
      a.points += 3;
      h.lost++;
    } else {
      h.drawn++;
      h.points++;
      a.drawn++;
      a.points++;
    }
  }

  return [...table.values()]
    .map((r) => ({ ...r, gd: r.gf - r.ga }))
    .sort((a, b) => b.points - a.points || b.gd - a.gd || b.gf - a.gf);
}

/**
 * Fetch completed matches + team names for one league competition, then
 * compute its standings via `computeStandings()`.
 */
async function getLeagueStandings(
  db: IslSupabaseClient,
  competitionId: string,
): Promise<StandingRow[]> {
  const { data, error } = await db
    .from('matches')
    .select(
      'home_team_id, away_team_id, home_score, away_score,' +
        ' home_team:teams!matches_home_team_id_fkey(id, name),' +
        ' away_team:teams!matches_away_team_id_fkey(id, name)',
    )
    .eq('competition_id', competitionId)
    .eq('status', 'completed');

  if (error) {
    console.warn(`[getLeagueStandings] ${competitionId} failed:`, error.message);
    return [];
  }

  type Joined = MatchRow & {
    home_team: { id: string; name: string } | null;
    away_team: { id: string; name: string } | null;
  };
  // The typed PostgREST parser can't resolve the aliased FK joins
  // (`home_team:teams!...`) back to a generated shape; runtime returns
  // the Joined shape, so narrow via unknown.
  const rows = (data ?? []) as unknown as Joined[];

  const teamNames = new Map<string, string>();
  for (const r of rows) {
    if (r.home_team) teamNames.set(r.home_team.id, r.home_team.name);
    if (r.away_team) teamNames.set(r.away_team.id, r.away_team.name);
  }

  return computeStandings(rows, teamNames);
}

// ── Qualifier selection ──────────────────────────────────────────────────────

/**
 * Build the seeded qualifier list for one cup tier across all 4 leagues.
 *
 * @param leagueStandings Each league's full sorted standings.
 * @param positions       1-indexed positions to take per league:
 *                        Celestial = [1,2,3]; Shield = [4,5,6].
 * @returns               12 BracketTeam rows with seeds 1..12. League #1
 *                        finishers occupy seeds 1..4 (one per league); league
 *                        #2 finishers occupy seeds 5..8; and so on. The interleaving
 *                        ensures league strength is balanced across the
 *                        bracket halves.
 */
function buildQualifierSeeding(
  leagueStandings: StandingRow[][],
  positions: number[],
): BracketTeam[] {
  const out: BracketTeam[] = [];
  let seed = 1;
  for (const pos of positions) {
    for (const standings of leagueStandings) {
      // Position is 1-indexed; convert to array index. Skip if league is short.
      const row = standings[pos - 1];
      if (!row) continue;
      out.push({ team_id: row.team_id, team_name: row.team_name, seed });
      seed++;
    }
  }
  return out;
}

// ── Match insertion ──────────────────────────────────────────────────────────

/** The `matches` columns `progressBracket` reads. */
const CUP_MATCH_COLUMNS =
  'id, home_team_id, away_team_id, home_score, away_score, status, scheduled_at, sim_seed';

/**
 * Read every match row of one cup competition (at most 11 for a 12-club cup)
 * in a single query. Returns null on error so the caller skips this pass
 * rather than act on a partial picture.
 */
async function readCupMatches(
  db: IslSupabaseClient,
  competitionId: string,
): Promise<CupMatchRow[] | null> {
  const { data, error } = await db
    .from('matches')
    .select(CUP_MATCH_COLUMNS)
    .eq('competition_id', competitionId);
  if (error) {
    console.warn(`[readCupMatches] ${competitionId} failed:`, error.message);
    return null;
  }
  return (data ?? []) as unknown as CupMatchRow[];
}

/**
 * Insert the fixtures `progressBracket` asked for, in ONE insert, and return
 * the new rows. A conflict (the pair already exists: a concurrent run got
 * there first) or any other failure returns [] and is healed by the caller's
 * re-read: `progressBracket` adopts an existing row for a known pair.
 */
async function insertCupFixtures(
  db: IslSupabaseClient,
  competitionId: string,
  fixtures: readonly PendingCupFixture[],
): Promise<CupMatchRow[]> {
  if (fixtures.length === 0) return [];
  const { data, error } = await db
    .from('matches')
    .insert(
      fixtures.map((f) => ({
        competition_id: competitionId,
        home_team_id: f.home_team_id,
        away_team_id: f.away_team_id,
        round: f.round_name,
        status: 'scheduled',
        scheduled_at: f.scheduled_at,
      })),
    )
    .select(CUP_MATCH_COLUMNS);
  if (error) {
    console.warn(`[insertCupFixtures] ${competitionId} failed:`, error.message);
    return [];
  }
  return (data ?? []) as unknown as CupMatchRow[];
}

/**
 * Insert competition_teams rows for the qualifiers. Each row carries the
 * team's `seeding` so the cup page UI can render seeds without recomputing.
 */
async function insertCompetitionTeams(
  db: IslSupabaseClient,
  competitionId: string,
  teams: BracketTeam[],
): Promise<void> {
  if (teams.length === 0) return;
  const rows = teams.map((t) => ({
    competition_id: competitionId,
    team_id: t.team_id,
    seeding: t.seed,
  }));
  const { error } = await db
    .from('competition_teams')
    .upsert(rows, { onConflict: 'competition_id,team_id' });
  if (error) {
    console.warn(`[insertCompetitionTeams] ${competitionId} failed:`, error.message);
  }
}

// ── Bracket persistence ──────────────────────────────────────────────────────

/**
 * Write the full bracket JSON (and optionally a new status) to the
 * competitions row.
 *
 * @param status  'active' when seeding, 'completed' once the champion is
 *                known, null to leave the status alone.
 */
async function writeBracket(
  db: IslSupabaseClient,
  competitionId: string,
  bracket: StoredBracket,
  status: 'active' | 'completed' | null,
): Promise<void> {
  // Typed as the generated Update row rather than Record<string, unknown>:
  // supabase-js 2.118 rejects excess/loose properties on update payloads, so an
  // index-signature object no longer satisfies it.
  const update: TablesUpdate<'competitions'> = { bracket: bracket as unknown as Json };
  if (status !== null) update.status = status;
  const { error } = await db.from('competitions').update(update).eq('id', competitionId);
  if (error) {
    console.warn(`[writeBracket] ${competitionId} failed:`, error.message);
  }
}

/**
 * Read the stored bracket JSON for a competition. Returns null if the
 * competition has not been seeded yet (bracket column is NULL).
 *
 * Brackets drawn before kickoffs were staggered per cup carry no
 * `kickoff_offset_ms`; it is filled here from the cup's name (the Solar
 * Shield sits half a stagger step after the Celestial Cup) so their later
 * rounds still interleave instead of kicking off at the same instant.
 */
async function readBracket(
  db: IslSupabaseClient,
  competitionId: string,
): Promise<StoredBracket | null> {
  const { data, error } = await db
    .from('competitions')
    .select('bracket, name')
    .eq('id', competitionId)
    .single();
  if (error || !data) return null;
  const row = data as { bracket?: StoredBracket | null; name?: string | null };
  const bracket = row.bracket ?? null;
  if (bracket && bracket.kickoff_offset_ms === undefined) {
    bracket.kickoff_offset_ms = (row.name ?? '').includes('Shield')
      ? CUP_KICKOFF_OFFSET_MS.shield
      : CUP_KICKOFF_OFFSET_MS.celestial;
  }
  return bracket;
}

// ── Public: seed one cup ─────────────────────────────────────────────────────

/**
 * Result of seeding one cup competition.
 */
export interface SeedCupResult {
  competitionId: string;
  status: 'seeded' | 'already_seeded' | 'no_qualifiers';
  qualifiers: number;
  round1Matches: number;
}

/**
 * Seed one cup competition: draw the bracket, insert competition_teams +
 * Round 1 matches, persist the bracket JSON, and flip the competition status
 * to 'active'.
 *
 * Idempotent: if the competition already has a stored bracket, returns
 * `already_seeded` without re-running the draw.
 *
 * @param db             Injected Supabase client.
 * @param competitionId  Cup competition UUID (Celestial or Solar Shield).
 * @param qualifiers     Pre-seeded BracketTeam list, length up to 16.
 * @param drawSeedSalt   Salt string for `drawSingleElim()` determinism.
 *                       Recommended: `${seasonId}:celestial` etc.
 * @param kickoffOffsetMs  This cup's offset after the matchday time.
 * @param nowMs          Current time (ms); the First Round is played on the
 *                       next matchday at least CUP_MIN_LEAD_MS away.
 */
async function seedOneCup(
  db: IslSupabaseClient,
  competitionId: string,
  qualifiers: BracketTeam[],
  drawSeedSalt: string,
  kickoffOffsetMs: number,
  nowMs: number,
): Promise<SeedCupResult> {
  if (qualifiers.length < 2) {
    return {
      competitionId,
      status: 'no_qualifiers',
      qualifiers: qualifiers.length,
      round1Matches: 0,
    };
  }

  const existing = await readBracket(db, competitionId);
  if (existing) {
    return {
      competitionId,
      status: 'already_seeded',
      qualifiers: qualifiers.length,
      round1Matches: existing.rounds[0]?.matches.length ?? 0,
    };
  }

  // Pure draw: yields full StoredBracket with TBD slots in later rounds. The
  // kickoff stagger and this cup's offset are stored with it so every later
  // round is scheduled the same way.
  const drawn = drawSingleElim(drawSeedSalt, qualifiers);
  drawn.kickoff_stagger_ms = CUP_KICKOFF_STAGGER_MS;
  drawn.kickoff_offset_ms = kickoffOffsetMs;

  // The progress rule lists the First Round fixtures (both clubs known, no
  // row yet) with their matchday kickoffs; insert them in one go, then run it
  // again over the inserted rows so the bracket records their ids.
  const first = progressBracket(drawn, [], nowMs);
  const inserted = await insertCupFixtures(db, competitionId, first.fixtures);
  const rows = inserted.length === first.fixtures.length
    ? inserted
    : (await readCupMatches(db, competitionId)) ?? inserted;
  const { bracket } = progressBracket(first.bracket, rows, nowMs);

  await insertCompetitionTeams(db, competitionId, qualifiers);
  await writeBracket(db, competitionId, bracket, 'active');

  return {
    competitionId,
    status: 'seeded',
    qualifiers: qualifiers.length,
    round1Matches: bracket.rounds[0]?.matches.filter((m) => m.match_db_id !== null).length ?? 0,
  };
}

// ── Season-scoped competition resolution ──────────────────────────────────────

/**
 * Resolve the 4 league competition IDs for a given season, sorted into the
 * canonical {@link LEAGUE_ID_ORDER}.
 *
 * WHY: the seeder used to read a hardcoded list of Season-1 league UUIDs, so it
 * only ever worked for Season 1. Season 2+ competitions get fresh random UUIDs
 * (see seasonRollover.ts), so we resolve them dynamically by
 * `(season_id, type='league')` and re-impose the canonical league order: the
 * downstream qualifier interleaving depends on that order, NOT on row order.
 *
 * Any competition whose `league_id` is not one of the four canonical slugs is
 * dropped (defensive: keeps a stray row from skewing the seeds). Returns []
 * on DB error or empty result so the caller degrades gracefully.
 *
 * Exported for unit testing (no live DB exists for the worker path).
 *
 * @param db        Injected Supabase client.
 * @param seasonId  Season UUID to resolve league competitions for.
 * @returns         Up to 4 competition IDs in canonical league order.
 */
export async function resolveSeasonLeagueCompIds(
  db: IslSupabaseClient,
  seasonId: string,
): Promise<string[]> {
  const { data, error } = await db
    .from('competitions')
    .select('id, league_id')
    .eq('season_id', seasonId)
    .eq('type', 'league');

  if (error) {
    console.warn(`[resolveSeasonLeagueCompIds] ${seasonId} failed:`, error.message);
    return [];
  }

  type Row = { id: string; league_id: string | null };
  const rows = (data ?? []) as Row[];

  // Keep only canonical leagues, then sort by their canonical index so the
  // interleaving (Rocky Inner #1 → seed 1, …) matches the old hardcoded path.
  return rows
    .filter(
      (r) => r.league_id !== null && (LEAGUE_ID_ORDER as readonly string[]).includes(r.league_id),
    )
    .sort(
      (a, b) =>
        (LEAGUE_ID_ORDER as readonly string[]).indexOf(a.league_id as string) -
        (LEAGUE_ID_ORDER as readonly string[]).indexOf(b.league_id as string),
    )
    .map((r) => r.id);
}

/**
 * Resolve a season's two cup competition IDs by NAME.
 *
 * WHY name-matching (not a hardcoded UUID): Season 2+ cup rows carry fresh
 * random UUIDs but a stable, name-derived label. seasonRollover names them
 * `Celestial Cup: Season N (YYYY)` / `Solar Shield: Season N (YYYY)`; Season 1 uses the
 * bare `Celestial Cup` / `Solar Shield`. Substring matching covers both.
 *
 * A name containing "Celestial" maps to `celestialId`; a name containing
 * "Shield" (matches both "Solar Shield" and any future shield variant) maps to
 * `shieldId`. Either is null when no matching cup row exists for the season.
 *
 * Exported for unit testing.
 *
 * @param db        Injected Supabase client.
 * @param seasonId  Season UUID to resolve cup competitions for.
 * @returns         `{ celestialId, shieldId }`, each null when unresolved.
 */
export async function resolveSeasonCupCompIds(
  db: IslSupabaseClient,
  seasonId: string,
): Promise<{ celestialId: string | null; shieldId: string | null }> {
  const { data, error } = await db
    .from('competitions')
    .select('id, name')
    .eq('season_id', seasonId)
    .eq('type', 'cup');

  if (error) {
    console.warn(`[resolveSeasonCupCompIds] ${seasonId} failed:`, error.message);
    return { celestialId: null, shieldId: null };
  }

  type Row = { id: string; name: string | null };
  const rows = (data ?? []) as Row[];

  let celestialId: string | null = null;
  let shieldId: string | null = null;
  for (const r of rows) {
    const name = r.name ?? '';
    if (celestialId === null && name.includes('Celestial')) celestialId = r.id;
    else if (shieldId === null && name.includes('Shield')) shieldId = r.id;
  }
  return { celestialId, shieldId };
}

// ── Public: seed both cups for a season ──────────────────────────────────────

/**
 * Result of seeding both Celestial Cup and Solar Shield for a season.
 */
export interface SeedSeasonCupsResult {
  celestial: SeedCupResult;
  solarShield: SeedCupResult;
}

/**
 * SeedCupResult for a cup tier whose competition row could not be resolved for
 * the season (e.g. a missing or misnamed cup competition). Carries an empty
 * competitionId and `no_qualifiers` so the return type stays valid and the
 * caller's logging/accounting still sees a row instead of a crash.
 */
function unresolvedCupResult(): SeedCupResult {
  return { competitionId: '', status: 'no_qualifiers', qualifiers: 0, round1Matches: 0 };
}

/**
 * Seed both Celestial Cup (top 3 per league) and Solar Shield (4th–6th per
 * league) for a season. Resolves the season's OWN league + cup competitions
 * dynamically (works for any season, not just Season 1), reads each league's
 * current standings, splits qualifiers, draws both brackets, and persists
 * everything.
 *
 * Idempotent: re-running for the same season is a no-op for any cup that
 * already has a stored bracket.
 *
 * If a cup competition cannot be resolved for the season, that tier returns an
 * {@link unresolvedCupResult} (a `no_qualifiers` row, logged) instead of
 * crashing; the other tier still seeds.
 *
 * @param db        Injected Supabase client.
 * @param seasonId  Season UUID (used to resolve competitions + as the draw salt).
 * @param nowMs     Current time (ms); injectable for tests.
 */
export async function seedCupCompetitions(
  db: IslSupabaseClient,
  seasonId: string,
  nowMs: number = Date.now(),
): Promise<SeedSeasonCupsResult> {
  // Resolve THIS season's league competitions (in canonical order) and pull
  // their standings in parallel, preserving the resolved order.
  const leagueCompIds = await resolveSeasonLeagueCompIds(db, seasonId);
  const allStandings = await Promise.all(leagueCompIds.map((id) => getLeagueStandings(db, id)));

  const celestialQualifiers = buildQualifierSeeding(allStandings, [1, 2, 3]);
  const solarShieldQualifiers = buildQualifierSeeding(allStandings, [4, 5, 6]);

  // Resolve THIS season's cup competitions by name (fresh UUIDs each season).
  const { celestialId, shieldId } = await resolveSeasonCupCompIds(db, seasonId);

  if (celestialId === null) {
    console.warn(`[seedCupCompetitions] no Celestial Cup competition for season ${seasonId}`);
  }
  if (shieldId === null) {
    console.warn(`[seedCupCompetitions] no Solar Shield competition for season ${seasonId}`);
  }

  const [celestial, solarShield] = await Promise.all([
    celestialId !== null
      ? seedOneCup(db, celestialId, celestialQualifiers, `${seasonId}:celestial`, CUP_KICKOFF_OFFSET_MS.celestial, nowMs)
      : Promise.resolve(unresolvedCupResult()),
    shieldId !== null
      ? seedOneCup(db, shieldId, solarShieldQualifiers, `${seasonId}:shield`, CUP_KICKOFF_OFFSET_MS.shield, nowMs)
      : Promise.resolve(unresolvedCupResult()),
  ]);

  return { celestial, solarShield };
}

// ── advanceCupBracket ────────────────────────────────────────────────────────

/** What one advance pass did to a cup. */
export interface AdvanceCupResult {
  /** The cup competition. */
  competitionId: string;
  /** Ties decided in this pass (score or penalties). */
  decided: DecidedTie[];
  /** Fixtures created in this pass. */
  fixturesCreated: number;
  /** The cup winner once the Final is decided, else null. */
  championTeamId: string | null;
}

/**
 * Move one cup forward from the truth in the database: call after any cup
 * match completes (the match worker does, for every published match).
 *
 *   1. Reads the stored bracket and every match row of the competition (two
 *      small queries, however many ties are pending).
 *   2. Runs the pure `progressBracket`: decides finished ties (a level match
 *      goes to a seeded penalty shootout), slots winners forward and lists
 *      the fixtures now ready, each at its matchday kickoff.
 *   3. Inserts those fixtures in ONE insert and records their ids.
 *   4. Writes the bracket back; once the Final is decided it also records
 *      the champion and flips the competition to 'completed'.
 *
 * Idempotent and self-healing: a tie keeps its first decision, an existing
 * fixture is adopted rather than recreated, and a pass that was missed (a
 * crash, a lost write) is caught up by the next one, because each pass works
 * from every row of the cup rather than from the single match that finished.
 *
 * @param db             Injected Supabase client (service role in the worker).
 * @param competitionId  The finished match's competition.
 * @param nowMs          Current time (ms); injectable for tests.
 * @returns              What changed, or null when the competition has no
 *                       bracket (a league match) or a read failed.
 */
export async function advanceCupBracket(
  db: IslSupabaseClient,
  competitionId: string,
  nowMs: number = Date.now(),
): Promise<AdvanceCupResult | null> {
  const stored = await readBracket(db, competitionId);
  if (!stored) return null;
  const rows = await readCupMatches(db, competitionId);
  if (!rows) return null;

  const first = progressBracket(stored, rows, nowMs);
  const inserted = await insertCupFixtures(db, competitionId, first.fixtures);
  let allRows = [...rows, ...inserted];
  if (inserted.length !== first.fixtures.length) {
    // A conflict or failure: re-read so any row a concurrent run created is
    // adopted; anything still missing is created by the next pass.
    allRows = (await readCupMatches(db, competitionId)) ?? allRows;
  }
  const done = progressBracket(first.bracket, allRows, nowMs);

  const changed = JSON.stringify(done.bracket) !== JSON.stringify(stored);
  if (changed) {
    await writeBracket(db, competitionId, done.bracket, done.championTeamId ? 'completed' : null);
  }

  return {
    competitionId,
    decided: first.decided,
    fixturesCreated: inserted.length,
    championTeamId: done.championTeamId,
  };
}
