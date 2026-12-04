// ── spatial/twinParity.test.ts ───────────────────────────────────────────────
// Drift-guard for the src ↔ match-worker spatial-engine twins (#547).
//
// The Deno edge worker cannot import from src/, so the spatial engine exists as
// hand-maintained copies in two places.  The risk this guards against is SILENT
// FUNCTIONAL DRIFT: the old legacy gameEngine.js copies diverged to 2576 vs
// 2815 LOC before anyone noticed (and that engine is now deleted — #389).  This
// test fails CI the moment a worker spatial twin drifts from its src source of
// truth, modulo the two legitimate differences:
//   - relative-import path extensions (worker uses './x.ts', src uses './x'), and
//   - the leading `// ── <path> ──` header / section-divider comment lines.
//
// Prose comments (other than the `// ──` dividers) must match too — the twins
// are copied by hand, so prose drift is also surfaced.  When this fails, align
// the WORKER copy to the src source of truth (src is canonical: it is the
// tsc-checked, unit-tested copy).
//
// SCOPE (#547):
//   1. The spatial engine (8 modules) — guarded strictly below: code AND prose
//      must match (modulo import extensions + `// ──` dividers), since those
//      twins are hand-copied verbatim.
//   2. Two further pure-logic twins (cupDraw, simEvent) that are
//      code-identical but carry differing header prose — guarded with a
//      code-only comparison (full-line comments stripped, code kept verbatim).
//   The remaining same-named worker files (interferenceResolver,
//   shadowDistribution) have genuinely DIVERGED beyond comments — some
//   legitimately (Deno-specific Supabase-client imports), some cosmetically —
//   so they are NOT pure twins and are deliberately excluded here rather than
//   force-aligned. Reconciling them is a separate task. See #547.
//   cupSeeder was reconciled: the worker copy is regenerated from src and
//   guarded at the end of this file (type imports swapped for aliases).
//
//   `random` used to be guarded here. The worker copy had no importer anywhere
//   in `supabase/functions/` — the worker's spatial engine uses `spatial/rng.ts`
//   instead — so it was dead weight kept alive only by this guard, and was
//   deleted. `src/shared/utils/random.ts` is unaffected.
//
//   `cosmicVoices` used to be in that list. Investigating it for #561 showed
//   the worker copy was never imported by the worker at all, so its divergence
//   could not affect behaviour; it was deleted rather than re-synced. The src
//   copy is itself orphaned — nothing constructs `CosmicVoices` — which is
//   tracked as a feature gap in #686, not as drift.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// vitest runs from the repo root (where vitest.config.ts lives).
const ROOT = process.cwd();
const SRC_DIR = 'src/features/match/logic/spatial';
const WORKER_DIR = 'supabase/functions/match-worker/spatial';

/** The byte-twin spatial modules (without the `.ts` suffix). */
const TWINS = [
  'step',
  'possession',
  'spatialEventAdapter',
  'formation',
  'steering',
  'vec2',
  'types',
  'simulateSpatialMatch',
  'traitModifiers',
] as const;

/**
 * Normalise a twin source for comparison: drop the `// ── … ──` header /
 * section-divider lines (the worker's path differs there), strip the `.ts`
 * extension the worker adds to relative imports, drop blank lines, and trim
 * trailing whitespace.  What remains is the code + prose that MUST be identical.
 */
function normalise(source: string): string {
  return source
    .split(/\r?\n/)
    .map((line) => line.replace(/\.ts'/g, "'").replace(/\s+$/, ''))
    .filter((line) => !/^\s*\/\/ ──/.test(line))
    .filter((line) => line.length > 0)
    .join('\n');
}

describe('spatial engine src ↔ match-worker twin parity (#547)', () => {
  for (const name of TWINS) {
    it(`${name}.ts is identical in both copies (modulo import extensions + header)`, () => {
      const src = readFileSync(resolve(ROOT, SRC_DIR, `${name}.ts`), 'utf8');
      const worker = readFileSync(resolve(ROOT, WORKER_DIR, `${name}.ts`), 'utf8');
      // If this fails, the worker spatial copy has drifted — re-sync it to the
      // src source of truth (src is the tsc-checked, unit-tested canonical copy).
      expect(normalise(worker)).toBe(normalise(src));
    });
  }
});

// ── Code-only twins ───────────────────────────────────────────────────────────
// These three pure-logic modules live outside spatial/ but are still hand-copied
// into the worker. They are code-identical to their src source but carry their
// own header prose (the worker copies say "Verbatim copy of …"), so the strict
// normalise above would flag them. `normaliseCodeOnly` drops WHOLE-LINE comments
// and blank lines but keeps every code line verbatim — so prose drift is ignored
// while any real code divergence still fails the test.

/** Pure-logic twins guarded on code only (paths differ, so list both ends). */
const CODE_TWINS: ReadonlyArray<{ name: string; src: string; worker: string }> = [
  {
    name: 'cupDraw',
    src: 'src/features/match/logic/cupDraw.ts',
    worker: 'supabase/functions/match-worker/cupDraw.ts',
  },
  {
    // Cup progress: deciding ties (shootout for a level match), slotting
    // winners forward, scheduling and the champion. The worker runs it.
    name: 'cupProgress',
    src: 'src/features/match/logic/cupProgress.ts',
    worker: 'supabase/functions/match-worker/cupProgress.ts',
  },
  {
    // The league's matchday time (12:00 UTC); cup kickoffs anchor to it.
    name: 'matchdayTime',
    src: 'src/features/match/logic/matchdayTime.ts',
    worker: 'supabase/functions/match-worker/matchdayTime.ts',
  },
  {
    name: 'grammar',
    src: 'src/shared/narrative/grammar.ts',
    worker: 'supabase/functions/architect-galaxy-tick/grammar.ts',
  },
  {
    name: 'narrativeMode',
    src: 'src/shared/narrative/narrativeMode.ts',
    worker: 'supabase/functions/architect-galaxy-tick/narrativeMode.ts',
  },
  {
    name: 'grammar (match-worker)',
    src: 'src/shared/narrative/grammar.ts',
    worker: 'supabase/functions/match-worker/grammar.ts',
  },
  {
    name: 'narrativeMode (match-worker)',
    src: 'src/shared/narrative/narrativeMode.ts',
    worker: 'supabase/functions/match-worker/narrativeMode.ts',
  },
  {
    // Gates drama-tick's model call (docs/mvp-free-tier.md, decision 6).
    name: 'narrativeMode (drama-tick)',
    src: 'src/shared/narrative/narrativeMode.ts',
    worker: 'supabase/functions/drama-tick/narrativeMode.ts',
  },
  {
    // Gates corpus-enricher's model call (docs/mvp-free-tier.md, decision 6).
    name: 'narrativeMode (corpus-enricher)',
    src: 'src/shared/narrative/narrativeMode.ts',
    worker: 'supabase/functions/corpus-enricher/narrativeMode.ts',
  },
  {
    name: 'simEvent',
    src: 'src/features/match/logic/simEvent.ts',
    worker: 'supabase/functions/match-worker/simEvent.ts',
  },
];

/**
 * Strip full-line comments (both line-style and block-style) and the `// ──`
 * dividers, drop blank lines, remove the worker's `.ts` import-extension, and
 * trim trailing whitespace. Code lines (including any inline trailing comment or
 * a string that happens to contain `//`) are kept verbatim and compared in full,
 * so this can only ever hide whole-line PROSE differences — never a code diff.
 */
function normaliseCodeOnly(source: string): string {
  const out: string[] = [];
  let inBlock = false;
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    const t = line.trim();
    if (inBlock) {
      if (t.includes('*/')) inBlock = false;
      continue;
    }
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true;
      continue;
    }
    if (t.startsWith('//')) continue; // full-line comment or `// ──` divider
    if (t.length === 0) continue; // blank line
    out.push(line.replace(/\.ts(['"])/g, '$1')); // worker import extension
  }
  return out.join('\n');
}

describe('pure-logic src ↔ match-worker twin parity, code-only (#547)', () => {
  for (const { name, src, worker } of CODE_TWINS) {
    it(`${name}.ts is code-identical in both copies (prose ignored)`, () => {
      const srcSource = readFileSync(resolve(ROOT, src), 'utf8');
      const workerSource = readFileSync(resolve(ROOT, worker), 'utf8');
      // If this fails, the worker copy's CODE has drifted — re-sync it to the
      // src source of truth (src is the tsc-checked, unit-tested canonical copy).
      expect(normaliseCodeOnly(workerSource)).toBe(normaliseCodeOnly(srcSource));
    });
  }
});

// ── cupSeeder: code-identical apart from the Supabase type imports ────────────
// The worker cupSeeder is the src copy with its two type-only imports (the
// typed Supabase client and the generated database types, which Deno cannot
// resolve) replaced by local aliases. Everything else must match, so the cup
// pipeline the worker runs is the one the src tests exercise.

/** The src import lines and the worker alias lines that stand in for them. */
const SEEDER_TYPE_SWAP: ReadonlyArray<[string, string]> = [
  ["import type { IslSupabaseClient } from '@shared/supabase/client';", 'type IslSupabaseClient = any;'],
  ["import type { Json, TablesUpdate } from '@/types/database';", 'type Json = unknown;\ntype TablesUpdate<_T extends string> = Record<string, unknown>;'],
  // The worker keeps the pure modules beside it rather than under logic/.
  ["from '../logic/cupDraw';", "from './cupDraw';"],
  ["from '../logic/cupProgress';", "from './cupProgress';"],
];

describe('cupSeeder src ↔ match-worker parity (type imports swapped for aliases)', () => {
  it('cupSeeder.ts is code-identical once the type imports are swapped', () => {
    let srcCode = normaliseCodeOnly(readFileSync(resolve(ROOT, 'src/features/match/api/cupSeeder.ts'), 'utf8'));
    for (const [from, to] of SEEDER_TYPE_SWAP) {
      expect(srcCode).toContain(from);
      srcCode = srcCode.replace(from, to);
    }
    const workerCode = normaliseCodeOnly(
      readFileSync(resolve(ROOT, 'supabase/functions/match-worker/cupSeeder.ts'), 'utf8'),
    );
    // If this fails, edit the src copy and regenerate the worker copy from it.
    expect(workerCode).toBe(srcCode);
  });
});
