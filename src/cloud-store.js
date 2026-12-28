import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from './db.js';
import { createStore } from './store.js';

const DATABASE = 'agent.db';
const PATIENCE = 15_000;
// A copy this recent is used without asking again. Writes are still safe: an outdated copy is refused.
const FRESH = 300;
const CACHED_TEXTS = 30;

// The same store for hosts without a disk, such as Netlify. The database is kept as one file in blob
// storage. Each piece of work runs on the latest copy, which is saved only if nobody else saved first;
// otherwise the work runs again on their version. Document texts are kept as separate files.
export function createCloudStore({ blobs, encryptionKey, now = Date.now, wait = 100 }) {
  const file = path.join(os.tmpdir(), `reply-desk-${crypto.randomUUID()}.db`);
  let open = null; // { db, store, etag, checkedAt }
  let queue = Promise.resolve();

  function close() {
    open?.db.close();
    open = null;
  }

  async function refresh() {
    if (open && Date.now() - open.checkedAt < FRESH) return;
    const found = await blobs.getWithMetadata(DATABASE, { type: 'arrayBuffer', consistency: 'strong', etag: open?.etag });
    if (open && found && found.etag === open.etag) {
      open.checkedAt = Date.now();
      return;
    }
    close();
    if (found && !found.data) throw new Error('The database could not be read from storage.');
    if (found) await fs.writeFile(file, Buffer.from(found.data));
    else await fs.rm(file, { force: true });
    const db = openDb(file, 'DELETE');
    open = { db, store: createStore(db, encryptionKey, now), etag: found?.etag, checkedAt: Date.now() };
  }

  const changes = () => open.db.prepare('SELECT total_changes() AS n').get().n;

  async function attempt(work) {
    const giveUpAt = Date.now() + PATIENCE;
    for (let tries = 1; ; tries++) {
      await refresh();
      const before = changes();
      let result;
      try {
        result = work(open.store);
      } catch (error) {
        if (changes() !== before) close();
        throw error;
      }
      if (changes() === before) return result;
      let saved;
      try {
        saved = await blobs.set(DATABASE, new Blob([await fs.readFile(file)]),
          open.etag ? { onlyIfMatch: open.etag } : { onlyIfNew: true });
      } catch (error) {
        close();
        throw error;
      }
      if (saved.modified && saved.etag) {
        Object.assign(open, { etag: saved.etag, checkedAt: Date.now() });
        return result;
      }
      close();
      if (saved.modified) return result;
      if (Date.now() > giveUpAt) throw new Error('The database is busy. Please try again.');
      await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(wait * tries, 1_000)));
    }
  }

  // work must not be async: it may run more than once, and nothing else may touch the copy meanwhile.
  function run(work) {
    const done = queue.then(() => attempt(work));
    queue = done.catch(() => {});
    return done;
  }

  // In this database a document's text is only a note saying where the real text is.
  const cache = new Map();
  const noteOf = (row) => JSON.parse(row.text);
  async function readText({ key }) {
    if (!cache.has(key)) {
      const text = await blobs.get(key, { consistency: 'strong' });
      if (text === null) return null;
      cache.set(key, text);
      if (cache.size > CACHED_TEXTS) cache.delete(cache.keys().next().value);
    }
    return cache.get(key);
  }
  // Runs work that may drop documents, then removes the texts nobody uses any more.
  async function droppingTexts(accountId, work) {
    const [result, unused] = await run((s) => {
      const keys = () => s.documentTexts(accountId).map((d) => noteOf(d).key);
      const before = keys();
      const value = work(s);
      const after = new Set(keys());
      return [value, before.filter((key) => !after.has(key))];
    });
    await Promise.all(unused.map((key) => { cache.delete(key); return blobs.delete(key); }));
    return result;
  }

  const cloud = {
    run,
    async saveDocument(accountId, name, text, options) {
      const key = `documents/${crypto.randomUUID()}`;
      await blobs.set(key, text);
      return droppingTexts(accountId, (s) => s.saveDocument(accountId, name, JSON.stringify({ key, size: text.length }), options));
    },
    deleteDocument: (accountId, id) => droppingTexts(accountId, (s) => s.deleteDocument(accountId, id)),
    deleteAccount: (id) => droppingTexts(id, (s) => s.deleteAccount(id)),
    listDocuments: (accountId) => run((s) => {
      const sizes = new Map(s.documentTexts(accountId).map((d) => [d.id, noteOf(d).size]));
      return s.listDocuments(accountId).map((d) => ({ ...d, size: sizes.get(d.id) }));
    }),
    async documentTexts(accountId) {
      const rows = await run((s) => s.documentTexts(accountId));
      const texts = await Promise.all(rows.map((row) => readText(noteOf(row))));
      return rows.map((row, i) => ({ ...row, text: texts[i] })).filter((row) => row.text !== null);
    },
    async getDocument(accountId, id) {
      const row = await run((s) => s.getDocument(accountId, id));
      const text = row && await readText(noteOf(row));
      return row && text !== null ? { ...row, text } : undefined;
    },
    savePart: (key, data) => blobs.set(`uploads/${key}`, new Blob([data])),
    async takeParts(keys) {
      const parts = await Promise.all(keys.map((key) => blobs.get(`uploads/${key}`, { type: 'arrayBuffer', consistency: 'strong' })));
      await Promise.all(keys.map((key) => blobs.delete(`uploads/${key}`)));
      return parts.map((part) => part && Buffer.from(part));
    },
    // Keeps one copy of the database for each day of the week, and removes uploads that never finished.
    async dailyCare() {
      const today = new Date(now()).toISOString().slice(0, 10);
      const key = `backups/${new Date(now()).getUTCDay()}`;
      if ((await blobs.getMetadata(key, { consistency: 'strong' }))?.metadata.date === today) return;
      const current = await blobs.get(DATABASE, { type: 'arrayBuffer', consistency: 'strong' });
      if (!current) return;
      const { blobs: parts } = await blobs.list({ prefix: 'uploads/' });
      await Promise.all(parts.map((part) => blobs.delete(part.key)));
      await blobs.set(key, new Blob([current]), { metadata: { date: today } });
    },
  };
  return new Proxy(cloud, {
    get: (target, name) => {
      if (name in target || typeof name !== 'string' || name === 'then') return target[name];
      return (...args) => run((s) => s[name](...args));
    },
  });
}
