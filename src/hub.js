// WebSocket hub. One rule keeps delivery correct: every socket remembers the last
// seq it was sent, and only ever receives the next one. Gaps are filled from the DB.
import { WebSocketServer, WebSocket } from 'ws';

const PAGE = 500;
const MAX_BUFFER = 4 * 1024 * 1024;
const HEARTBEAT_MS = 5000;

export function createHub({ server, store, redis }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const rooms = new Map();
  const room = (id) => rooms.get(id) ?? rooms.set(id, new Set()).get(id);

  function send(ws, text) {
    if (ws.readyState !== WebSocket.OPEN) return;
    // A fan on a very slow link is dropped; it reconnects with `since` and catches up.
    if (ws.bufferedAmount > MAX_BUFFER) return ws.terminate();
    ws.send(text);
  }

  function sendBall(ws, ball, text) {
    if (ball.seq <= ws.lastSeq) return;
    if (ball.seq > ws.lastSeq + 1) {
      for (const missed of store.ballsSince(ws.matchId, ws.lastSeq, ball.seq - ws.lastSeq - 1)) {
        send(ws, JSON.stringify(missed));
      }
    }
    send(ws, text);
    ws.lastSeq = ball.seq;
  }

  function deliver(matchId, msg) {
    const sockets = rooms.get(matchId);
    if (!sockets?.size) return;
    const text = JSON.stringify(msg); // serialise once for the whole room
    for (const ws of sockets) msg.type === 'ball' ? sendBall(ws, msg, text) : send(ws, text);
  }

  async function catchUp(ws) {
    // Page through the backlog without blocking the event loop. The last (short)
    // page and joining the room happen in one tick, so no ball can slip between.
    for (;;) {
      if (ws.readyState !== WebSocket.OPEN) return;
      const page = store.ballsSince(ws.matchId, ws.lastSeq, PAGE);
      for (const ball of page) {
        send(ws, JSON.stringify(ball));
        ws.lastSeq = ball.seq;
      }
      if (page.length < PAGE) break;
      // Let a long replay drain before sending more, so it never trips the slow-client limit.
      do { await new Promise((r) => setTimeout(r, ws.bufferedAmount > MAX_BUFFER / 4 ? 20 : 0)); }
      while (ws.readyState === WebSocket.OPEN && ws.bufferedAmount > MAX_BUFFER / 4);
    }
    room(ws.matchId).add(ws);
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    const matchId = url.searchParams.get('matchId');
    if (url.pathname !== '/ws' || !store.match(matchId)) return socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const latest = store.lastSeq(matchId);
      const raw = url.searchParams.get('since');
      const since = raw === null ? latest : Math.min(Math.max(Math.trunc(Number(raw)) || 0, 0), latest);
      ws.matchId = matchId;
      ws.lastSeq = since;
      ws.alive = true;
      ws.on('pong', () => (ws.alive = true));
      ws.on('error', () => {});
      ws.on('close', () => room(matchId).delete(ws));
      send(ws, JSON.stringify({ type: 'hello', matchId, latestSeq: latest }));
      catchUp(ws).catch((err) => { console.error('catch-up failed', err); ws.terminate(); });
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
      send(ws, '{"type":"heartbeat"}');
    }
  }, HEARTBEAT_MS);

  // Safety net for replicas: if a pub/sub message is lost, pull from the DB.
  const sweep = redis && setInterval(() => {
    for (const [matchId, sockets] of rooms) {
      if (!sockets.size) continue;
      const latest = store.lastSeq(matchId);
      for (const ws of sockets) {
        if (ws.lastSeq < latest) {
          for (const ball of store.ballsSince(matchId, ws.lastSeq, PAGE)) sendBall(ws, ball, JSON.stringify(ball));
        }
      }
    }
  }, 2000);

  function publish(matchId, msg) {
    if (!redis) return deliver(matchId, msg);
    redis.command('PUBLISH', 'krik', JSON.stringify({ matchId, msg })).catch(() => deliver(matchId, msg));
  }

  return {
    publish,
    deliver,
    size: () => wss.clients.size,
    close() {
      clearInterval(heartbeat);
      clearInterval(sweep);
      for (const ws of wss.clients) ws.terminate();
    },
  };
}
