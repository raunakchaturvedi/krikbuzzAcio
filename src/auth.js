import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError } from './errors.js';

const scryptAsync = promisify(scrypt);
const b64 = (v) => Buffer.from(v).toString('base64url');

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 32);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  const [salt, key] = stored.split(':').map((h) => Buffer.from(h, 'hex'));
  return timingSafeEqual(key, await scryptAsync(password, salt, 32));
}

export function createAuth(db, secretFromEnv) {
  // Without JWT_SECRET, a random secret is kept in the database so restarts and replicas agree.
  db.prepare("INSERT OR IGNORE INTO settings VALUES ('jwt_secret', ?)").run(randomBytes(32).toString('hex'));
  const secret = secretFromEnv || db.prepare("SELECT value FROM settings WHERE key='jwt_secret'").get().value;
  const sign = (data) => createHmac('sha256', secret).update(data).digest('base64url');
  const dummy = hashPassword('timing-equaliser');
  const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });

  function issue(user) {
    const body = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(
      JSON.stringify({ sub: user.id, exp: Math.floor(Date.now() / 1000) + 7 * 86400 }),
    )}`;
    return { token: `${body}.${sign(body)}`, user: publicUser(user) };
  }

  /** The role always comes from the database, never from the token or the client. */
  function userFrom(req) {
    const [scheme, token] = (req.headers.authorization || '').split(' ');
    if (scheme !== 'Bearer' || !token) return null;
    const [head, payload, sig, extra] = token.split('.');
    if (!sig || extra !== undefined) return null;
    const expected = Buffer.from(sign(`${head}.${payload}`));
    const given = Buffer.from(sig);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const { sub, exp } = JSON.parse(Buffer.from(payload, 'base64url'));
      if (!(exp > Date.now() / 1000)) return null;
      const u = db.prepare('SELECT * FROM users WHERE id=?').get(sub);
      return u ? publicUser(u) : null;
    } catch {
      return null;
    }
  }

  function requireUser(req, role) {
    const user = userFrom(req);
    if (!user) throw new HttpError(401, 'Please log in');
    if (role && user.role !== role) throw new HttpError(403, `Requires the ${role} role`);
    return user;
  }

  function insert(email, name, password, role) {
    const row = db
      .prepare('INSERT INTO users(email,name,password,role,created_at) VALUES (?,?,?,?,?) RETURNING *')
      .get(email, name, password, role, Date.now());
    return row;
  }

  async function signup(body) {
    const email = String(body.email ?? '').trim().toLowerCase();
    const name = String(body.name ?? '').trim();
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new HttpError(400, 'Enter a valid email');
    if (password.length < 8 || password.length > 128) throw new HttpError(400, 'Password must be 8 to 128 characters');
    if (!name || name.length > 40) throw new HttpError(400, 'Name must be 1 to 40 characters');
    const hash = await hashPassword(password);
    try {
      return issue(insert(email, name, hash, 'fan')); // any "role" in the body is ignored
    } catch (err) {
      if (/UNIQUE/.test(err.message)) throw new HttpError(409, 'That email is already registered');
      throw err;
    }
  }

  async function login(body) {
    const email = String(body.email ?? '').trim().toLowerCase();
    const password = typeof body.password === 'string' ? body.password.slice(0, 128) : '';
    const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    const ok = await verifyPassword(password, user ? user.password : await dummy);
    if (!user || !ok) throw new HttpError(401, 'Wrong email or password');
    return issue(user);
  }

  async function seedAdmin(email, password) {
    if (!email || !password) return;
    const hash = await hashPassword(password);
    db.prepare(
      `INSERT INTO users(email,name,password,role,created_at) VALUES (?,?,?,'admin',?)
       ON CONFLICT(email) DO UPDATE SET role='admin', password=excluded.password`,
    ).run(email.trim().toLowerCase(), 'Admin', hash, Date.now());
  }

  return { signup, login, userFrom, requireUser, seedAdmin };
}
