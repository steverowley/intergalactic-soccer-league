// ── match-worker/cupProgress.ts ─────────────────────────────────────────────────
// Verbatim copy of src/features/match/logic/cupProgress.ts so the Deno worker can use it
// (the worker cannot import from src/). Code is identical to the src copy;
// only comments may differ. twinParity.test.ts fails if the code drifts.
//
// WHY: a cup bracket (cupDraw.ts) only says who COULD meet whom. This module
// is the pure rule for everything after the draw: deciding each finished tie,
// settling a level knockout match with a penalty shootout, slotting winners
// into the next round, choosing which fixtures to create and when they kick
// off, and naming the champion once the Final is decided.
//
// Before this existed, a cup match that ended level had no winner at all: the
// worker logged "draws are not simulated yet" and left the bracket untouched,
// so every tie that fed from it never got created. Season 2's Celestial Cup
// stopped after a First Round 2-2 and two 1-1 Quarter Finals; no cup in any
// season ever reached a Semi Final.
//
// DESIGN: `progressBracket` is a pure function of (stored bracket, the cup's
// match rows, now). It is idempotent: a tie already decided keeps its stored
// winner, and a fixture whose pair already exists in the rows is adopted
// (its id recorded) instead of being created twice. So the caller can run it
// after every cup result, run it again after inserting the fixtures it asked
// for, and a missed or lost run is healed by the next one.
//
// SHOOTOUT: the match engine has no extra time or shootout, and the owner's
// rule is that the engine itself never rolls outcomes. So a level knockout
// match is settled here, outside the engine, after the 90 minutes are final:
// a standard shootout (a toss for who kicks first, five kicks each in turn,
// stopping as soon as one side cannot catch up, then sudden death) where each
// kick goes in at the real-world shootout conversion rate. It is seeded from
// the match's recorded `sim_seed` and id, so the same match always produces
// the same shootout, and the full kick sequence is stored in the bracket so
// the site can say "won 4-3 on penalties". The 90-minute score is never
// changed, so wagers still settle on the 90 minutes as before.
//
// KICKOFFS: every cup fixture kicks off at the league's matchday time
// (matchdayTime.ts, 12:00 UTC) on the matchday after the ties that feed it,
// staggered within the matchday like the league, never "now + 24 hours".
//
// TWIN: copied verbatim (code-only) to supabase/functions/match-worker/
// cupProgress.ts; twinParity.test.ts holds the two equal.

import type { Shootout, StoredBracket, StoredBracketMatch } from './cupDraw.ts';
import { matchdayTimeOn, nextMatchdayTime } from './matchdayTime.ts';

// ── Constants ────────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Share of shootout kicks that are scored. Large studies of professional
 * shootouts put conversion at roughly three in four (about 0.75 to 0.78), so
 * five-kick shootouts mostly end 5-4, 4-3 or 3-2 and some go to sudden death.
 */
export const SHOOTOUT_CONVERSION = 0.76;

/** Kicks each side takes before sudden death. */
export const SHOOTOUT_KICKS = 5;

/**
 * Hard stop for sudden death. A sudden-death round stays level about 64% of
 * the time, so 200 rounds is never reached in practice (0.64^200 is about
 * 1e-39); it only guarantees the loop terminates.
 */
const SUDDEN_DEATH_CAP = 200;

/**
 * Least notice a new cup fixture gets: it never kicks off within 6 hours of
 * being created. Cups are seeded the moment the last league match finishes
 * (around 13:20 UTC on the final league matchday), so the First Round lands
 * on the next day's matchday time rather than a few minutes later.
 */
export const CUP_MIN_LEAD_MS = 6 * 60 * 60 * 1000;

/**
 * Gap between kickoffs within one cup round, the same 15 minutes the league
 * uses (ROLLOVER_KICKOFF_STAGGER_MS in scripts/enact-due-seasons.ts), so the
 * worker claims a trickle rather than a whole round at once.
 */
export const CUP_KICKOFF_STAGGER_MS = 15 * 60 * 1000;

// ── Types ────────────────────────────────────────────────────────────────────

/** The `matches` columns the progress rule needs, for one cup's matches. */
export interface CupMatchRow {
  id: string;
  home_team_id: string;
  away_team_id: string;
  home_score: number | null;
  away_score: number | null;
  status: string;
  scheduled_at: string | null;
  sim_seed: number | null;
}

/** A fixture the caller should insert into `matches`. */
export interface PendingCupFixture {
  round_number: number;
  round_name: string;
  slot: number;
  home_team_id: string;
  away_team_id: string;
  /** ISO kickoff at the matchday time plus the in-round stagger. */
  scheduled_at: string;
}

/** A tie this pass decided (for logging and narratives). */
export interface DecidedTie {
  match_id: string;
  round_name: string;
  winner_team_id: string;
  decided_by: 'score' | 'penalties';
  shootout: Shootout | null;
}

/** Everything one progress pass produced. */
export interface BracketProgress {
  /** The updated bracket (a copy; the input is not mutated). */
  bracket: StoredBracket;
  /** Fixtures whose two clubs are now known and which have no row yet. */
  fixtures: PendingCupFixture[];
  /** Ties decided in this pass. */
  decided: DecidedTie[];
  /** The cup winner once the Final is decided, else null. */
  championTeamId: string | null;
}

// ── Seeded randomness for the shootout ───────────────────────────────────────

/**
 * 32-bit FNV-1a hash of a string: a stable seed from the match id and its
 * recorded sim seed.
 */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** mulberry32: a small, fast, well-mixed 32-bit generator returning [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The shootout seed for one match: its id plus the sim seed the worker
 * recorded at claim time (null for matches completed without a simulation,
 * which then hash on the id alone).
 */
export function shootoutSeed(matchId: string, simSeed: number | null): number {
  return fnv1a(`shootout:${matchId}:${simSeed ?? 'none'}`);
}

/**
 * Play a penalty shootout from a seed. Pure and deterministic: the same seed
 * always gives the same kicks.
 *
 * Rules (IFAB Law 10): a toss decides who kicks first; the sides alternate
 * for five kicks each, stopping as soon as one side cannot catch up with the
 * kicks it has left; if still level after five each, sudden death in pairs
 * until one side scores and the other misses.
 *
 * @param seed  32-bit seed, normally from {@link shootoutSeed}.
 * @returns     The shootout, never level.
 */
export function playShootout(seed: number): Shootout {
  const rng = mulberry32(seed);
  const first: 'home' | 'away' = rng() < 0.5 ? 'home' : 'away';
  const kicks: Record<'home' | 'away', boolean[]> = { home: [], away: [] };
  const goals = { home: 0, away: 0 };
  const order: Array<'home' | 'away'> = first === 'home' ? ['home', 'away'] : ['away', 'home'];

  const kick = (side: 'home' | 'away'): void => {
    const scored = rng() < SHOOTOUT_CONVERSION;
    kicks[side].push(scored);
    if (scored) goals[side]++;
  };
  // A side is out of reach when even scoring every kick it has left in the
  // first five cannot level the other side's tally.
  const settled = (): boolean => {
    const homeLeft = SHOOTOUT_KICKS - kicks.home.length;
    const awayLeft = SHOOTOUT_KICKS - kicks.away.length;
    return goals.home + homeLeft < goals.away || goals.away + awayLeft < goals.home;
  };

  let done = false;
  for (let i = 0; i < SHOOTOUT_KICKS && !done; i++) {
    for (const side of order) {
      kick(side);
      if (settled()) {
        done = true;
        break;
      }
    }
  }
  for (let round = 0; goals.home === goals.away && round < SUDDEN_DEATH_CAP; round++) {
    for (const side of order) kick(side);
  }
  // Unreachable in practice (see SUDDEN_DEATH_CAP); keeps the result decisive.
  if (goals.home === goals.away) {
    kicks[order[0]!].push(true);
    goals[order[0]!]++;
  }

  return {
    home: goals.home,
    away: goals.away,
    first,
    home_kicks: kicks.home,
    away_kicks: kicks.away,
  };
}

// ── Kickoff scheduling ───────────────────────────────────────────────────────

/**
 * The matchday (12:00 UTC) a cup fixture is played on.
 *
 * A fixture fed by earlier ties is played on the matchday after the latest of
 * them, so a round follows the previous one day by day. A First Round fixture
 * (no feeders) takes the next matchday. Either way it never kicks off sooner
 * than {@link CUP_MIN_LEAD_MS} from now, so a late result (a worker backlog)
 * moves the tie to the next matchday instead of into the past.
 *
 * @param feederKickoffsMs  Kickoffs (ms) of the ties that feed this fixture.
 * @param nowMs             Current time (ms).
 * @returns                 The matchday time (ms) to play on.
 */
export function cupMatchdayMs(feederKickoffsMs: number[], nowMs: number): number {
  const earliest = nextMatchdayTime(nowMs + CUP_MIN_LEAD_MS);
  if (feederKickoffsMs.length === 0) return earliest;
  const dayAfterFeeders = matchdayTimeOn(Math.max(...feederKickoffsMs)) + DAY_MS;
  return Math.max(dayAfterFeeders, earliest);
}

/**
 * Kickoff of one cup fixture: its matchday time, plus the cup's offset (so
 * the two cups interleave), plus one stagger step per slot in the round.
 */
export function cupKickoffMs(
  matchdayMs: number,
  slot: number,
  staggerMs: number,
  offsetMs: number,
): number {
  return matchdayMs + offsetMs + slot * staggerMs;
}

// ── Progress ─────────────────────────────────────────────────────────────────

/** Key for a fixture pair, matching the matches_fixture_unique index. */
function pairKey(home: string, away: string): string {
  return `${home}|${away}`;
}

/**
 * Settle one finished match: the higher score wins; a level score goes to a
 * shootout seeded from the match.
 */
function decide(row: CupMatchRow): { winner: string; by: 'score' | 'penalties'; shootout: Shootout | null } {
  const home = row.home_score ?? 0;
  const away = row.away_score ?? 0;
  if (home > away) return { winner: row.home_team_id, by: 'score', shootout: null };
  if (away > home) return { winner: row.away_team_id, by: 'score', shootout: null };
  const shootout = playShootout(shootoutSeed(row.id, row.sim_seed));
  return {
    winner: shootout.home > shootout.away ? row.home_team_id : row.away_team_id,
    by: 'penalties',
    shootout,
  };
}

/**
 * Move a cup forward as far as its results allow. Pure and idempotent.
 *
 * In round order it: fills each tie's clubs from the winners of the ties that
 * feed it; adopts an existing match row for a tie whose two clubs are known
 * (so a fixture is never created twice); decides every completed tie that has
 * no winner yet (shootout if level); lists the ties whose clubs are known but
 * have no row as fixtures to create, with their kickoff; and names the
 * champion when the Final is decided.
 *
 * @param stored  The bracket as stored on `competitions.bracket`.
 * @param rows    Every `matches` row of this cup competition.
 * @param nowMs   Current time (ms), for scheduling only.
 * @returns       The updated bracket copy, fixtures to insert, ties decided
 *                in this pass and the champion (or null).
 */
export function progressBracket(
  stored: StoredBracket,
  rows: readonly CupMatchRow[],
  nowMs: number,
): BracketProgress {
  const bracket = JSON.parse(JSON.stringify(stored)) as StoredBracket;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const byPair = new Map(rows.map((r) => [pairKey(r.home_team_id, r.away_team_id), r]));
  const staggerMs = bracket.kickoff_stagger_ms ?? CUP_KICKOFF_STAGGER_MS;
  const offsetMs = bracket.kickoff_offset_ms ?? 0;

  const fixtures: PendingCupFixture[] = [];
  const decided: DecidedTie[] = [];

  const feeder = (round: number | null, slot: number | null): StoredBracketMatch | null => {
    if (round === null || slot === null) return null;
    const r = bracket.rounds.find((x) => x.round_number === round);
    return r?.matches.find((m) => m.slot === slot) ?? null;
  };
  const kickoffOf = (m: StoredBracketMatch | null): number | null => {
    if (!m?.match_db_id) return null;
    const at = byId.get(m.match_db_id)?.scheduled_at;
    const ms = at ? Date.parse(at) : Number.NaN;
    return Number.isNaN(ms) ? null : ms;
  };

  const rounds = [...bracket.rounds].sort((a, b) => a.round_number - b.round_number);
  for (const round of rounds) {
    for (const m of round.matches) {
      // 1. Clubs from the ties that feed this one.
      const homeFeeder = feeder(m.home_from_round, m.home_from_slot);
      const awayFeeder = feeder(m.away_from_round, m.away_from_slot);
      if (m.home_team_id === null && homeFeeder?.winner_team_id) m.home_team_id = homeFeeder.winner_team_id;
      if (m.away_team_id === null && awayFeeder?.winner_team_id) m.away_team_id = awayFeeder.winner_team_id;
      if (m.home_team_id === null || m.away_team_id === null) continue;

      // 2. Adopt an existing row for this pair (heals a lost bracket write).
      if (m.match_db_id === null) {
        const existing = byPair.get(pairKey(m.home_team_id, m.away_team_id));
        if (existing) m.match_db_id = existing.id;
      }

      // 3. No row yet: ask the caller to create it.
      if (m.match_db_id === null) {
        const feeders = [kickoffOf(homeFeeder), kickoffOf(awayFeeder)].filter(
          (x): x is number => x !== null,
        );
        const day = cupMatchdayMs(feeders, nowMs);
        fixtures.push({
          round_number: round.round_number,
          round_name: round.name,
          slot: m.slot,
          home_team_id: m.home_team_id,
          away_team_id: m.away_team_id,
          scheduled_at: new Date(cupKickoffMs(day, m.slot, staggerMs, offsetMs)).toISOString(),
        });
        continue;
      }

      // 4. Decide a finished tie once; a stored winner is never re-decided.
      if (m.winner_team_id !== null) continue;
      const row = byId.get(m.match_db_id);
      if (!row || row.status !== 'completed') continue;
      const result = decide(row);
      m.winner_team_id = result.winner;
      m.decided_by = result.by;
      m.shootout = result.shootout;
      decided.push({
        match_id: row.id,
        round_name: round.name,
        winner_team_id: result.winner,
        decided_by: result.by,
        shootout: result.shootout,
      });
    }
  }

  const final = rounds[rounds.length - 1]?.matches[0] ?? null;
  const championTeamId = final?.winner_team_id ?? null;
  bracket.champion_team_id = championTeamId;

  return { bracket, fixtures, decided, championTeamId };
}
