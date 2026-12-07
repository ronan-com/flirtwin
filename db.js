import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  creator TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('photo','video')),
  label TEXT NOT NULL DEFAULT '',
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 25000),
  card_style TEXT NOT NULL CHECK (card_style IN ('telegram','custom')),
  clean_path TEXT NOT NULL,
  preview_path TEXT,
  preview_status TEXT NOT NULL DEFAULT 'none'
    CHECK (preview_status IN ('none','made','needs_check','approved','rejected')),
  box_count INTEGER,
  cover REAL,
  redo_count INTEGER NOT NULL DEFAULT 0,
  preview_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS items_creator ON items (creator, id);
-- Telegram file ids, per bot, per kind ('clean' or 'preview'), so later sends skip the upload.
CREATE TABLE IF NOT EXISTS file_ids (
  item_id INTEGER NOT NULL REFERENCES items(id),
  kind TEXT NOT NULL CHECK (kind IN ('clean','preview')),
  bot_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, kind, bot_id)
);
CREATE TABLE IF NOT EXISTS offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES items(id),
  fan_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  connection_id TEXT NOT NULL,
  requested_style TEXT NOT NULL,
  style TEXT NOT NULL,
  fallback_reason TEXT,
  stars INTEGER NOT NULL,
  status TEXT NOT NULL,        -- created, sent, unknown, send_failed, paid, delivered
  message_id INTEGER,
  invoice_link TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER,
  paid_at INTEGER,
  delivered_at INTEGER
);
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  charge_id TEXT NOT NULL UNIQUE,
  provider_charge_id TEXT,
  offer_id INTEGER,
  fan_id INTEGER,
  stars INTEGER,
  currency TEXT,
  payload TEXT,
  anomaly TEXT,
  created_at INTEGER NOT NULL
);
-- One bot can serve several Business accounts. Each account is pre-registered by the owner
-- (account_user_id is the Telegram user id of the account) and mapped to one creator.
-- connection_id is filled in when Telegram reports the account connected to the bot.
CREATE TABLE IF NOT EXISTS accounts (
  account_user_id INTEGER PRIMARY KEY,
  creator TEXT NOT NULL,
  connection_id TEXT UNIQUE,
  active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0,1)),
  agreed_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS accounts_creator ON accounts (creator);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  offer_id INTEGER NOT NULL UNIQUE REFERENCES offers(id),
  status TEXT NOT NULL CHECK (status IN ('pending','done')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  done_at INTEGER
);
-- Tips and message packs: invoices that have no media item.
CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('tip','credits')),
  creator TEXT NOT NULL,
  account_user_id INTEGER NOT NULL,
  fan_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  connection_id TEXT NOT NULL,
  stars INTEGER NOT NULL,
  pack_messages INTEGER,
  status TEXT NOT NULL DEFAULT 'created',   -- created, paid, refunded
  link TEXT,
  why TEXT,
  created_at INTEGER NOT NULL,
  paid_at INTEGER
);
-- The media of one offer, with delivery progress per item, so a restart never starts over.
CREATE TABLE IF NOT EXISTS offer_items (
  offer_id INTEGER NOT NULL REFERENCES offers(id),
  pos INTEGER NOT NULL,
  item_id INTEGER NOT NULL REFERENCES items(id),
  delivered_at INTEGER,
  PRIMARY KEY (offer_id, pos)
);
-- One row per fan per Business account.
CREATE TABLE IF NOT EXISTS fans (
  account_user_id INTEGER NOT NULL,
  fan_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  last_fan_at INTEGER,
  msg_count INTEGER NOT NULL DEFAULT 0,
  msgs_since_offer INTEGER NOT NULL DEFAULT 0,
  reply_due_at INTEGER,
  reply_attempts INTEGER NOT NULL DEFAULT 0,
  welcome_due INTEGER NOT NULL DEFAULT 0,
  paused_until INTEGER,
  followups_since_msg INTEGER NOT NULL DEFAULT 0,
  free_used INTEGER NOT NULL DEFAULT 0,
  credit_balance INTEGER NOT NULL DEFAULT 0,
  wall_at INTEGER,
  tips_due INTEGER NOT NULL DEFAULT 0,
  tips_at INTEGER,
  tip_wait_until INTEGER,
  tip_typed INTEGER,
  blocked_reason TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_user_id, fan_id)
);
-- Recent chat lines. role: fan, creator, bot, welcome, followup.
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_user_id INTEGER NOT NULL,
  fan_id INTEGER NOT NULL,
  message_id INTEGER,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_tg ON messages (account_user_id, fan_id, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_fan ON messages (account_user_id, fan_id, id);
-- Small key and value store: update offset, test mode, applied versions, send slots.
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Updates that kept failing. Kept whole so nothing (least of all a payment) is lost.
CREATE TABLE IF NOT EXISTS dead_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  update_id INTEGER NOT NULL,
  raw TEXT NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL
);
-- Changes that are not settings versions (settings have their own history).
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  who TEXT NOT NULL,
  scope TEXT NOT NULL,
  target TEXT NOT NULL,
  kind TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL
);
`;

// Columns added after the first version. Older database files get them on open.
const COLUMNS = {
  offers: {
    kind: "TEXT NOT NULL DEFAULT 'manual'", step: 'INTEGER', why: 'TEXT', config_version: 'INTEGER',
    account_user_id: 'INTEGER', caption: 'TEXT', replaced_by: 'INTEGER',
  },
  ledger: { kind: 'TEXT', invoice_id: 'INTEGER', creator: 'TEXT', account_user_id: 'INTEGER', refunded_at: 'INTEGER' },
  outbox: { gave_up_at: 'INTEGER' },
};

function migrate(db) {
  for (const [table, cols] of Object.entries(COLUMNS)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    for (const [name, def] of Object.entries(cols)) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  }
}

export function audit(db, { who, scope, target, kind, note = null, now = Date.now() }) {
  db.prepare('INSERT INTO audit (who,scope,target,kind,note,created_at) VALUES (?,?,?,?,?,?)').run(who, scope, String(target), kind, note, now);
}

export function kvGet(db, key, fallback = null) {
  const r = db.prepare('SELECT value FROM kv WHERE key=?').get(key);
  return r ? JSON.parse(r.value) : fallback;
}
export function kvSet(db, key, value) {
  db.prepare('INSERT INTO kv (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
}

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

// Run fn inside one transaction; rolls back and rethrows on error.
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
