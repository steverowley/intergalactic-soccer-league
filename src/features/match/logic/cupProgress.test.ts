// ── cupProgress tests ────────────────────────────────────────────────────────
// The pure rule that carries a cup from its draw to one champion: deciding
// ties (a level match by penalty shootout), slotting winners forward,
// scheduling at the matchday time, adopting existing rows and naming the
// champion. Every bracket size the league can produce is played to the end.

import { describe, it, expect } from 'vitest';

import { drawSingleElim, type BracketTeam, type StoredBracket } from './cupDraw';
import {
  CUP_KICKOFF_STAGGER_MS,
  CUP_MIN_LEAD_MS,
  SHOOTOUT_CONVERSION,
  cupMatchdayMs,
  playShootout,
  progressBracket,
  shootoutSeed,
  type CupMatchRow,
} from './cupProgress';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function makeTeams(n: number): BracketTeam[] {
  return Array.from({ length: n }, (_, i) => ({
    team_id: `team-${String(i + 1).padStart(2, '0')}`,
    team_name: `Team ${i + 1}`,
    seed: i + 1,
  }));
}

type Scorer = (row: CupMatchRow, index: number) => [number, number];

/**
 * Play a cup to the end the way the worker does: run the progress rule,
 * "insert" the fixtures it asks for, run it again to record their ids, play
 * every scheduled match with `scorer`, move the clock past the round, repeat.
 */
function playOut(bracket: StoredBracket, scorer: Scorer, startMs: number) {
  const rows: CupMatchRow[] = [];
  let b = bracket;
  let now = startMs;
  let played = 0;
  for (let step = 0; step < 30; step++) {
    const first = progressBracket(b, rows, now);
    for (const f of first.fixtures) {
      rows.push({
        id: `match-${rows.length}`,
        home_team_id: f.home_team_id,
        away_team_id: f.away_team_id,
        home_score: null,
        away_score: null,
        status: 'scheduled',
        scheduled_at: f.scheduled_at,
        sim_seed: 7_000 + rows.length,
      });
    }
    const second = progressBracket(first.bracket, rows, now);
    expect(second.fixtures).toEqual([]);
    b = second.bracket;
    if (second.championTeamId) return { bracket: b, rows, champion: second.championTeamId };

    const pending = rows.filter((r) => r.status === 'scheduled');
    if (pending.length === 0) throw new Error('cup stalled: nothing scheduled and no champion');
    for (const r of pending) {
      const [h, a] = scorer(r, played++);
      r.home_score = h;
      r.away_score = a;
      r.status = 'completed';
    }
    now = Math.max(...pending.map((r) => Date.parse(r.scheduled_at!))) + 30 * MINUTE;
  }
  throw new Error('cup never finished');
}

/** Every third match ends level, so shootouts are exercised in every run. */
const someDraws: Scorer = (_r, i) => (i % 3 === 0 ? [1, 1] : i % 3 === 1 ? [2, 0] : [0, 1]);
const allDraws: Scorer = () => [2, 2];

const START = Date.parse('2026-12-22T13:20:00Z');

// ── Shootout ─────────────────────────────────────────────────────────────────

describe('playShootout', () => {
  it('is deterministic for a seed and never ends level', () => {
    for (let seed = 0; seed < 500; seed++) {
      const a = playShootout(seed);
      expect(playShootout(seed)).toEqual(a);
      expect(a.home).not.toBe(a.away);
      expect(a.home).toBe(a.home_kicks.filter(Boolean).length);
      expect(a.away).toBe(a.away_kicks.filter(Boolean).length);
    }
  });

  it('follows the kick order: alternate, stop when out of reach, then sudden death in pairs', () => {
    for (let seed = 0; seed < 2000; seed++) {
      const s = playShootout(seed);
      const firstKicks = s.first === 'home' ? s.home_kicks : s.away_kicks;
      const secondKicks = s.first === 'home' ? s.away_kicks : s.home_kicks;
      // The first kicker has taken the same number of kicks or one more.
      expect(firstKicks.length - secondKicks.length).toBeGreaterThanOrEqual(0);
      expect(firstKicks.length - secondKicks.length).toBeLessThanOrEqual(1);
      if (firstKicks.length > 5) {
        // Sudden death: both kick every round, so the counts match.
        expect(firstKicks.length).toBe(secondKicks.length);
        // Level after five each.
        expect(firstKicks.slice(0, 5).filter(Boolean).length).toBe(secondKicks.slice(0, 5).filter(Boolean).length);
      }
    }
  });

  it('looks like real shootouts over many matches', () => {
    let kicks = 0;
    let scored = 0;
    let suddenDeath = 0;
    let homeFirst = 0;
    const n = 4000;
    for (let seed = 0; seed < n; seed++) {
      const s = playShootout(shootoutSeed(`m-${seed}`, seed));
      kicks += s.home_kicks.length + s.away_kicks.length;
      scored += s.home + s.away;
      if (s.home_kicks.length > 5) suddenDeath++;
      if (s.first === 'home') homeFirst++;
    }
    expect(scored / kicks).toBeGreaterThan(SHOOTOUT_CONVERSION - 0.03);
    expect(scored / kicks).toBeLessThan(SHOOTOUT_CONVERSION + 0.03);
    // About a quarter of shootouts are level after five kicks each.
    expect(suddenDeath / n).toBeGreaterThan(0.15);
    expect(suddenDeath / n).toBeLessThan(0.35);
    // The toss is fair.
    expect(homeFirst / n).toBeGreaterThan(0.45);
    expect(homeFirst / n).toBeLessThan(0.55);
  });

  it('seeds from the match id and its recorded sim seed', () => {
    expect(shootoutSeed('a', 1)).toBe(shootoutSeed('a', 1));
    expect(shootoutSeed('a', 1)).not.toBe(shootoutSeed('a', 2));
    expect(shootoutSeed('a', null)).not.toBe(shootoutSeed('b', null));
  });
});

// ── Full runs to one champion ────────────────────────────────────────────────

describe('progressBracket plays every cup to a single champion', () => {
  it.each([2, 3, 5, 7, 8, 9, 11, 12, 16])('%i entrants: n - 1 matches, one champion', (n) => {
    const drawn = drawSingleElim('s', makeTeams(n));
    for (const scorer of [someDraws, allDraws]) {
      const { bracket, rows, champion } = playOut(drawn, scorer, START);
      expect(rows).toHaveLength(n - 1);
      expect(rows.every((r) => r.status === 'completed')).toBe(true);
      // Every tie has a winner and the champion won the Final.
      for (const round of bracket.rounds) {
        for (const m of round.matches) expect(m.winner_team_id).not.toBeNull();
      }
      const final = bracket.rounds.at(-1)!;
      expect(final.name).toBe('Final');
      expect(final.matches).toHaveLength(1);
      expect(final.matches[0]!.winner_team_id).toBe(champion);
      expect(bracket.champion_team_id).toBe(champion);
      // No club plays twice in a round, and a beaten club never plays again.
      const out = new Set<string>();
      for (const round of bracket.rounds) {
        for (const m of round.matches) {
          expect(out.has(m.home_team_id!)).toBe(false);
          expect(out.has(m.away_team_id!)).toBe(false);
          out.add(m.winner_team_id === m.home_team_id ? m.away_team_id! : m.home_team_id!);
        }
      }
      expect(out.size).toBe(n - 1);
    }
  });

  it('12 entrants (the cups): First Round 4, Quarter Final 4, Semi Final 2, Final 1', () => {
    const { rows } = playOut(drawSingleElim('season:celestial', makeTeams(12)), someDraws, START);
    expect(rows.map((r) => r.id)).toHaveLength(11);
    const drawn = drawSingleElim('season:celestial', makeTeams(12));
    expect(drawn.rounds.map((r) => [r.name, r.matches.length])).toEqual([
      ['First Round', 4],
      ['Quarter Final', 4],
      ['Semi Final', 2],
      ['Final', 1],
    ]);
    expect(drawn.total_matches).toBe(11);
  });
});

// ── A level knockout match ───────────────────────────────────────────────────

describe('a level knockout match', () => {
  const drawn = drawSingleElim('s', makeTeams(2));
  const row: CupMatchRow = {
    id: 'final-1',
    home_team_id: 'team-01',
    away_team_id: 'team-02',
    home_score: 1,
    away_score: 1,
    status: 'completed',
    scheduled_at: '2026-12-23T12:00:00.000Z',
    sim_seed: 123456,
  };

  it('is won on penalties, recorded with the full shootout', () => {
    const p = progressBracket(drawn, [row], START);
    const m = p.bracket.rounds[0]!.matches[0]!;
    expect(m.decided_by).toBe('penalties');
    expect(m.shootout).toEqual(playShootout(shootoutSeed('final-1', 123456)));
    const s = m.shootout!;
    expect(m.winner_team_id).toBe(s.home > s.away ? 'team-01' : 'team-02');
    expect(p.championTeamId).toBe(m.winner_team_id);
    expect(p.decided).toHaveLength(1);
    expect(p.decided[0]!.decided_by).toBe('penalties');
  });

  it('keeps its decision on every later pass (never re-decided)', () => {
    const once = progressBracket(drawn, [row], START);
    const twice = progressBracket(once.bracket, [{ ...row, sim_seed: 999 }], START + DAY);
    expect(twice.bracket).toEqual(once.bracket);
    expect(twice.decided).toEqual([]);
  });

  it('a decisive match is won in normal time with no shootout', () => {
    const p = progressBracket(drawn, [{ ...row, home_score: 0, away_score: 2 }], START);
    const m = p.bracket.rounds[0]!.matches[0]!;
    expect(m.winner_team_id).toBe('team-02');
    expect(m.decided_by).toBe('score');
    expect(m.shootout).toBeNull();
  });

  it('a match not yet completed is left undecided', () => {
    const p = progressBracket(drawn, [{ ...row, status: 'live' }], START);
    expect(p.bracket.rounds[0]!.matches[0]!.winner_team_id).toBeNull();
    expect(p.championTeamId).toBeNull();
  });
});

// ── Kickoffs at the matchday time ────────────────────────────────────────────

describe('cup kickoffs anchor to the matchday time (12:00 UTC)', () => {
  it('the First Round is on the next matchday at least 6 hours away', () => {
    expect(new Date(cupMatchdayMs([], Date.parse('2026-12-22T13:20:00Z'))).toISOString()).toBe('2026-12-23T12:00:00.000Z');
    expect(new Date(cupMatchdayMs([], Date.parse('2026-12-23T05:59:00Z'))).toISOString()).toBe('2026-12-23T12:00:00.000Z');
    expect(new Date(cupMatchdayMs([], Date.parse('2026-12-23T06:01:00Z'))).toISOString()).toBe('2026-12-24T12:00:00.000Z');
    expect(CUP_MIN_LEAD_MS).toBe(6 * HOUR);
  });

  it('a later round is on the matchday after its feeders', () => {
    const feeders = [Date.parse('2026-12-23T12:00:00Z'), Date.parse('2026-12-23T12:45:00Z')];
    expect(new Date(cupMatchdayMs(feeders, Date.parse('2026-12-23T13:10:00Z'))).toISOString()).toBe('2026-12-24T12:00:00.000Z');
  });

  it('a late result (backlog) moves the tie to the next reachable matchday, never into the past', () => {
    const feeders = [Date.parse('2026-12-23T12:00:00Z')];
    expect(new Date(cupMatchdayMs(feeders, Date.parse('2026-12-25T09:00:00Z'))).toISOString()).toBe('2026-12-26T12:00:00.000Z');
  });

  it('every fixture of a full 12-club cup kicks off at 12:00 UTC plus the stagger, one round per day', () => {
    const drawn = drawSingleElim('season:shield', makeTeams(12));
    drawn.kickoff_offset_ms = CUP_KICKOFF_STAGGER_MS / 2;
    const { bracket, rows } = playOut(drawn, someDraws, START);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const days = bracket.rounds.map((round) =>
      round.matches.map((m) => {
        const at = new Date(byId.get(m.match_db_id!)!.scheduled_at!);
        const minutesAfterNoon = (at.getUTCHours() - 12) * 60 + at.getUTCMinutes() + at.getUTCSeconds() / 60;
        expect(minutesAfterNoon).toBe(7.5 + 15 * m.slot);
        return at.toISOString().slice(0, 10);
      }),
    );
    expect(days).toEqual([
      ['2026-12-23', '2026-12-23', '2026-12-23', '2026-12-23'],
      ['2026-12-24', '2026-12-24', '2026-12-24', '2026-12-24'],
      ['2026-12-25', '2026-12-25'],
      ['2026-12-26'],
    ]);
  });
});

// ── Idempotence and healing ──────────────────────────────────────────────────

describe('progressBracket is idempotent and heals lost writes', () => {
  it('adopts an existing row for a known pair instead of creating it twice', () => {
    const drawn = drawSingleElim('s', makeTeams(4));
    const r1 = drawn.rounds[0]!.matches[0]!;
    const existing: CupMatchRow = {
      id: 'already-there',
      home_team_id: r1.home_team_id!,
      away_team_id: r1.away_team_id!,
      home_score: null,
      away_score: null,
      status: 'scheduled',
      scheduled_at: '2026-12-23T12:00:00.000Z',
      sim_seed: null,
    };
    const p = progressBracket(drawn, [existing], START);
    expect(p.bracket.rounds[0]!.matches[0]!.match_db_id).toBe('already-there');
    expect(p.fixtures.map((f) => f.slot)).toEqual([1]);
  });

  it('does not mutate the stored bracket it is given', () => {
    const drawn = drawSingleElim('s', makeTeams(8));
    const before = JSON.stringify(drawn);
    progressBracket(drawn, [], START);
    expect(JSON.stringify(drawn)).toBe(before);
  });
});

// ── Season 2 replayed ────────────────────────────────────────────────────────

describe('Season 2 Celestial Cup, replayed from the production rows', () => {
  // The real bracket and results (2026-11-30 and 12-01): one First Round tie
  // and two Quarter Finals ended level, and the old code left every level tie
  // without a winner, so the cup stopped after 7 of its 11 matches.
  const t = {
    venus: 'venus-volcanic', haumea: 'haumea-spinners', jupiter: 'jupiter-titans', psyche: 'psyche-metallics',
    orcus: 'orcus-athletic', olympus: 'olympus-mons', mercury: 'mercury-runners', eris: 'eris-wanderers',
    solar: 'solar-miners', uranus: 'uranus-sidewinders', callisto: 'callisto-wolves', juno: 'juno-city',
  };
  const tie = (slot: number, home: string | null, away: string | null, fromRound: number | null, homeFrom: number | null, awayFrom: number | null) => ({
    slot,
    home_team_id: home,
    away_team_id: away,
    home_from_round: homeFrom === null ? null : fromRound,
    home_from_slot: homeFrom,
    away_from_round: awayFrom === null ? null : fromRound,
    away_from_slot: awayFrom,
    match_db_id: null,
    winner_team_id: null,
  });
  const bracket: StoredBracket = {
    bracket_size: 16,
    total_matches: 15,
    rounds: [
      { round_number: 1, name: 'Round of 16', matches: [
        tie(0, t.orcus, t.olympus, null, null, null), tie(1, t.mercury, t.eris, null, null, null),
        tie(2, t.solar, t.uranus, null, null, null), tie(3, t.callisto, t.juno, null, null, null),
      ] },
      { round_number: 2, name: 'Quarter Final', matches: [
        tie(0, t.venus, null, 1, null, 0), tie(1, t.haumea, null, 1, null, 1),
        tie(2, t.jupiter, null, 1, null, 2), tie(3, t.psyche, null, 1, null, 3),
      ] },
      { round_number: 3, name: 'Semi Final', matches: [tie(0, null, null, 2, 0, 1), tie(1, null, null, 2, 2, 3)] },
      { round_number: 4, name: 'Final', matches: [tie(0, null, null, 3, 0, 1)] },
    ],
  };
  const row = (id: string, home: string, away: string, hs: number, as: number, at: string): CupMatchRow => ({
    id, home_team_id: home, away_team_id: away, home_score: hs, away_score: as, status: 'completed', scheduled_at: at, sim_seed: null,
  });
  const r16 = '2026-11-30T16:08:04.953Z';
  const qf = '2026-12-01T16:30:11.318Z';
  const rows: CupMatchRow[] = [
    row('r16-0', t.orcus, t.olympus, 0, 1, r16),
    row('r16-1', t.mercury, t.eris, 3, 1, r16),
    row('r16-2', t.solar, t.uranus, 2, 2, r16),
    row('r16-3', t.callisto, t.juno, 1, 0, r16),
    row('qf-0', t.venus, t.olympus, 1, 1, qf),
    row('qf-1', t.haumea, t.mercury, 1, 1, qf),
    row('qf-3', t.psyche, t.callisto, 0, 2, qf),
  ];

  it('settles the three level ties on penalties and creates the missing Quarter Final and Semi Final', () => {
    const now = Date.parse('2026-12-04T10:00:00Z');
    const p = progressBracket(bracket, rows, now);
    expect(p.decided.filter((d) => d.decided_by === 'penalties').map((d) => d.match_id).sort()).toEqual(['qf-0', 'qf-1', 'r16-2']);
    // Quarter Final 2 (Jupiter Titans v the 2-2 winner) and Semi Final 1 can
    // now be played; Semi Final 2 waits for Quarter Final 2.
    expect(p.fixtures.map((f) => `${f.round_name} ${f.slot}`)).toEqual(['Quarter Final 2', 'Semi Final 0']);
    // Both at the next matchday time, never in the past.
    for (const f of p.fixtures) expect(f.scheduled_at.slice(0, 16)).toMatch(/^2026-12-05T12:(00|15|30|45)$/);
  });
});
