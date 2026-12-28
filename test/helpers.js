import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';

export const KEY = 'ab'.repeat(32);
export const quiet = { error() {}, warn() {}, log() {} };

export function setup(now) {
  const db = openDb(':memory:');
  const store = createStore(db, KEY, now);
  return { db, store };
}

export function connectedAccount(store, { name = 'Shop', page = 'P1', platform = 'facebook' } = {}) {
  const account = store.createAccount(name);
  store.updateAccount(account.id, { ...account, enabled: true });
  store.saveConnection(account.id, { platform, externalId: page, name, token: `token-${page}` });
  return store.getAccount(account.id);
}
