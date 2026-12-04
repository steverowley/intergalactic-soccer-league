// The league's fixed matchday time (12:00 UTC).

import { describe, expect, it } from 'vitest';

import { MATCHDAY_KICKOFF_UTC_HOUR, matchdayTimeOn, nextMatchdayTime } from './matchdayTime';

const at = (iso: string): number => Date.parse(iso);

describe('matchday time', () => {
  it('is noon UTC', () => {
    expect(MATCHDAY_KICKOFF_UTC_HOUR).toBe(12);
  });

  it('matchdayTimeOn gives noon UTC on the same calendar day, whatever the time', () => {
    expect(matchdayTimeOn(at('2026-12-09T00:50:36.943Z'))).toBe(at('2026-12-09T12:00:00Z'));
    expect(matchdayTimeOn(at('2026-12-09T23:59:59Z'))).toBe(at('2026-12-09T12:00:00Z'));
  });

  it('nextMatchdayTime never goes backwards', () => {
    expect(nextMatchdayTime(at('2026-12-09T11:59:00Z'))).toBe(at('2026-12-09T12:00:00Z'));
    expect(nextMatchdayTime(at('2026-12-09T12:00:00Z'))).toBe(at('2026-12-09T12:00:00Z'));
    expect(nextMatchdayTime(at('2026-12-09T12:00:01Z'))).toBe(at('2026-12-10T12:00:00Z'));
  });

  it('crosses month and year ends', () => {
    expect(nextMatchdayTime(at('2026-12-31T18:00:00Z'))).toBe(at('2027-01-01T12:00:00Z'));
  });

  it('a rollover at any time of day gives matchday 1 at noon seven days on', () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    // the two real rollovers: Season 2 at 14:51, Season 3 at 00:49
    expect(new Date(matchdayTimeOn(at('2026-11-09T14:51:11Z') + week)).toISOString()).toBe('2026-11-16T12:00:00.000Z');
    expect(new Date(matchdayTimeOn(at('2026-12-02T00:49:14Z') + week)).toISOString()).toBe('2026-12-09T12:00:00.000Z');
  });
});
