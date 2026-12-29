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

test('an instant automatic message does not silence the assistant, but a person does', () => {
  const { store } = setup();
  const account = connectedAccount(store);
  const auto = 'Looking for our studio? We would love to welcome you! Find us on Google Maps.';
  const after = (wait, text, body) => {
    const chat = store.openConversation(account.id, 'facebook', `c-${wait}-${text.length}`);
    store.addCustomerMessage(chat, { mid: `m-${chat.id}`, text: 'where is your shop?', at: 100_000, dueAt: 1 });
    store.addEcho(chat, { mid: `e-${chat.id}`, text, body, at: 100_000 + wait });
    const { mode, due_at: due } = store.conversationById(chat.id);
    return [mode, due, store.messages(chat.id).length];
  };
  assert.deepEqual(after(1_200, auto), ['ai', 1, 2]);
  assert.deepEqual(after(500, 'Welcome!'), ['ai', 1, 2]);
  assert.deepEqual(after(6_000, 'Yes, open'), ['human', null, 2]);
  assert.deepEqual(after(20_000, '[template]', ''), ['ai', 1, 2]);
  assert.deepEqual(after(45_000, auto), ['human', null, 2]);
});

test('our own replies coming back under another id do not silence the assistant', () => {
  const { store } = setup();
  const account = connectedAccount(store, { platform: 'instagram' });
  const chat = store.openConversation(account.id, 'instagram', 'c');
  const ask = (mid) => store.addCustomerMessage(chat, { mid, text: 'where?', at: Date.now() - 60_000, dueAt: 1 });
  const reply = (text, buttons) => {
    const id = store.claimAiReply(chat, { text, sources: [], buttons, seenMessageId: store.lastCustomerMessageId(chat.id) });
    store.recordMid(chat.id, `sent-${id}`);
    store.finishMessage(id, chat.id, 'done');
  };
  const echo = (mid, text, body) => store.addEcho(chat, { mid, text, body, at: Date.now() });
  const mode = () => store.conversationById(chat.id).mode;
  ask('1');
  reply('Hello! I am Preethi.', []);
  assert.equal(echo('e1', 'Hello! I am Preethi.'), false);
  assert.equal(echo('e2', '[image]', ''), true);
  assert.equal(mode(), 'human');
  store.setMode(account.id, chat.id, 'ai');
  ask('2');
  reply('Our studio is in Kollur. Yes, we are open.', [{ title: 'Map', url: 'https://x.y' }]);
  assert.equal(echo('e3', '[template]', ''), false);
  assert.equal(mode(), 'ai');
  assert.equal(echo('e4', '[template]', ''), false);
  assert.equal(echo('e5', 'Yes'), true);
  assert.equal(mode(), 'human');
});

test('automatic messages that arrive late and out of order do not silence the assistant', () => {
  const { store } = setup();
  const account = connectedAccount(store);
  const chat = store.openConversation(account.id, 'facebook', 'late');
  const start = Date.now() - 60_000;
  store.addCustomerMessage(chat, { mid: 'c1', text: 'hi', at: start, dueAt: 1 });
  store.addCustomerMessage(chat, { mid: 'c2', text: 'ppf', at: start + 30_000, dueAt: 1 });
  store.addEcho(chat, { mid: 'e1', text: 'Welcome to our studio! '.repeat(4), at: start + 1_000 });
  assert.equal(store.getConversation(account.id, chat.id).mode, 'ai');
  store.addEcho(chat, { mid: 'e2', text: 'This is the owner, I will call you.', at: start + 25_000 });
  assert.equal(store.getConversation(account.id, chat.id).mode, 'human');
});
