// Match service: storage queries, ball production and prediction scoring.
import { tx } from './db.js';
import { applyDelivery, bucketOf, BUCKETS, newGame, nextDelivery, openOver, OVERS, points, rebuild } from './engine.js';
import { HttpError } from './errors.js';

const toBall = (row) => ({
  ...JSON.parse(row.data),
  commentary: row.commentary,
  commentarySource: row.commentary_source,
});

export function createStore(db) {
  const q = {
    match: db.prepare('SELECT * FROM matches WHERE id=?'),
    lastSeq: db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM balls WHERE match_id=?'),
    lastGame: db.prepare('SELECT game FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT 1'),
    since: db.prepare('SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq LIMIT ?'),
    recent: db.prepare('SELECT * FROM balls WHERE match_id=? ORDER BY seq DESC LIMIT ?'),
    game: db.prepare('SELECT data FROM balls WHERE match_id=? AND game=? ORDER BY seq'),
    insert: db.prepare('INSERT INTO balls(match_id,seq,game,innings,over_no,data) VALUES (?,?,?,?,?,?)'),
    commentary: db.prepare('UPDATE balls SET commentary=?, commentary_source=? WHERE match_id=? AND seq=?'),
    leaderboard: db.prepare(`
      SELECT u.id AS userId, u.name, SUM(p.points) AS points,
             SUM(p.points=10) AS exact, SUM(p.status='scored') AS scored
      FROM predictions p JOIN users u ON u.id=p.user_id WHERE p.match_id=?
      GROUP BY u.id ORDER BY points DESC, exact DESC, scored ASC, u.id ASC`),
  };

  let cache = new Map(); // matchId -> { seq, state }

  /** Current game state, rebuilt from storage if another writer moved ahead. */
  function state(matchId) {
    const seq = q.lastSeq.get(matchId).seq;
    const hit = cache.get(matchId);
    if (hit && hit.seq === seq) return hit.state;
    const game = q.lastGame.get(matchId)?.game ?? 1;
    const fresh = rebuild(game, q.game.all(matchId, game).map((r) => JSON.parse(r.data)));
    cache.set(matchId, { seq, state: fresh });
    return fresh;
  }

  /** Bowl one ball: store it and settle predictions atomically. */
  function produce(matchId, rng) {
    try {
      return tx(db, () => {
        let s = state(matchId);
        if (s.complete) s = newGame(s.game + 1);
        const seq = q.lastSeq.get(matchId).seq + 1;
        const ball = { type: 'ball', matchId, seq, ...applyDelivery(s, nextDelivery(s, rng)), ts: Date.now() };
        ball.openOver = openOver(s); // lets clients show the open prediction without asking
        q.insert.run(matchId, seq, ball.game, ball.innings, ball.over, JSON.stringify(ball));
        let settled = null;
        if (ball.overComplete || ball.inningsEnd) settled = settle(matchId, ball);
        cache.set(matchId, { seq, state: s });
        return { ball: { ...ball, commentary: null, commentarySource: null }, settled, state: s };
      });
    } catch (err) {
      cache.delete(matchId); // the cached state may be ahead of what was committed
      throw err;
    }
  }

  function settle(matchId, ball) {
    const key = [matchId, ball.game, ball.innings];
    const rows = db
      .prepare("SELECT id, bucket FROM predictions WHERE match_id=? AND game=? AND innings=? AND over_no=? AND status='pending'")
      .all(...key, ball.over);
    const update = db.prepare("UPDATE predictions SET status='scored', actual_runs=?, points=? WHERE id=?");
    for (const p of rows) update.run(ball.overRuns, points(p.bucket, ball.overRuns), p.id);
    if (ball.inningsEnd) {
      db.prepare("UPDATE predictions SET status='void' WHERE match_id=? AND game=? AND innings=? AND over_no>? AND status='pending'")
        .run(...key, ball.over);
    }
    return { game: ball.game, innings: ball.innings, over: ball.over, runs: ball.overRuns, bucket: bucketOf(ball.overRuns) };
  }

  function predict(matchId, userId, body) {
    const innings = Number(body.innings);
    const over = Number(body.over);
    const bucket = body.bucket;
    if (![1, 2].includes(innings)) throw new HttpError(400, 'innings must be 1 or 2');
    if (!Number.isInteger(over) || over < 1 || over > OVERS) throw new HttpError(400, `over must be 1 to ${OVERS}`);
    if (!BUCKETS.includes(bucket)) throw new HttpError(400, `bucket must be one of ${BUCKETS.join(', ')}`);
    return tx(db, () => {
      const open = openOver(state(matchId));
      const game = open.game;
      const existing = db
        .prepare('SELECT 1 FROM predictions WHERE match_id=? AND game=? AND innings=? AND over_no=? AND user_id=?')
        .get(matchId, game, innings, over, userId);
      if (existing) throw new HttpError(409, 'You already predicted this over');
      if (innings !== open.innings || over !== open.over) {
        const past = innings < open.innings || (innings === open.innings && over < open.over);
        throw new HttpError(409, `${past ? 'That over is locked' : 'That over is not open yet'}. Open now: innings ${open.innings}, over ${open.over}`);
      }
      db.prepare('INSERT INTO predictions(match_id,game,innings,over_no,user_id,bucket,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(matchId, game, innings, over, userId, bucket, Date.now());
      return { game, innings, over, bucket, status: 'pending' };
    });
  }

  return {
    db,
    match: (id) => (id ? q.match.get(id) : undefined),
    matches: () => db.prepare('SELECT * FROM matches').all(),
    lastSeq: (id) => q.lastSeq.get(id).seq,
    ballsSince: (id, since, limit = -1) => q.since.all(id, since, limit).map(toBall),
    recentBalls: (id, n) => q.recent.all(id, n).map(toBall).reverse(),
    setCommentary: (id, seq, text, source) => q.commentary.run(text, source, id, seq),
    leaderboard: (id) => q.leaderboard.all(id).map((r, i) => ({ rank: i + 1, ...r })),
    myPredictions: (id, userId) =>
      db.prepare(`SELECT game, innings, over_no AS "over", bucket, status, actual_runs AS actualRuns, points
                  FROM predictions WHERE match_id=? AND user_id=? ORDER BY id DESC LIMIT 20`).all(id, userId),
    addChat(matchId, user, text) {
      const row = db.prepare('INSERT INTO chat(match_id,user_id,text,created_at) VALUES (?,?,?,?) RETURNING id, created_at AS ts')
        .get(matchId, user.id, text, Date.now());
      return { id: row.id, name: user.name, text, ts: row.ts };
    },
    recentChat: (id) =>
      db.prepare(`SELECT c.id, u.name, c.text, c.created_at AS ts FROM chat c JOIN users u ON u.id=c.user_id
                  WHERE c.match_id=? ORDER BY c.id DESC LIMIT 50`).all(id).reverse(),
    saveSummary: (id, s) =>
      db.prepare('INSERT OR REPLACE INTO summaries VALUES (?,?,?,?)').run(id, s.game, s.innings, JSON.stringify(s)),
    summaries: (id) =>
      db.prepare('SELECT data FROM summaries WHERE match_id=? ORDER BY game DESC, innings DESC LIMIT 2').all(id).map((r) => JSON.parse(r.data)),
    state,
    produce,
    predict,
  };
}
