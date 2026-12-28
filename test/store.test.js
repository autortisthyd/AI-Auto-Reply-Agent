import assert from 'node:assert/strict';
import test from 'node:test';
import { decrypt, encrypt, hashPassword, verifyPassword } from '../src/secrets.js';
import { KEY, connectedAccount, setup } from './helpers.js';

test('one account cannot read or delete another account\'s records', () => {
  const { store } = setup();
  const a = connectedAccount(store, { name: 'A', page: 'P1' });
  const b = connectedAccount(store, { name: 'B', page: 'P2' });
  const { id } = store.saveDocument(a.id, 'prices.txt', 'Fan 100');
  const chat = store.openConversation(a.id, 'facebook', 'C1');
  assert.deepEqual(store.documentTexts(b.id), []);
  assert.equal(store.getDocument(b.id, id), undefined);
  assert.equal(store.deleteDocument(b.id, id), false);
  assert.equal(store.getConversation(b.id, chat.id), undefined);
  assert.equal(store.setMode(b.id, chat.id, 'human'), false);
});

test('a page can only be connected to one account', () => {
  const { store } = setup();
  connectedAccount(store, { page: 'P1' });
  assert.throws(() => connectedAccount(store, { page: 'P1' }), /already connected/);
});

test('tokens are encrypted in the database and passwords are hashed', () => {
  const { db, store } = setup();
  const account = connectedAccount(store);
  assert.ok(!db.prepare('SELECT token FROM connections').get().token.includes('token-P1'));
  assert.equal(store.getConnection(account.id, 'facebook').token, 'token-P1');
  assert.ok(!JSON.stringify(store.listConnections(account.id)).includes('token-P1'));
  assert.equal(decrypt(encrypt('గుడ్', KEY), KEY), 'గుడ్');
  const hash = hashPassword('correct horse');
  assert.ok(verifyPassword('correct horse', hash) && !verifyPassword('wrong', hash));
});

test('uploading a document with the same name replaces it', () => {
  const { store } = setup();
  const { id } = store.createAccount('A');
  store.saveDocument(id, 'prices.txt', 'old');
  assert.equal(store.saveDocument(id, 'prices.txt', 'new').replaced, true);
  assert.deepEqual(store.documentTexts(id).map((d) => d.text), ['new']);
});

test('deleting an account removes all of its records', () => {
  const { db, store } = setup();
  const account = connectedAccount(store);
  store.saveDocument(account.id, 'a', 'b');
  const chat = store.openConversation(account.id, 'facebook', 'C1');
  store.addCustomerMessage(chat, { mid: 'm1', text: 'hi', at: 1, dueAt: 1 });
  store.deleteAccount(account.id);
  for (const table of ['documents', 'connections', 'conversations', 'messages', 'meta_ids']) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
  }
});
