// ── match/ui/SeasonCups.tsx ──────────────────────────────────────────────────
// The two cups of a season on the season page: each cup's rounds in playing
// order (First Round to the Final), every tie with its 90-minute score and,
// when a level match went to penalties, the shootout score, and the champion
// once the Final is decided.
//
// Built only from shared/ui (Card, FactRows, Tag, Stack) and design tokens.
// Colour carries meaning only: the champion tag is green (win), everything
// else is text tones; the club that went through is primary, the beaten club
// secondary.

import { Link } from 'react-router-dom';

import { color, space, tone, type } from '../../../shared/design';
import { Card, FactRows, Stack, Tag } from '../../../shared/ui';
import type { SeasonCup, SeasonCupTie } from '../api/seasonCups';

/** One club in a tie: primary if it went through or is still in, else secondary. */
function Club({ name, out }: { name: string | null; out: boolean }) {
  return (
    <span style={{ ...(out ? tone.secondary : tone.primary), ...(name ? null : tone.tertiary) }}>
      {name ?? 'To be decided'}
    </span>
  );
}

/** The middle of a tie: the score at full time, or "v" before it. */
function scoreText(tie: SeasonCupTie): string {
  if (tie.homeScore === null || tie.awayScore === null) return 'v';
  return `${tie.homeScore}-${tie.awayScore}`;
}

/** The line under a tie: who won it on penalties, or that it is still to be played. */
function tieNote(tie: SeasonCupTie): string | null {
  if (tie.shootout && tie.winnerTeamId) {
    const winnerHome = tie.winnerTeamId === tie.homeTeamId;
    const w = winnerHome ? tie.shootout.home : tie.shootout.away;
    const l = winnerHome ? tie.shootout.away : tie.shootout.home;
    // Name the winner: "Won 3-2 on penalties" alone leaves the reader to
    // work out who from which name is brighter.
    const name = winnerHome ? tie.homeName : tie.awayName;
    return name ? `${name} won ${w}-${l} on penalties` : `Won ${w}-${l} on penalties`;
  }
  if (tie.winnerTeamId) return null;
  if (tie.matchId) return 'Still to play';
  return null;
}

/** One tie as a FactRows item body; links to the match page once it exists. */
function TieRow({ tie }: { tie: SeasonCupTie }) {
  const decided = tie.winnerTeamId !== null;
  const homeOut = decided && tie.winnerTeamId !== tie.homeTeamId;
  const awayOut = decided && tie.winnerTeamId !== tie.awayTeamId;
  const note = tieNote(tie);
  const line = (
    <span>
      <Club name={tie.homeName} out={homeOut} />
      <span style={{ ...tone.secondary, marginLeft: space[8], marginRight: space[8] }}>{scoreText(tie)}</span>
      <Club name={tie.awayName} out={awayOut} />
    </span>
  );
  return (
    <Stack gap={4}>
      {tie.matchId ? (
        <Link to={`/matches/${tie.matchId}`} style={{ color: color.text, textDecoration: 'none' }}>
          {line}
        </Link>
      ) : (
        line
      )}
      {note && <span style={{ ...type.label, ...tone.secondary }}>{note}</span>}
    </Stack>
  );
}

/**
 * One cup: its name, its champion (or where it stands) and every round.
 *
 * @param cup  The cup, from getSeasonCups.
 * @returns    A card.
 */
export function SeasonCupCard({ cup }: { cup: SeasonCup }) {
  const standing = cup.championName
    ? null
    : cup.rounds.length === 0
      ? 'Drawn when the league season ends.'
      : 'In progress.';
  return (
    <Card>
      <Stack gap={16}>
        <Stack gap={8}>
          <h3 style={{ ...type.subheading, ...tone.primary, margin: 0 }}>{cup.name}</h3>
          {cup.championName ? (
            <Stack direction="row" gap={8} align="center" wrap>
              <Tag tone="success">Champion</Tag>
              <span style={{ ...type.subheading, ...tone.primary }}>{cup.championName}</span>
            </Stack>
          ) : (
            <span style={{ ...type.small, ...tone.secondary }}>{standing}</span>
          )}
        </Stack>
        {cup.rounds.map((round) => (
          <FactRows
            key={round.name}
            label={round.name}
            items={round.ties.map((tie, i) => ({
              key: tie.matchId ?? `${round.name}-${i}`,
              content: <TieRow tie={tie} />,
            }))}
          />
        ))}
      </Stack>
    </Card>
  );
}
