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
`;

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  db.exec(SCHEMA);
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
