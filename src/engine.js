// Pure cricket engine: no I/O. State is always rebuilt by applying stored balls,
// so a restart (or a second instance) reaches exactly the same scoreboard.
export const OVERS = 20;

export const TEAMS = [
  {
    name: 'Mumbai Monsoon', short: 'MUM',
    batters: ['Arjun Rane', 'Kabir Sethi', 'Dev Malhotra', 'Rohan Iyer', 'Vikram Bose', 'Nikhil Pawar',
      'Sameer Qureshi', 'Tanay Gokhale', 'Harsh Lalwani', 'Imran Shaikh', 'Joel Fernandes'],
  },
  {
    name: 'Delhi Dynamos', short: 'DEL',
    batters: ['Aman Khurana', 'Yash Tomar', 'Ishaan Verma', 'Karan Bedi', 'Manav Sinha', 'Parth Nagar',
      'Ritwik Sen', 'Gurnoor Gill', 'Faiz Ansari', 'Suraj Negi', 'Zubin Daruwala'],
  },
];
const bowlersOf = (team) => team.batters.slice(6);

/** Innings 1: team 0 bats. Innings 2: team 1 bats. */
const newInnings = (number, target = null) => ({
  number,
  batting: number - 1,
  bowling: 2 - number,
  target,
  runs: 0,
  wickets: 0,
  legalBalls: 0,
  extras: { wide: 0, noball: 0, bye: 0, legbye: 0 },
  batters: {},
  bowlers: {},
  striker: null,
  nonStriker: null,
  nextBatter: 2,
  bowler: null,
  freeHit: false,
  thisOver: [],
  overRuns: [],
  fallOfWickets: [],
  partnership: { runs: 0, balls: 0 },
  ended: false,
});

export const newGame = (game) => ({ game, innings: [], complete: false, result: null });
export const current = (state) => state.innings[state.innings.length - 1] ?? null;

export const oversText = (legalBalls) => `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
export const runRate = (runs, legalBalls) => (legalBalls ? Math.round((runs * 600) / legalBalls) / 100 : 0);

const batter = (inn, name) => (inn.batters[name] ??= { name, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, how: null });
const bowlerFig = (inn, name) => (inn.bowlers[name] ??= { name, balls: 0, runs: 0, wickets: 0 });

/** Who is on strike and bowling for the next delivery. */
function lineup(inn) {
  const team = TEAMS[inn.batting];
  const striker = inn.striker ?? team.batters[0];
  const nonStriker = inn.nonStriker ?? team.batters[1];
  const attack = bowlersOf(TEAMS[inn.bowling]);
  const bowler = attack[Math.floor(inn.legalBalls / 6) % attack.length];
  return { striker, nonStriker, bowler };
}

const roll = (rng, table) => {
  let x = rng();
  for (const [value, p] of table) {
    if ((x -= p) < 0) return value;
  }
  return table[table.length - 1][0];
};

/** Decide the next delivery. Returns null when the game is over. */
export function nextDelivery(state, rng = Math.random) {
  if (state.complete) return null;
  let inn = current(state);
  if (!inn) inn = newInnings(1);
  else if (inn.ended) inn = newInnings(2, inn.runs + 1);

  const { striker, nonStriker, bowler } = lineup(inn);
  const d = {
    game: state.game,
    innings: inn.number,
    over: Math.floor(inn.legalBalls / 6) + 1,
    striker, nonStriker, bowler,
    runsBat: 0, extras: 0, extraType: null, wicket: null,
  };

  const kind = roll(rng, [['wide', 0.035], ['noball', 0.012], ['bye', 0.008], ['legbye', 0.018], ['wicket', 0.048], ['bat', 1]]);
  if (kind === 'wide') {
    d.extraType = 'wide';
    d.extras = rng() < 0.08 ? 2 : 1;
  } else if (kind === 'noball') {
    d.extraType = 'noball';
    d.extras = 1;
    d.runsBat = roll(rng, [[0, 0.35], [1, 0.3], [2, 0.1], [4, 0.15], [6, 0.1]]);
  } else if (kind === 'bye' || kind === 'legbye') {
    d.extraType = kind;
    d.extras = roll(rng, [[1, 0.8], [2, 0.1], [4, 0.1]]);
  } else if (kind === 'wicket') {
    const how = inn.freeHit ? 'run out' : roll(rng, [['caught', 0.55], ['bowled', 0.22], ['lbw', 0.12], ['run out', 0.07], ['stumped', 0.04]]);
    d.wicket = { kind: how, player: striker };
  } else {
    d.runsBat = roll(rng, [[0, 0.33], [1, 0.38], [2, 0.08], [3, 0.01], [4, 0.13], [6, 0.07]]);
  }
  return d;
}

/**
 * Apply one delivery and return the enriched ball (score snapshot included).
 * Mutates `state`.
 */
export function applyDelivery(state, d) {
  let inn = current(state);
  if (!inn || inn.number !== d.innings) {
    inn = newInnings(d.innings, d.innings === 2 ? current(state).runs + 1 : null);
    state.innings.push(inn);
  }
  const legal = d.extraType !== 'wide' && d.extraType !== 'noball';
  const total = d.runsBat + d.extras;
  if (inn.thisOver.length === 0) inn.overRuns.push(0);

  inn.striker = d.striker;
  inn.nonStriker = d.nonStriker;
  inn.bowler = d.bowler;
  const bat = batter(inn, d.striker);
  batter(inn, d.nonStriker);
  const bowl = bowlerFig(inn, d.bowler);

  inn.runs += total;
  inn.overRuns[inn.overRuns.length - 1] += total;
  if (d.extraType) inn.extras[d.extraType] += d.extras;
  if (legal) {
    inn.legalBalls += 1;
    bowl.balls += 1;
  }
  if (d.extraType !== 'wide') {
    bat.balls += 1;
    bat.runs += d.runsBat;
    if (d.runsBat === 4) bat.fours += 1;
    if (d.runsBat === 6) bat.sixes += 1;
  }
  if (d.extraType !== 'bye' && d.extraType !== 'legbye') bowl.runs += total;
  inn.partnership.runs += total;
  if (d.extraType !== 'wide') inn.partnership.balls += 1;

  const overNumber = d.over;
  const ballNumber = inn.legalBalls - (overNumber - 1) * 6;
  const suffix = { wide: 'wd', noball: 'nb', bye: 'b', legbye: 'lb' }[d.extraType] ?? '';
  const label = d.wicket ? 'W' : suffix ? `${total}${suffix}` : String(total);
  inn.thisOver.push(label);
  const thisOver = [...inn.thisOver];

  if (d.wicket) {
    inn.wickets += 1;
    bat.out = true;
    bat.how = d.wicket.kind === 'run out' ? 'run out' : `${d.wicket.kind} b ${d.bowler}`;
    if (d.wicket.kind !== 'run out') bowl.wickets += 1;
    inn.fallOfWickets.push({ wicket: inn.wickets, runs: inn.runs, overs: oversText(inn.legalBalls), over: overNumber, player: d.striker });
    inn.partnership = { runs: 0, balls: 0 };
    if (inn.wickets < 10) {
      inn.striker = TEAMS[inn.batting].batters[inn.nextBatter];
      inn.nextBatter += 1;
      batter(inn, inn.striker);
    }
  }

  // Runs physically run decide the change of ends (the 1-run wide penalty is not run).
  const ran = d.extraType === 'wide' ? d.extras - 1 : d.extraType === 'noball' ? d.runsBat : total;
  if (ran % 2 === 1) [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];

  inn.freeHit = d.extraType === 'noball' || (inn.freeHit && !legal);

  const overComplete = legal && inn.legalBalls % 6 === 0;
  const chased = inn.target !== null && inn.runs >= inn.target;
  const inningsEnd = chased || inn.wickets >= 10 || inn.legalBalls >= OVERS * 6;
  if (overComplete) {
    [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];
    inn.thisOver = [];
  }
  if (inningsEnd) {
    inn.ended = true;
    if (inn.number === 2) {
      state.complete = true;
      const [first, second] = state.innings;
      if (chased) state.result = `${TEAMS[1].name} won by ${10 - second.wickets} wickets`;
      else if (first.runs === second.runs) state.result = 'Match tied';
      else state.result = `${TEAMS[0].name} won by ${first.runs - second.runs} runs`;
    }
  }

  const fig = (name, onStrike) => ({ ...inn.batters[name], onStrike });
  const atCrease = inn.wickets >= 10 ? [fig(inn.nonStriker, false)].filter((b) => !b.out)
    : [fig(inn.striker, true), fig(inn.nonStriker, false)];

  return {
    ...d,
    legal,
    runs: total,
    label,
    ballLabel: `${overNumber - 1}.${ballNumber}`,
    battingTeam: TEAMS[inn.batting].name,
    bowlingTeam: TEAMS[inn.bowling].name,
    score: scoreboard(inn),
    batters: atCrease,
    bowlerFigures: { name: bowl.name, overs: oversText(bowl.balls), runs: bowl.runs, wickets: bowl.wickets },
    thisOver,
    overRuns: inn.overRuns[inn.overRuns.length - 1],
    overComplete,
    inningsEnd,
    gameEnd: state.complete,
    result: state.result,
    firstInnings: inn.number === 2 ? scoreboard(state.innings[0]) : null,
  };
}

export function scoreboard(inn) {
  const ballsLeft = OVERS * 6 - inn.legalBalls;
  const required = inn.target === null ? null : Math.max(inn.target - inn.runs, 0);
  return {
    team: TEAMS[inn.batting].name,
    short: TEAMS[inn.batting].short,
    innings: inn.number,
    runs: inn.runs,
    wickets: inn.wickets,
    legalBalls: inn.legalBalls,
    overs: oversText(inn.legalBalls),
    runRate: runRate(inn.runs, inn.legalBalls),
    target: inn.target,
    required,
    ballsLeft,
    requiredRunRate: required === null || !ballsLeft || inn.ended ? null : runRate(required, ballsLeft),
  };
}

export function rebuild(game, balls) {
  const state = newGame(game);
  for (const b of balls) applyDelivery(state, b);
  return state;
}

/**
 * The single over currently open for predictions: the next one that has not
 * started. It locks the moment its first delivery is stored.
 */
export function openOver(state) {
  const inn = current(state);
  if (state.complete) return { game: state.game + 1, innings: 1, over: 1 };
  if (!inn) return { game: state.game, innings: 1, over: 1 };
  if (inn.ended) return { game: state.game, innings: 2, over: 1 };
  const done = Math.floor(inn.legalBalls / 6);
  const over = inn.thisOver.length ? done + 2 : done + 1;
  if (over <= OVERS) return { game: state.game, innings: inn.number, over };
  return inn.number === 1 ? { game: state.game, innings: 2, over: 1 } : { game: state.game + 1, innings: 1, over: 1 };
}

export const BUCKETS = ['0-5', '6-10', '11+'];
export const bucketOf = (runs) => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');
export function points(predicted, runs) {
  const gap = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(bucketOf(runs)));
  return gap === 0 ? 10 : gap === 1 ? 3 : 0;
}
