// Usage: npm run loadtest -- https://your-app.example.com [clients] [seconds]
import { WebSocket } from 'ws';

const [base = 'http://127.0.0.1:3000', clients = '50', seconds = '30'] = process.argv.slice(2);
const url = `${base.replace(/^http/, 'ws')}/ws?matchId=demo`;
const arrivals = new Map(); // seq -> arrival times
let ready = 0;

const sockets = Array.from({ length: Number(clients) }, () => {
  const ws = new WebSocket(url);
  ws.on('open', () => ready++);
  ws.on('error', (e) => console.error('socket:', e.message));
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type !== 'ball') return;
    if (!arrivals.has(m.seq)) arrivals.set(m.seq, []);
    arrivals.get(m.seq).push({ at: Date.now(), age: Date.now() - m.ts });
  });
  return ws;
});

setTimeout(() => {
  // Drop the first and last ball: clients may have joined or left mid-broadcast.
  const balls = [...arrivals.keys()].sort((a, b) => a - b).slice(1, -1).map((s) => arrivals.get(s));
  const missed = balls.reduce((n, b) => n + (ready - b.length), 0);
  const spread = Math.max(0, ...balls.map((b) => Math.max(...b.map((x) => x.at)) - Math.min(...b.map((x) => x.at))));
  const age = Math.max(0, ...balls.flatMap((b) => b.map((x) => x.age)));
  console.log({ connected: ready, balls: balls.length, missedDeliveries: missed, worstSpreadMs: spread, worstServerToClientMs: age, note: 'the last figure includes clock difference between machines' });
  sockets.forEach((ws) => ws.close());
  process.exit(ready === Number(clients) && balls.length && !missed && spread < 1000 ? 0 : 1);
}, Number(seconds) * 1000);
