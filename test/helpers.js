import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';

export async function startApp(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'krik-'));
  const app = await createApp({ DB_PATH: join(dir, 'db'), SIMULATOR: 'off', ADMIN_EMAIL: 'admin@test.local', ADMIN_PASSWORD: 'admin-pass-123', ...env });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;

  async function call(path, { token, body, method } = {}) {
    const res = await fetch(base + path, {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, headers: res.headers, data: await res.json() };
  }
  let n = 0;
  const fan = async (name = 'Fan') => (await call('/api/auth/signup', { body: { email: `f${++n}-${port}@test.local`, password: 'password123', name } })).data.token;
  const admin = async () => (await call('/api/auth/login', { body: { email: 'admin@test.local', password: 'admin-pass-123' } })).data.token;

  return {
    app, port, base, call, fan, admin, dir,
    async stop() { await app.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** A WebSocket client that records everything it receives. */
export function listen(port, since, matchId = 'demo') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}${since === undefined ? '' : `&since=${since}`}`);
  const messages = [];
  const waiters = new Set();
  ws.on('message', (raw) => {
    messages.push({ ...JSON.parse(raw), receivedAt: performance.now() });
    for (const check of waiters) check();
  });
  const until = (predicate, ms = 5000) => new Promise((resolve, reject) => {
    const check = () => { if (predicate(messages)) { clearTimeout(timer); waiters.delete(check); resolve(messages); } };
    const timer = setTimeout(() => reject(new Error('timed out waiting for messages')), ms);
    waiters.add(check);
    check();
  });
  const seqs = () => messages.filter((m) => m.type === 'ball').map((m) => m.seq);
  return { ws, messages, seqs, until, ready: until((m) => m.some((x) => x.type === 'hello')), close: () => ws.close() };
}

export const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
