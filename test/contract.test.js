import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { listen, range, startApp } from './helpers.js';

let t, adminToken;
before(async () => { t = await startApp(); adminToken = await t.admin(); });
after(() => t.stop());

const bowl = (balls = 1) => t.call('/api/matches/demo/simulate', { token: adminToken, body: { balls } });
const latest = () => t.app.store.lastSeq('demo');

test('health and matches', async () => {
  assert.deepEqual((await t.call('/api/health')).data, { status: 'ok' });
  assert.equal((await t.call('/api/matches')).data.matches[0].id, 'demo');
  assert.equal((await t.call('/api/matches/nope/balls')).status, 404);
});

test('auth: signup, login, and nobody can self-assign admin', async () => {
  const body = { email: 'Asha@Test.local', password: 'password123', name: 'Asha', role: 'admin' };
  const signup = await t.call('/api/auth/signup', { body });
  assert.equal(signup.status, 201);
  assert.equal(signup.data.user.role, 'fan');
  assert.equal(signup.data.user.password, undefined);
  assert.equal((await t.call('/api/auth/signup', { body })).status, 409);
  const login = await t.call('/api/auth/login', { body: { email: 'asha@test.local', password: 'password123' } });
  assert.ok(login.data.token);
  assert.equal((await t.call('/api/auth/login', { body: { ...body, password: 'wrongpass1' } })).status, 401);
});

test('simulate is admin only, and forged tokens are rejected', async () => {
  const path = '/api/matches/demo/simulate';
  assert.equal((await t.call(path, { body: {} })).status, 401);
  assert.equal((await t.call(path, { body: {}, token: await t.fan() })).status, 403);
  const [head, payload] = adminToken.split('.');
  const forged = `${head}.${payload}.${createHmac('sha256', 'guess').update(`${head}.${payload}`).digest('base64url')}`;
  assert.equal((await t.call(path, { body: {}, token: forged })).status, 401);
  assert.equal((await bowl(3)).data.balls.length, 3);
});

test('balls?since returns every later ball in order', async () => {
  await bowl(10);
  const { data } = await t.call(`/api/matches/demo/balls?since=${latest() - 5}`);
  assert.deepEqual(data.balls.map((b) => b.seq), range(latest() - 4, latest()));
  assert.ok(data.balls.every((b) => b.type === 'ball'));
});

test('50 clients each get every ball within 1 second', async () => {
  const clients = range(1, 50).map(() => listen(t.port));
  await Promise.all(clients.map((c) => c.ready));
  const from = latest();
  let worst = 0;
  for (let i = 0; i < 12; i++) {
    const sent = performance.now();
    await bowl();
    const seq = latest();
    await Promise.all(clients.map((c) => c.until(() => c.seqs().includes(seq))));
    for (const c of clients) worst = Math.max(worst, c.messages.find((m) => m.type === 'ball' && m.seq === seq).receivedAt - sent);
  }
  for (const c of clients) { assert.deepEqual(c.seqs(), range(from + 1, from + 12)); c.close(); }
  assert.ok(worst < 1000, `slowest delivery ${worst}ms`);
  console.log(`# slowest of 600 deliveries on loopback: ${worst.toFixed(0)} ms`);
});

test('reconnect replays every missed ball in order before live ones', async () => {
  const first = listen(t.port);
  await first.ready;
  await bowl(3);
  await first.until(() => first.seqs().length === 3);
  const lastSeen = first.seqs().at(-1);
  first.close();
  for (let i = 0; i < 30; i++) await bowl(36); // more than one replay page while away
  const again = listen(t.port, lastSeen);
  const live = bowl(5); // balls bowled while the replay is in progress
  await live;
  await again.until(() => again.seqs().at(-1) === latest(), 10_000);
  assert.deepEqual(again.seqs(), range(lastSeen + 1, latest()));
  again.close();
});

test('a full replay from 0 reaches a new client without gaps', async () => {
  const all = listen(t.port, 0);
  await all.until(() => all.seqs().at(-1) === latest(), 15_000);
  assert.deepEqual(all.seqs(), range(1, latest()));
  all.close();
});

test('predictions: one per over, locked once started, scored after it', async () => {
  const token = await t.fan('Predictor');
  const predict = (body) => t.call('/api/matches/demo/predictions', { token, body });
  const open = async () => (await t.call('/api/matches/demo/leaderboard')).data.openOver;
  const slot = await open();
  assert.equal((await predict({ ...slot, bucket: '7' })).status, 400);
  assert.equal((await t.call('/api/matches/demo/predictions', { body: { ...slot, bucket: '0-5' } })).status, 401);
  const both = await Promise.all([predict({ ...slot, bucket: '6-10' }), predict({ ...slot, bucket: '11+' })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);

  const other = await t.fan('Late');
  let done = false, balls = [];
  while (!done) {
    balls = (await bowl()).data.balls;
    const b = balls[0];
    if (b.game === slot.game && b.innings === slot.innings && b.over === slot.over) {
      const late = await t.call('/api/matches/demo/predictions', { token: other, body: { ...slot, bucket: '0-5' } });
      assert.equal(late.status, 409);
      done = b.overComplete || b.inningsEnd;
    }
  }
  const { data } = await t.call('/api/matches/demo/leaderboard', { token });
  const mine = data.predictions[0];
  assert.equal(mine.status, 'scored');
  assert.equal(mine.actualRuns, balls[0].overRuns);
  const bucket = mine.actualRuns <= 5 ? 0 : mine.actualRuns <= 10 ? 1 : 2;
  const gap = Math.abs(bucket - ['0-5', '6-10', '11+'].indexOf(mine.bucket));
  assert.equal(mine.points, [10, 3, 0][gap]);
  assert.equal(data.me.points, mine.points);
});

test('chat: broadcast, abuse gets 422, sixth message in 10s gets 429', async () => {
  const token = await t.fan('Chatter');
  const watcher = listen(t.port);
  await watcher.ready;
  const say = (text) => t.call('/api/matches/demo/chat', { token, body: { text } });
  assert.equal((await say('what a game')).status, 201);
  await watcher.until((m) => m.some((x) => x.type === 'chat' && x.text === 'what a game'));
  assert.equal((await say('you chutiya')).status, 422);
  for (let i = 0; i < 3; i++) assert.equal((await say(`go team ${i}`)).status, 201);
  const sixth = await say('one more');
  assert.equal(sixth.status, 429);
  assert.ok(Number(sixth.headers.get('retry-after')) > 0);
  assert.ok(!watcher.messages.some((m) => m.text?.includes('chutiya')));
  watcher.close();
});

test('ask returns { answer } and needs a login', async () => {
  const body = { question: 'who is the top scorer?' };
  assert.equal((await t.call('/api/matches/demo/ask', { body })).status, 401);
  const res = await t.call('/api/matches/demo/ask', { token: await t.fan(), body });
  assert.match(res.data.answer, /Top scorer/);
});

test('commentary follows each ball and is stored; innings end produces a summary', async () => {
  const client = listen(t.port);
  await client.ready;
  const [ball] = (await bowl()).data.balls;
  await client.until((m) => m.some((x) => x.type === 'commentary' && x.ballSeq === ball.seq));
  assert.ok((await t.call(`/api/matches/demo/balls?since=${ball.seq - 1}`)).data.balls[0].commentary);
  while (!client.messages.some((m) => m.type === 'summary')) await bowl(36);
  assert.equal(client.messages.find((m) => m.type === 'summary').highlights.length, 3);
  client.close();
});

test('bad input is handled', async () => {
  const res = await fetch(`${t.base}/api/auth/signup`, { method: 'POST', body: '{nope' });
  assert.equal(res.status, 400);
  assert.equal((await fetch(`${t.base}/..%2f..%2fpackage.json`)).status, 404);
  assert.equal((await t.call('/api/matches/demo/balls?since=abc')).status, 400);
});
