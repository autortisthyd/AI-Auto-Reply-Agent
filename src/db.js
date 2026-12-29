import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  tone TEXT NOT NULL DEFAULT 'Friendly and professional',
  instructions TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS documents_account ON documents(account_id);
CREATE TABLE IF NOT EXISTS connections (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('facebook', 'instagram')),
  external_id TEXT NOT NULL,
  name TEXT NOT NULL,
  token TEXT NOT NULL,
  token_updated_at INTEGER NOT NULL,
  error TEXT,
  UNIQUE (platform, external_id),
  UNIQUE (account_id, platform)
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT,
  mode TEXT NOT NULL DEFAULT 'ai' CHECK (mode IN ('ai', 'human')),
  flag TEXT,
  due_at INTEGER,
  paused_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  introduced INTEGER NOT NULL DEFAULT 0,
  last_customer_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (account_id, platform, customer_id)
);
CREATE INDEX IF NOT EXISTS conversations_due ON conversations(due_at) WHERE due_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  author TEXT NOT NULL CHECK (author IN ('customer', 'ai', 'human')),
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('done', 'sending', 'failed')),
  sources TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS meta_ids (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  mid TEXT NOT NULL,
  PRIMARY KEY (conversation_id, mid)
);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  post_id TEXT,
  customer_id TEXT,
  customer_name TEXT,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'sending', 'public', 'done')),
  messaged INTEGER NOT NULL DEFAULT 0,
  private_text TEXT,
  private_buttons TEXT NOT NULL DEFAULT '[]',
  public_text TEXT,
  problem TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER,
  created_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  UNIQUE (platform, comment_id)
);
CREATE INDEX IF NOT EXISTS comments_account ON comments(account_id, id);
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  review_id TEXT NOT NULL,
  customer_name TEXT,
  stars INTEGER NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'done')),
  reply_text TEXT,
  problem TEXT,
  needs_person INTEGER,
  hidden INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER,
  created_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  UNIQUE (account_id, review_id)
);
CREATE TABLE IF NOT EXISTS secrets (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_failures (
  ip TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
`;

export function openDb(file, journal = 'WAL') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA foreign_keys = ON; PRAGMA journal_mode = ${journal}; PRAGMA busy_timeout = 5000;`);
  // Without a disk of its own, the file is only a working copy, so there is no need to wait for the disk.
  if (journal !== 'WAL') db.exec('PRAGMA synchronous = OFF');
  db.exec(SCHEMA);
  // Columns added after the first version, so existing data is kept.
  for (const [table, column, type] of [
    ['accounts', 'phone', "TEXT NOT NULL DEFAULT ''"],
    ['accounts', 'whatsapp', "TEXT NOT NULL DEFAULT ''"],
    ['accounts', 'map_url', "TEXT NOT NULL DEFAULT ''"],
    ['accounts', 'website', "TEXT NOT NULL DEFAULT ''"],
    ['messages', 'buttons', "TEXT NOT NULL DEFAULT '[]'"],
    ['accounts', 'assistant_name', "TEXT NOT NULL DEFAULT ''"],
    ['documents', 'kind', "TEXT NOT NULL DEFAULT 'file'"], // file, link, or note (typed by the owner)
    ['accounts', 'password_hash', 'TEXT'], // Opens this business only.
    ['sessions', 'account_id', 'INTEGER'], // Empty for the owner, who sees every business.
    ['messages', 'hidden', 'INTEGER NOT NULL DEFAULT 0'], // Deleted from the dashboard only.
    ['comments', 'hidden', 'INTEGER NOT NULL DEFAULT 0'],
    ['comments', 'public_draft', 'TEXT'], // Written with the private message, posted once that has gone out.
    // The team's own answer to whether a person must look at a reply. Empty until someone says so.
    ['messages', 'needs_person', 'INTEGER'],
    ['comments', 'needs_person', 'INTEGER'],
    ['messages', 'off_topic', 'INTEGER NOT NULL DEFAULT 0'], // The customer's question had nothing to do with the business.
    ['messages', 'problem', 'TEXT'], // Why a reply was complicated. Empty when all went well.
    ['accounts', 'comments_since', 'INTEGER'], // Comments from then on are answered. Empty when that is off.
    ['accounts', 'comments_problem', 'TEXT'],
    // Each platform has its own switch: empty is off, and a time is when it was switched on again.
    ['accounts', 'facebook_from', 'INTEGER DEFAULT 0'],
    ['accounts', 'instagram_from', 'INTEGER DEFAULT 0'],
    // Google reviews are answered in public, so they stay off until someone switches them on.
    ['accounts', 'google_from', 'INTEGER'],
    ['accounts', 'google_problem', 'TEXT'],
    // What the Book appointment button types in WhatsApp. The businesses that were already here work on cars.
    ['accounts', 'booking_text', "TEXT NOT NULL DEFAULT 'Hi, I need an appointment for my car.'"],
    // What the customer typed in the chat. Deleted together with it.
    ['conversations', 'mobile', 'TEXT'],
    ['conversations', 'mobile_at', 'INTEGER'],
    ['conversations', 'given_name', 'TEXT'],
    ['conversations', 'sheet_sent', 'TEXT'], // What the Google Sheet holds for this chat, to notice changes.
    ['conversations', 'service', 'TEXT'], // What the customer is looking for, in a few words.
    ['conversations', 'blocked_until', 'INTEGER'], // Nothing is answered until then, after abusive messages.
    ['conversations', 'paused_until', 'INTEGER'], // When the assistant may answer again after a person replied.
  ]) {
    const exists = db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column);
    if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  return db;
}
