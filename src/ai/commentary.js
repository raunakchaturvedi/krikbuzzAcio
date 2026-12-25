// Commentary runs after the ball has already been broadcast, so it can never delay the feed.
import { isGrounded } from './guard.js';

const pick = (seq, list) => list[seq % list.length];

export function templateLine(b) {
  const who = `${b.bowler} to ${b.striker}`;
  if (b.wicket) return `${who}: OUT, ${b.wicket.kind}! ${b.wicket.player} has to go.`;
  if (b.extraType === 'wide') return `${who}: wide called, ${b.runs} added to the total.`;
  if (b.extraType === 'noball') return `${who}: no-ball! ${b.runs} from it and a free hit to come.`;
  if (b.extraType) return `${who}: ${b.runs} ${b.extraType === 'bye' ? 'bye' : 'leg bye'}${b.runs > 1 ? 's' : ''}.`;
  if (b.runsBat === 6) return `${who}: ${pick(b.seq, ['SIX! Into the stands.', 'SIX! Clean as you like.', 'SIX! That is a long way back.'])}`;
  if (b.runsBat === 4) return `${who}: ${pick(b.seq, ['FOUR! Races to the rope.', 'FOUR! Pierces the field.', 'FOUR! Timed beautifully.'])}`;
  if (b.runsBat === 0) return `${who}: ${pick(b.seq, ['dot ball, good tight bowling.', 'no run, straight to the fielder.', 'beaten for pace, nothing taken.'])}`;
  return `${who}: ${b.runsBat} run${b.runsBat > 1 ? 's' : ''}, ${pick(b.seq, ['worked into the gap.', 'pushed away.', 'good running.'])}`;
}

const SYSTEM = 'You are a cricket commentator. Write ONE lively line, at most 20 words, about the delivery in the JSON. Use only facts in the JSON. Do not add any number, name, shot direction statistic or milestone that is not there. No quotes, no hashtags.';

export function createCommentator({ llm, store, hub, maxQueue = 3, perMinute = 20, watching = () => true }) {
  let inFlight = 0;
  let recent = []; // start times of model calls in the last minute

  function publish(ball, text, source) {
    store.setCommentary(ball.matchId, ball.seq, text, source);
    hub.publish(ball.matchId, { type: 'commentary', matchId: ball.matchId, ballSeq: ball.seq, text, source });
  }

  return async function comment(ball) {
    // When the model is slow or rate limited, fall back at once instead of queueing up.
    // The budget leaves provider quota for moderation and Ask; an empty room spends none.
    recent = recent.filter((t) => t > Date.now() - 60_000);
    if (!llm.enabled || !watching() || inFlight >= maxQueue || recent.length >= perMinute) {
      return publish(ball, templateLine(ball), 'template');
    }
    recent.push(Date.now());
    inFlight += 1;
    try {
      const facts = {
        bowler: ball.bowler, batter: ball.striker, runsOffBat: ball.runsBat, extras: ball.extras,
        extraType: ball.extraType, wicket: ball.wicket, over: ball.ballLabel,
      };
      const line = (await llm.complete(SYSTEM, JSON.stringify(facts), { task: 'commentary', timeoutMs: 4000 }))?.split('\n')[0];
      if (line && line.length <= 200 && isGrounded(line, facts)) publish(ball, line, 'ai');
      else publish(ball, templateLine(ball), 'template');
    } finally {
      inFlight -= 1;
    }
  };
}
