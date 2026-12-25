// Wires storage, hub, simulator, AI and the HTTP API together.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createAuth } from './auth.js';
import { createStore } from './matches.js';
import { createHub } from './hub.js';
import { createRedis } from './redis.js';
import { createLimiter } from './ratelimit.js';
import { openOver, scoreboard } from './engine.js';
import { HttpError } from './errors.js';
import { createLlm } from './ai/llm.js';
import { createCommentator } from './ai/commentary.js';
import { ask } from './ai/ask.js';
import { isAbusive } from './ai/moderation.js';
import { summarise } from './ai/summary.js';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const SECURITY = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'",
};

export async function createApp(env = process.env) {
  const db = openDb(env.DB_PATH || 'data/krikbuzz.db');
  const auth = createAuth(db, env.JWT_SECRET);
  await auth.seedAdmin(env.ADMIN_EMAIL, env.ADMIN_PASSWORD);
  const store = createStore(db);
  const llm = createLlm(env);
  const redis = env.REDIS_URL ? createRedis(env.REDIS_URL) : null;
  const server = createServer(handle);
  const hub = createHub({ server, store, redis });
  const subscriber = redis && createRedis(env.REDIS_URL, {
    channel: 'krik',
    onMessage: (raw) => { const { matchId, msg } = JSON.parse(raw); hub.deliver(matchId, msg); },
  });
  const comment = createCommentator({
    llm, store, hub,
    perMinute: Number(env.LLM_COMMENTARY_PER_MIN) || 20,
    watching: () => Boolean(redis) || hub.size() > 0, // with replicas, fans may be on another instance
  });
  const chatLimit = createLimiter({ limit: 5, windowMs: 10_000, redis });
  const askLimit = createLimiter({ limit: 10, windowMs: 60_000, redis });
  const loginLimit = createLimiter({ limit: 10, windowMs: 60_000, redis });
  const signupLimit = createLimiter({ limit: 60, windowMs: 60_000, redis });

  const background = (promise) => promise.catch((err) => console.error('background task:', err.message));

  /** Bowl one ball and fan it out. Everything slow happens after the broadcast. */
  function bowl(matchId) {
    const { ball, settled, state } = store.produce(matchId);
    hub.publish(matchId, ball);
    background(comment(ball));
    if (settled) hub.publish(matchId, { type: 'scored', ...settled, leaderboard: store.leaderboard(matchId).slice(0, 20) });
    if (ball.inningsEnd) {
      background(summarise(structuredClone(state), ball.innings, llm).then((summary) => {
        store.saveSummary(matchId, summary);
        hub.publish(matchId, { type: 'summary', ...summary });
      }));
    }
    return ball;
  }

  // With several instances, a Redis lease makes exactly one of them run the simulator.
  const instance = randomUUID();
  const tickMs = Math.min(Number(env.TICK_MS) || 2000, 3000);
  async function isLeader() {
    if (!redis) return true;
    try {
      return Boolean(await redis.command('EVAL',
        "local v=redis.call('GET',KEYS[1]) if v==false or v==ARGV[1] then redis.call('SET',KEYS[1],ARGV[1],'PX',ARGV[2]) return 1 end return 0",
        1, 'krik:sim', instance, Math.round(tickMs * 1.5)));
    } catch {
      return false;
    }
  }
  let ticking = false;
  const simulator = env.SIMULATOR === 'off' ? null : setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try {
      if (await isLeader()) bowl('demo');
    } catch (err) {
      console.error('simulator:', err.message);
    } finally {
      ticking = false;
    }
  }, tickMs);

  const cards = new Map(); // one computation per ball, however many fans ask
  const card = (matchId) => {
    const seq = store.lastSeq(matchId);
    if (cards.get(matchId)?.seq === seq) return cards.get(matchId).value;
    const s = store.state(matchId);
    const value = structuredClone({
      game: s.game,
      complete: s.complete,
      result: s.result,
      innings: s.innings.map((i) => ({
        ...scoreboard(i), extras: i.extras, fallOfWickets: i.fallOfWickets, overRuns: i.overRuns,
        batters: Object.values(i.batters), bowlers: Object.values(i.bowlers),
      })),
    });
    cards.set(matchId, { seq, value });
    return value;
  };

  const routes = [
    ['GET', /^\/api\/health$/, () => ({ status: 'ok' })],
    ['POST', /^\/api\/auth\/signup$/, async ({ body, ip }) => {
      const wait = await signupLimit(`signup:${ip}`);
      if (wait) throw tooMany(wait, 'Too many sign-ups, try again shortly');
      return [201, await auth.signup(body)];
    }],
    ['POST', /^\/api\/auth\/login$/, async ({ body, ip }) => {
      const wait = await loginLimit(`${ip}:${String(body.email).toLowerCase()}`);
      if (wait) throw tooMany(wait, 'Too many login attempts');
      return auth.login(body);
    }],
    ['GET', /^\/api\/me$/, ({ req }) => ({ user: auth.requireUser(req) })],
    ['GET', /^\/api\/matches$/, () => ({
      matches: store.matches().map((m) => ({ ...m, score: card(m.id).innings.at(-1) ?? null })),
    })],
    ['GET', /^\/api\/matches\/([\w-]+)$/, ({ match }) => ({
      match,
      scorecard: card(match.id),
      latestSeq: store.lastSeq(match.id),
      balls: store.recentBalls(match.id, 40),
      openOver: openOver(store.state(match.id)),
      chat: store.recentChat(match.id),
      summaries: store.summaries(match.id),
    })],
    ['GET', /^\/api\/matches\/([\w-]+)\/balls$/, ({ match, url }) => {
      const since = Number(url.searchParams.get('since') ?? 0);
      if (!Number.isInteger(since) || since < 0) throw new HttpError(400, 'since must be a non-negative integer');
      return { balls: store.ballsSince(match.id, since) };
    }],
    ['GET', /^\/api\/matches\/([\w-]+)\/leaderboard$/, ({ match, req }) => {
      const all = store.leaderboard(match.id);
      const user = auth.userFrom(req);
      return {
        leaderboard: all.slice(0, 50),
        me: user ? all.find((r) => r.userId === user.id) ?? null : null,
        predictions: user ? store.myPredictions(match.id, user.id) : [],
        openOver: openOver(store.state(match.id)),
      };
    }],
    ['POST', /^\/api\/matches\/([\w-]+)\/predictions$/, ({ match, req, body }) => {
      const user = auth.requireUser(req);
      return [201, { prediction: store.predict(match.id, user.id, body) }];
    }],
    ['POST', /^\/api\/matches\/([\w-]+)\/chat$/, async ({ match, req, body }) => {
      const user = auth.requireUser(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text || text.length > 280) throw new HttpError(400, 'Message must be 1 to 280 characters');
      const wait = await chatLimit(user.id); // before moderation, so floods never reach the model
      if (wait) throw tooMany(wait, 'Slow down: 5 messages per 10 seconds');
      if (await isAbusive(text, llm)) throw new HttpError(422, 'Message blocked by moderation');
      const message = store.addChat(match.id, user, text);
      hub.publish(match.id, { type: 'chat', ...message });
      return [201, { message }];
    }],
    ['POST', /^\/api\/matches\/([\w-]+)\/ask$/, async ({ match, req, body }) => {
      const user = auth.requireUser(req);
      const question = typeof body.question === 'string' ? body.question.trim() : '';
      if (!question || question.length > 200) throw new HttpError(400, 'Question must be 1 to 200 characters');
      const wait = await askLimit(user.id);
      if (wait) throw tooMany(wait, 'Too many questions, try again shortly');
      return ask(store.state(match.id), question, llm);
    }],
    ['POST', /^\/api\/matches\/([\w-]+)\/simulate$/, ({ match, req, body }) => {
      auth.requireUser(req, 'admin');
      const n = body.balls === undefined ? 1 : Number(body.balls);
      if (!Number.isInteger(n) || n < 1 || n > 36) throw new HttpError(400, 'balls must be 1 to 36');
      return { balls: Array.from({ length: n }, () => bowl(match.id)) };
    }],
  ];

  function tooMany(waitMs, message) {
    return new HttpError(429, message, { 'retry-after': Math.ceil(waitMs / 1000) });
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 10_000) { reject(new HttpError(413, 'Request too large')); req.pause(); } else chunks.push(c);
      });
      req.on('end', () => {
        try {
          const value = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
          if (!value || typeof value !== 'object') throw new Error();
          resolve(value);
        } catch {
          reject(new HttpError(400, 'Body must be a JSON object'));
        }
      });
      req.on('error', reject);
    });
  }

  function reply(res, status, data, headers = {}) {
    res.writeHead(status, {
      ...SECURITY, 'content-type': 'application/json', 'cache-control': 'no-store',
      'access-control-allow-origin': '*', ...headers,
    });
    res.end(JSON.stringify(data));
  }

  async function serveStatic(path, res) {
    const file = normalize(join(PUBLIC, path === '/' ? 'index.html' : path));
    if (!file.startsWith(PUBLIC) || !TYPES[extname(file)]) return reply(res, 404, { error: 'Not found' });
    try {
      const data = await readFile(file);
      res.writeHead(200, { ...SECURITY, 'content-type': TYPES[extname(file)], 'cache-control': 'no-cache' });
      res.end(data);
    } catch {
      reply(res, 404, { error: 'Not found' });
    }
  }

  async function handle(req, res) {
    try {
      const url = new URL(req.url, 'http://x');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST' });
        return res.end();
      }
      if (!url.pathname.startsWith('/api/')) return await serveStatic(url.pathname, res);
      for (const [method, pattern, fn] of routes) {
        const m = req.method === method && url.pathname.match(pattern);
        if (!m) continue;
        const match = m[1] ? store.match(m[1]) : undefined;
        if (m[1] && !match) throw new HttpError(404, 'No such match');
        const body = method === 'POST' ? await readBody(req) : {};
        const ip = (env.TRUST_PROXY && req.headers['x-forwarded-for']?.split(',').at(-1).trim()) || req.socket.remoteAddress;
        const out = await fn({ req, url, match, body, ip });
        return Array.isArray(out) ? reply(res, out[0], out[1]) : reply(res, 200, out);
      }
      throw new HttpError(404, 'Not found');
    } catch (err) {
      if (!(err instanceof HttpError)) console.error(err);
      if (!res.headersSent) reply(res, err.status ?? 500, { error: err.status ? err.message : 'Something went wrong' }, err.headers);
    }
  }

  if (simulator && store.lastSeq('demo') === 0 && (await isLeader())) bowl('demo');

  return {
    server,
    store,
    llm,
    async close() {
      clearInterval(simulator);
      hub.close();
      redis?.close();
      subscriber?.close();
      await new Promise((r) => { server.close(r); server.closeAllConnections(); });
      db.close();
    },
  };
}
