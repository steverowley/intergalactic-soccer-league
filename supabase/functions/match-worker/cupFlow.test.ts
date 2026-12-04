// ── match-worker/cupFlow.test.ts ─────────────────────────────────────────────
// A whole cup driven through the DB layer the worker uses: advanceCupBracket
// is called after every completed match, exactly as the match worker's
// finalizer does, against a stateful in-memory Supabase fake that enforces
// the matches_fixture_unique index. Runs the src module AND the worker copy
// (supabase/functions/match-worker/cupSeeder.ts), so the code the worker
// deploys is exercised end to end, not just its twin.
//
// It also pins the per-call database cost: one advance is at most a bracket
// read, a matches read, one insert and one update, however many ties are
// pending (free-tier rule: no per-row queries in the worker).

import { describe, it, expect } from 'vitest';

import { drawSingleElim, type BracketTeam, type StoredBracket } from './cupDraw.ts';
import { CUP_KICKOFF_STAGGER_MS } from './cupProgress.ts';
import { advanceCupBracket as srcAdvance } from '../../../src/features/match/api/cupSeeder';
import { advanceCupBracket as workerAdvance } from './cupSeeder.ts';

interface MatchRow {
  id: string;
  competition_id: string;
  home_team_id: string;
  away_team_id: string;
  home_score: number | null;
  away_score: number | null;
  status: string;
  scheduled_at: string;
  sim_seed: number | null;
  round: string;
}

interface CompRow {
  id: string;
  type: string;
  status: string;
  bracket: StoredBracket | null;
}

/** Stateful fake of the supabase-js calls cupSeeder makes; logs each call. */
function makeDb(comp: CompRow) {
  const state = { comp, matches: [] as MatchRow[], calls: [] as string[] };
  let nextId = 0;

  function from(table: string) {
    const filters: Record<string, unknown> = {};
    let op: 'select' | 'insert' | 'update' = 'select';
    let payload: unknown = null;

    const run = (): { data: unknown; error: { code?: string; message: string } | null } => {
      state.calls.push(`${table}.${op}`);
      if (table === 'competitions') {
        if (op === 'update') {
          Object.assign(state.comp, JSON.parse(JSON.stringify(payload)));
          return { data: null, error: null };
        }
        return { data: filters['id'] === state.comp.id ? [state.comp] : [], error: null };
      }
      if (table === 'matches') {
        if (op === 'insert') {
          const rows = payload as Array<Omit<MatchRow, 'id' | 'home_score' | 'away_score' | 'sim_seed'>>;
          for (const r of rows) {
            const clash = state.matches.some(
              (m) => m.competition_id === r.competition_id && m.home_team_id === r.home_team_id && m.away_team_id === r.away_team_id,
            );
            if (clash) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "matches_fixture_unique"' } };
          }
          const inserted = rows.map((r) => ({ ...r, id: `m-${nextId++}`, home_score: null, away_score: null, sim_seed: null }));
          state.matches.push(...inserted);
          return { data: inserted, error: null };
        }
        return { data: state.matches.filter((m) => m.competition_id === filters['competition_id']), error: null };
      }
      return { data: [], error: null };
    };

    const builder = {
      select() { return builder; },
      eq(col: string, val: unknown) { filters[col] = val; return builder; },
      insert(rows: unknown) { op = 'insert'; payload = rows; return builder; },
      update(patch: unknown) { op = 'update'; payload = patch; return builder; },
      single() {
        const { data, error } = run();
        const rows = (data ?? []) as unknown[];
        return Promise.resolve({ data: rows[0] ?? null, error: error ?? (rows[0] ? null : { message: 'no row' }) });
      },
      then(onFulfilled: (r: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
        return Promise.resolve(run()).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }
  return { db: { from }, state };
}

function makeTeams(n: number): BracketTeam[] {
  return Array.from({ length: n }, (_, i) => ({ team_id: `club-${i + 1}`, team_name: `Club ${i + 1}`, seed: i + 1 }));
}

type Advance = typeof srcAdvance;

/**
 * Seed a cup as the seeder leaves it (drawn bracket, no rows), then play it
 * like the worker: every scheduled match finishes with `score`, and the cup
 * is advanced after each one.
 */
async function runCup(advance: Advance, n: number, score: (i: number) => [number, number]) {
  const bracket = drawSingleElim('flow', makeTeams(n));
  bracket.kickoff_stagger_ms = CUP_KICKOFF_STAGGER_MS;
  bracket.kickoff_offset_ms = 0;
  const { db, state } = makeDb({ id: 'cup-1', type: 'cup', status: 'active', bracket });
  let now = Date.parse('2026-12-22T13:20:00Z');
  const perCall: string[][] = [];

  const step = async () => {
    const before = state.calls.length;
    await advance(db as never, 'cup-1', now);
    perCall.push(state.calls.slice(before));
  };

  await step(); // creates the First Round
  let played = 0;
  for (let guard = 0; guard < 50 && state.comp.status !== 'completed'; guard++) {
    const due = state.matches.filter((m) => m.status === 'scheduled').sort((a, b) => a.scheduled_at.localeCompare(b.scheduled_at));
    if (due.length === 0) throw new Error('stalled');
    for (const m of due) {
      now = Date.parse(m.scheduled_at) + 25 * 60 * 1000;
      const [h, a] = score(played++);
      m.home_score = h;
      m.away_score = a;
      m.status = 'completed';
      m.sim_seed = 4242 + played;
      await step();
    }
  }
  return { state, perCall };
}

const mixed = (i: number): [number, number] => (i % 2 === 0 ? [1, 1] : [3, 1]);

describe.each([
  ['src', srcAdvance],
  ['worker', workerAdvance as unknown as Advance],
])('a cup played through advanceCupBracket (%s copy)', (_label, advance) => {
  it('12 clubs with level ties: 11 matches, a Final, one champion, cup completed', async () => {
    const { state } = await runCup(advance, 12, mixed);
    expect(state.matches).toHaveLength(11);
    expect(state.matches.filter((m) => m.round === 'Final')).toHaveLength(1);
    expect(state.matches.map((m) => m.round).sort()).toEqual([
      ...Array(1).fill('Final'),
      ...Array(4).fill('First Round'),
      ...Array(4).fill('Quarter Final'),
      ...Array(2).fill('Semi Final'),
    ].sort());
    expect(state.comp.status).toBe('completed');
    const final = state.comp.bracket!.rounds.at(-1)!.matches[0]!;
    expect(state.comp.bracket!.champion_team_id).toBe(final.winner_team_id);
    expect(final.winner_team_id).not.toBeNull();
    // Level ties went to penalties and say so.
    const pens = state.comp.bracket!.rounds.flatMap((r) => r.matches).filter((m) => m.decided_by === 'penalties');
    expect(pens.length).toBeGreaterThan(0);
    for (const m of pens) expect(m.shootout!.home).not.toBe(m.shootout!.away);
  });

  it('every fixture kicks off at 12:00 UTC plus the 15-minute stagger', async () => {
    const { state } = await runCup(advance, 12, mixed);
    for (const m of state.matches) {
      const at = new Date(m.scheduled_at);
      expect(at.getUTCHours()).toBe(12);
      expect(at.getUTCMinutes() % 15).toBe(0);
    }
  });

  it.each([8, 16])('%i clubs, every match level: n - 1 matches and a champion', async (n) => {
    const { state } = await runCup(advance, n, () => [0, 0]);
    expect(state.matches).toHaveLength(n - 1);
    expect(state.comp.status).toBe('completed');
    expect(state.comp.bracket!.champion_team_id).toMatch(/^club-/);
  });

  it('costs at most a bracket read, a matches read, one insert and one update per call', async () => {
    const { perCall } = await runCup(advance, 12, mixed);
    const allowed = ['competitions.select', 'matches.select', 'matches.insert', 'competitions.update'];
    for (const calls of perCall) {
      expect(calls.length).toBeLessThanOrEqual(4);
      for (const c of calls) expect(allowed).toContain(c);
      expect(calls.filter((c) => c === 'matches.insert').length).toBeLessThanOrEqual(1);
    }
  });

  it('a repeat call after the cup is complete changes nothing', async () => {
    const { state } = await runCup(advance, 8, mixed);
    const snapshot = JSON.stringify(state.comp);
    const { db } = { db: makeDbFrom(state) };
    await advance(db as never, 'cup-1', Date.parse('2027-01-01T00:00:00Z'));
    expect(JSON.stringify(state.comp)).toBe(snapshot);
  });

  it('is a no-op for a league competition (no bracket)', async () => {
    const { db, state } = makeDb({ id: 'league-1', type: 'league', status: 'active', bracket: null });
    expect(await advance(db as never, 'league-1', Date.now())).toBeNull();
    expect(state.calls).toEqual(['competitions.select']);
  });
});

/** Re-wrap an existing fake's state (for the repeat-call check). */
function makeDbFrom(state: { comp: CompRow; matches: MatchRow[]; calls: string[] }) {
  const fresh = makeDb(state.comp);
  fresh.state.matches = state.matches;
  return fresh.db;
}
