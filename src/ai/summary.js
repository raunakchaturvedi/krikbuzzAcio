// Innings summary: highlights are computed; the model may only reword the overview.
import { scoreboard } from '../engine.js';
import { isGrounded } from './guard.js';

export function highlights(state, number) {
  const inn = state.innings.find((i) => i.number === number);
  const bat = Object.values(inn.batters).sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0];
  const bowl = Object.values(inn.bowlers).sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
  const big = Math.max(...inn.overRuns);
  return [
    `${bat.name} top-scored with ${bat.runs} off ${bat.balls} balls`,
    `${bowl.name} returned ${bowl.wickets}/${bowl.runs}`,
    `Over ${inn.overRuns.indexOf(big) + 1} was the biggest, worth ${big} runs`,
  ];
}

export async function summarise(state, number, llm) {
  const sb = scoreboard(state.innings.find((i) => i.number === number));
  const list = highlights(state, number);
  const template = `${sb.team} made ${sb.runs}/${sb.wickets} in ${sb.overs} overs.${number === 2 && state.result ? ` ${state.result}.` : ''}`;
  const facts = { team: sb.team, runs: sb.runs, wickets: sb.wickets, overs: sb.overs, result: number === 2 ? state.result : null, highlights: list };
  const text = await llm.complete('Summarise this cricket innings in two short sentences using only the facts in the JSON. Add no other numbers or claims.', JSON.stringify(facts), { task: 'summary', timeoutMs: 6000 });
  const ok = text && text.length < 400 && isGrounded(text, facts);
  return { game: state.game, innings: number, text: ok ? text : template, source: ok ? 'ai' : 'template', highlights: list };
}
