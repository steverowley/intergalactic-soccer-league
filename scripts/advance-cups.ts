// ── scripts/advance-cups.ts ──────────────────────────────────────────────────
// Move a season's cups forward by hand: the same advanceCupBracket pass the
// match worker runs after every cup result, for a cup that has no result
// left to trigger it (Season 2's cups froze on level ties before shootouts
// existed, so no match of theirs will ever be published again).
//
// DRY RUN BY DEFAULT: without --apply it only reads, and prints what the pass
// would decide (each level tie's shootout) and which fixtures it would create
// and when. With --apply it writes: it decides ties into the bracket JSON,
// inserts the ready fixtures (next matchday, 12:00 UTC, staggered) and, once
// a Final is decided, records the champion and completes the cup. After that
// the worker carries each cup on as its new fixtures are played.
//
// HOW TO RUN (the service-role key exists only in GitHub; use the Advance
// cups workflow, or locally with the key in the environment):
//   SUPABASE_URL=<url> SUPABASE_SERVICE_ROLE_KEY=<key> \
//     npx tsx scripts/advance-cups.ts --season=<uuid> [--apply]

import { createClient } from '@supabase/supabase-js';

import type { Database } from '../src/types/database';
import { advanceCupBracket } from '../src/features/match/api/cupSeeder';
import type { StoredBracket } from '../src/features/match/logic/cupDraw';
import { progressBracket, type CupMatchRow } from '../src/features/match/logic/cupProgress';

const arg = (name: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const SEASON = arg('season');
const APPLY = process.argv.includes('--apply');

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('[advance-cups] SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  process.exit(2);
}
if (!SEASON || !/^[0-9a-f-]{36}$/i.test(SEASON)) {
  console.error('[advance-cups] --season=<uuid> is required');
  process.exit(2);
}

const db = createClient<Database>(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function run(): Promise<void> {
  const { data: cups, error } = await db
    .from('competitions')
    .select('id, name, status, bracket')
    .eq('season_id', SEASON!)
    .eq('type', 'cup');
  if (error) throw new Error(`reading cups failed: ${error.message}`);
  if (!cups || cups.length === 0) {
    console.log('[advance-cups] no cup competitions for that season');
    return;
  }

  for (const cup of cups) {
    if (!cup.bracket) {
      console.log(`[advance-cups] ${cup.name}: not drawn yet, nothing to do`);
      continue;
    }
    if (!APPLY) {
      const { data: rows, error: rowsErr } = await db
        .from('matches')
        .select('id, home_team_id, away_team_id, home_score, away_score, status, scheduled_at, sim_seed')
        .eq('competition_id', cup.id);
      if (rowsErr) throw new Error(`reading ${cup.name} matches failed: ${rowsErr.message}`);
      const p = progressBracket(cup.bracket as unknown as StoredBracket, (rows ?? []) as CupMatchRow[], Date.now());
      console.log(`[advance-cups] ${cup.name} (dry run):`);
      for (const d of p.decided) {
        const how = d.shootout ? `on penalties ${d.shootout.home}-${d.shootout.away}` : 'in normal time';
        console.log(`    ${d.round_name}: ${d.winner_team_id} goes through ${how}`);
      }
      for (const f of p.fixtures) {
        console.log(`    would schedule ${f.round_name}: ${f.home_team_id} v ${f.away_team_id} at ${f.scheduled_at}`);
      }
      if (p.decided.length === 0 && p.fixtures.length === 0) console.log('    nothing to do');
      continue;
    }
    const result = await advanceCupBracket(db as never, cup.id);
    console.log(
      `[advance-cups] ${cup.name}: decided ${result?.decided.length ?? 0} tie(s), ` +
        `created ${result?.fixturesCreated ?? 0} fixture(s), champion ${result?.championTeamId ?? 'not yet'}`,
    );
  }
}

run().catch((e) => {
  console.error('[advance-cups] failed:', e);
  process.exit(1);
});
