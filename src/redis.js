// Small RESP client: just what pub/sub, the simulator lock and the rate limiter need.
import { connect } from 'node:net';

function parse(buf, at = 0) {
  const end = buf.indexOf('\r\n', at);
  if (end < 0) return null;
  const type = String.fromCharCode(buf[at]);
  const line = buf.toString('utf8', at + 1, end);
  const next = end + 2;
  if (type === '+') return [line, next];
  if (type === '-') return [new Error(line), next];
  if (type === ':') return [Number(line), next];
  if (type === '$') {
    const n = Number(line);
    if (n < 0) return [null, next];
    return buf.length < next + n + 2 ? null : [buf.toString('utf8', next, next + n), next + n + 2];
  }
  const items = [];
  let pos = next;
  for (let i = 0; i < Number(line); i++) {
    const r = parse(buf, pos);
    if (!r) return null;
    items.push(r[0]);
    pos = r[1];
  }
  return [items, pos];
}

const encode = (args) => `*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(String(a))}\r\n${a}\r\n`).join('')}`;

export function createRedis(url, { channel, onMessage } = {}) {
  const u = new URL(url);
  let socket, buffer, closed = false, ready = false;
  const waiting = [];

  function open() {
    buffer = Buffer.alloc(0);
    socket = connect(Number(u.port || 6379), u.hostname, () => {
      ready = true;
      if (u.password) command('AUTH', ...(u.username ? [u.username] : []), decodeURIComponent(u.password)).catch(() => {});
      if (channel) socket.write(encode(['SUBSCRIBE', channel]));
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let r = parse(buffer); r; r = parse(buffer)) {
        buffer = buffer.subarray(r[1]);
        const value = r[0];
        if (channel && Array.isArray(value) && value[0] === 'message') onMessage(value[2]);
        else if (!(channel && Array.isArray(value) && value[0] === 'subscribe')) {
          const w = waiting.shift();
          if (w) value instanceof Error ? w.reject(value) : w.resolve(value);
        }
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      ready = false;
      waiting.splice(0).forEach((w) => w.reject(new Error('redis connection lost')));
      if (!closed) setTimeout(open, 500);
    });
  }

  function command(...args) {
    return new Promise((resolve, reject) => {
      if (!ready) return reject(new Error('redis not connected'));
      waiting.push({ resolve, reject });
      socket.write(encode(args));
    });
  }

  open();
  return { command, close: () => { closed = true; socket.destroy(); } };
}
