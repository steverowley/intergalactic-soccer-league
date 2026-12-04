// ── match/api/seasonCups.ts ──────────────────────────────────────────────────
// The two cups of one season, shaped for the season page: each round's ties
// with club names, the 90-minute score, how the tie was won (including a
// penalty shootout) and the champion once the Final is decided.
//
// Three public reads through the read cache (competitions, matches, teams),
// whatever the number of ties. The bracket JSON on `competitions.bracket` is
// the source of truth for who plays whom, who went through and how; match
// rows add the scores and kickoffs.

import type { PublicReadClient } from '@shared/supabase/publicReadClient';
import type { Shootout, StoredBracket } from '../logic/cupDraw';

/** One tie of a cup round, ready to render. */
export interface SeasonCupTie {
  /** Match row id once the fixture exists, else null (clubs still to come). */
  matchId: string | null;
  homeTeamId: string | null;
  awayTeamId: string | null;
  /** Club names; null while the club is still to be decided. */
  homeName: string | null;
  awayName: string | null;
  /** 90-minute score, null until full time. */
  homeScore: number | null;
  awayScore: number | null;
  /** Kickoff ISO, null before the fixture exists. */
  scheduledAt: string | null;
  /** Club that went through, null while undecided. */
  winnerTeamId: string | null;
  /** The shootout when a level match was settled on penalties. */
  shootout: Shootout | null;
}

/** One round of a cup. */
export interface SeasonCupRound {
  name: string;
  ties: SeasonCupTie[];
}

/** One cup of the season. */
export interface SeasonCup {
  id: string;
  name: string;
  status: string;
  championTeamId: string | null;
  championName: string | null;
  /** Rounds in playing order; empty before the cup is drawn. */
  rounds: SeasonCupRound[];
}

/** The competitions columns this read uses. */
export interface CupCompetitionRow {
  id: string;
  name: string;
  status: string;
  bracket: unknown;
}

/** The matches columns this read uses. */
export interface CupScoreRow {
  id: string;
  home_score: number | null;
  away_score: number | null;
  status: string;
  scheduled_at: string | null;
}

/** Celestial Cup first, then the Solar Shield, then anything else by name. */
function cupOrder(name: string): number {
  if (name.includes('Celestial')) return 0;
  if (name.includes('Shield')) return 1;
  return 2;
}

/**
 * Pure: shape cup competitions, their match rows and club names into
 * {@link SeasonCup}s. Scores show only once a match is completed (a live row
 * withholds its score until full time).
 *
 * @param comps    Cup competitions of the season.
 * @param matches  Match rows of those competitions.
 * @param names    Club id to name.
 */
export function buildSeasonCups(
  comps: readonly CupCompetitionRow[],
  matches: readonly CupScoreRow[],
  names: ReadonlyMap<string, string>,
): SeasonCup[] {
  const byId = new Map(matches.map((m) => [m.id, m]));
  const name = (id: string | null): string | null => (id ? names.get(id) ?? id : null);

  return [...comps]
    .sort((a, b) => cupOrder(a.name) - cupOrder(b.name) || a.name.localeCompare(b.name))
    .map((c) => {
      const bracket = (c.bracket ?? null) as StoredBracket | null;
      const rounds: SeasonCupRound[] = (bracket?.rounds ?? [])
        .slice()
        .sort((a, b) => a.round_number - b.round_number)
        .map((r) => ({
          name: r.name,
          ties: r.matches.map((m) => {
            const row = m.match_db_id ? byId.get(m.match_db_id) : undefined;
            const done = row?.status === 'completed';
            return {
              matchId: m.match_db_id,
              homeTeamId: m.home_team_id,
              awayTeamId: m.away_team_id,
              homeName: name(m.home_team_id),
              awayName: name(m.away_team_id),
              homeScore: done ? row?.home_score ?? null : null,
              awayScore: done ? row?.away_score ?? null : null,
              scheduledAt: row?.scheduled_at ?? null,
              winnerTeamId: m.winner_team_id,
              shootout: m.shootout ?? null,
            };
          }),
        }));
      const championTeamId = bracket?.champion_team_id ?? null;
      return {
        id: c.id,
        name: c.name,
        status: c.status,
        championTeamId,
        championName: name(championTeamId),
        rounds,
      };
    });
}

/**
 * Read the season's cups for the season page. Returns [] on any read error
 * (the page then simply shows no cups section).
 *
 * @param db        Public read client (through the read cache).
 * @param seasonId  Season UUID.
 */
export async function getSeasonCups(db: PublicReadClient, seasonId: string): Promise<SeasonCup[]> {
  const { data: comps, error } = await db
    .from('competitions')
    .select('id, name, status, bracket')
    .eq('season_id', seasonId)
    .eq('type', 'cup');
  if (error || !comps || comps.length === 0) return [];

  const ids = comps.map((c) => c.id);
  const [{ data: matches }, { data: teams }] = await Promise.all([
    db
      .from('matches')
      .select('id, home_score, away_score, status, scheduled_at')
      .in('competition_id', ids),
    db.from('teams').select('id, name'),
  ]);

  const names = new Map((teams ?? []).map((t) => [t.id, t.name]));
  return buildSeasonCups(
    comps as unknown as CupCompetitionRow[],
    (matches ?? []) as unknown as CupScoreRow[],
    names,
  );
}
