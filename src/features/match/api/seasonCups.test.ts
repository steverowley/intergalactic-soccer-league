// ── seasonCups tests ─────────────────────────────────────────────────────────
// The season page's cup view is shaped from the stored bracket plus match
// rows: round order, club names, scores only at full time, the shootout and
// the champion.

import { describe, it, expect } from 'vitest';

import { drawSingleElim, type BracketTeam } from '../logic/cupDraw';
import { progressBracket, type CupMatchRow } from '../logic/cupProgress';
import { buildSeasonCups } from './seasonCups';

const teams: BracketTeam[] = [
  { team_id: 'a', team_name: 'Alpha', seed: 1 },
  { team_id: 'b', team_name: 'Beta', seed: 2 },
];

describe('buildSeasonCups', () => {
  it('shows the Final, its shootout and the champion', () => {
    const drawn = drawSingleElim('s', teams);
    const row: CupMatchRow = {
      id: 'f', home_team_id: 'a', away_team_id: 'b', home_score: 2, away_score: 2,
      status: 'completed', scheduled_at: '2026-12-26T12:00:00.000Z', sim_seed: 9,
    };
    const { bracket } = progressBracket(drawn, [row], Date.parse('2026-12-26T13:00:00Z'));
    const [cup] = buildSeasonCups(
      [{ id: 'c', name: 'Celestial Cup: Season 3 (2602)', status: 'completed', bracket }],
      [row],
      new Map([['a', 'Alpha'], ['b', 'Beta']]),
    );
    expect(cup!.rounds.map((r) => r.name)).toEqual(['Final']);
    const tie = cup!.rounds[0]!.ties[0]!;
    expect([tie.homeName, tie.homeScore, tie.awayScore, tie.awayName]).toEqual(['Alpha', 2, 2, 'Beta']);
    expect(tie.shootout).not.toBeNull();
    expect(cup!.championTeamId).toBe(tie.winnerTeamId);
    expect(cup!.championName).toBe(tie.winnerTeamId === 'a' ? 'Alpha' : 'Beta');
  });

  it('withholds the score until full time and orders Celestial before Shield', () => {
    const drawn = drawSingleElim('s', teams);
    const live: CupMatchRow = {
      id: 'f', home_team_id: 'a', away_team_id: 'b', home_score: 1, away_score: 0,
      status: 'live', scheduled_at: null, sim_seed: null,
    };
    const { bracket } = progressBracket(drawn, [live], 0);
    const cups = buildSeasonCups(
      [
        { id: 's', name: 'Solar Shield: Season 3 (2602)', status: 'active', bracket },
        { id: 'c', name: 'Celestial Cup: Season 3 (2602)', status: 'upcoming', bracket: null },
      ],
      [live],
      new Map(),
    );
    expect(cups.map((c) => c.id)).toEqual(['c', 's']);
    expect(cups[0]!.rounds).toEqual([]);
    const tie = cups[1]!.rounds[0]!.ties[0]!;
    expect(tie.homeScore).toBeNull();
    expect(tie.awayScore).toBeNull();
    expect(cups[1]!.championTeamId).toBeNull();
  });
});
