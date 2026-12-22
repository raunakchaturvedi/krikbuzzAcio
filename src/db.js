import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('fan','admin')), created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS matches(id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS balls(
  match_id TEXT NOT NULL REFERENCES matches(id), seq INTEGER NOT NULL, game INTEGER NOT NULL,
  innings INTEGER NOT NULL, over_no INTEGER NOT NULL, data TEXT NOT NULL,
  commentary TEXT, commentary_source TEXT, PRIMARY KEY(match_id, seq));
CREATE INDEX IF NOT EXISTS balls_game ON balls(match_id, game, seq);
CREATE TABLE IF NOT EXISTS predictions(
  id INTEGER PRIMARY KEY, match_id TEXT NOT NULL, game INTEGER NOT NULL, innings INTEGER NOT NULL,
  over_no INTEGER NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), bucket TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', actual_runs INTEGER, points INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, UNIQUE(match_id, game, innings, over_no, user_id));
CREATE TABLE IF NOT EXISTS chat(
  id INTEGER PRIMARY KEY, match_id TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
  text TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS summaries(
  match_id TEXT NOT NULL, game INTEGER NOT NULL, innings INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY(match_id, game, innings));
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;');
  db.exec(SCHEMA);
  db.prepare('INSERT OR IGNORE INTO matches VALUES (?,?,?)').run('demo', 'Mumbai Monsoon vs Delhi Dynamos · T20', 'live');
  return db;
}

/** Run a synchronous unit of work atomically (also serialises writers across processes). */
export function tx(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = work();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
