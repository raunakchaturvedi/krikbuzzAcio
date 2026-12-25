// Two instances over real Redis, and the LLM paths against a local stand-in model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { listen, range, startApp } from './helpers.js';
import { createLlm } from '../src/ai/llm.js';
import { createCommentator } from '../src/ai/commentary.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasRedis = spawnSync('redis-server', ['--version']).status === 0;

test('two instances: a ball bowled on one reaches fans on both, once, in order', { skip: !hasRedis && 'redis-server not installed' }, async () => {
  const port = 6390 + Math.floor(Math.random() * 500);
  const redis = spawn('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  await sleep(500);
  const env = { REDIS_URL: `redis://127.0.0.1:${port}` };
  const a = await startApp(env);
  const b = await startApp({ ...env, DB_PATH: `${a.dir}/db` });
  try {
    await sleep(300);
    const fans = [listen(a.port), listen(b.port)];
    await Promise.all(fans.map((f) => f.ready));
    const token = await a.admin();
    for (let i = 0; i < 6; i++) await (i % 2 ? b : a).call('/api/matches/demo/simulate', { token, body: {} });
    for (const f of fans) await f.until(() => f.seqs().includes(6));
    for (const f of fans) assert.deepEqual(f.seqs(), range(1, 6));
    // Chat rate limit is shared through Redis: 5 in total, not 5 per instance.
    const fan = await a.fan();
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await (i % 2 ? b : a).call('/api/matches/demo/chat', { token: fan, body: { text: `hi ${i}` } })).status);
    assert.deepEqual(codes, [201, 201, 201, 201, 201, 429]);
    fans.forEach((f) => f.close());
  } finally {
    await b.app.close();
    await a.stop();
    redis.kill();
  }
});

test('only one of two instances runs the simulator', { skip: !hasRedis && 'redis-server not installed' }, async () => {
  const port = 6900 + Math.floor(Math.random() * 500);
  const redis = spawn('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  await sleep(500);
  const env = { REDIS_URL: `redis://127.0.0.1:${port}`, SIMULATOR: 'on', TICK_MS: '200' };
  const a = await startApp(env);
  const b = await startApp({ ...env, DB_PATH: `${a.dir}/db` });
  try {
    await sleep(2100);
    const n = a.app.store.lastSeq('demo');
    assert.ok(n >= 6 && n <= 13, `expected about 10 balls from one leader, got ${n}`);
  } finally {
    await b.app.close();
    await a.stop();
    redis.kill();
  }
});

test('a rate-limited task does not pause the other AI tasks', async () => {
  const model = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (raw.includes('commentator')) { res.statusCode = 429; return res.end(); }
      res.end(JSON.stringify({ choices: [{ message: { content: 'BLOCK' } }] }));
    });
  });
  await new Promise((r) => model.listen(0, '127.0.0.1', r));
  const llm = createLlm({ LLM_BASE_URL: `http://127.0.0.1:${model.address().port}`, LLM_API_KEY: 'k', LLM_MODEL: 'stub' });
  assert.equal(await llm.complete('commentator', 'x', { task: 'commentary' }), null);
  assert.equal(await llm.complete('moderate', 'x', { task: 'moderation' }), 'BLOCK');
  model.close();
});

test('commentary stays inside its per-minute budget and skips an empty room', async () => {
  let calls = 0, watching = true;
  const comment = createCommentator({
    llm: { enabled: true, complete: async () => { calls++; return null; } },
    store: { setCommentary() {} }, hub: { publish() {} }, perMinute: 2, watching: () => watching,
  });
  const ball = { seq: 1, bowler: 'a', striker: 'b', runs: 0, runsBat: 0 };
  for (let i = 0; i < 5; i++) await comment(ball);
  assert.equal(calls, 2);
  watching = false;
  await comment(ball);
  assert.equal(calls, 2);
});

test('LLM: slow commentary never delays balls; moderation and grounding use the model', async () => {
  const seen = [];
  const model = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const [system, user] = JSON.parse(raw).messages.map((m) => m.content);
      seen.push(system);
      const content = system.includes('moderate') ? (user.includes('sneaky') ? 'BLOCK' : 'ALLOW') : 'What a century, 100 up!';
      setTimeout(() => res.end(JSON.stringify({ choices: [{ message: { content } }] })), system.includes('commentator') ? 1500 : 0);
    });
  });
  await new Promise((r) => model.listen(0, '127.0.0.1', r));
  const t = await startApp({ LLM_BASE_URL: `http://127.0.0.1:${model.address().port}`, LLM_API_KEY: 'test', LLM_MODEL: 'stub' });
  try {
    const client = listen(t.port);
    await client.ready;
    const admin = await t.admin();
    const start = performance.now();
    await t.call('/api/matches/demo/simulate', { token: admin, body: {} });
    await client.until(() => client.seqs().length === 1);
    assert.ok(performance.now() - start < 1000, 'ball must not wait for the model');
    await client.until((m) => m.some((x) => x.type === 'commentary'));
    const line = client.messages.find((x) => x.type === 'commentary');
    assert.equal(line.source, 'template'); // the invented "100" was rejected
    const chat = await t.call('/api/matches/demo/chat', { token: await t.fan(), body: { text: 'a sneaky insult' } });
    assert.equal(chat.status, 422);
    assert.ok(seen.length >= 2);
    client.close();
  } finally {
    await t.stop();
    model.close();
  }
});
