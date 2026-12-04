// ── match-worker/matchdayTime.ts ────────────────────────────────────────────────
// Verbatim copy of src/features/match/logic/matchdayTime.ts so the Deno worker can use it
// (the worker cannot import from src/). Code is identical to the src copy;
// only comments may differ. twinParity.test.ts fails if the code drifts.
//
// The league's fixed time of day for matchdays (owner decision 2026-12-04:
// 12:00 UTC, lunchtime in the UK).
//
// WHY: a new season's matchday 1 used to be "the moment the rollover job ran,
// plus 7 days", so kickoffs inherited whatever minute GitHub's scheduler
// happened to fire the daily job: Season 2 kicked off at 14:51 UTC and
// Season 3 at 00:50 UTC (1am in the UK). Anchoring to a fixed hour makes the
// matchday time a decision, not an accident of the scheduler.
//
// The within-matchday stagger (one kickoff every few minutes across about an
// hour, seasonRollover.ts) is applied on top of this anchor, so the first
// kickoff of each matchday is at exactly 12:00 UTC.

/** Hour of day (UTC) when every matchday's first kickoff happens. */
export const MATCHDAY_KICKOFF_UTC_HOUR = 12;

/** The matchday time (12:00 UTC) on the UTC calendar day containing `ms`. */
export function matchdayTimeOn(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), MATCHDAY_KICKOFF_UTC_HOUR);
}

/** The first matchday time (12:00 UTC) at or after `ms`. */
export function nextMatchdayTime(ms: number): number {
  const sameDay = matchdayTimeOn(ms);
  return sameDay >= ms ? sameDay : sameDay + 24 * 60 * 60 * 1000;
}
