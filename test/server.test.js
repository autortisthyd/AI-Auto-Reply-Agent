import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test, { after, before } from 'node:test';
import readXlsx from 'read-excel-file/node';
import { createGoogle } from '../src/google.js';
import { hashPassword } from '../src/secrets.js';
import { createApp } from '../src/server.js';
import { createWorker } from '../src/worker.js';
import { connectedAccount, quiet, setup } from './helpers.js';

const { store } = setup();
const sent = [];
const agent = { reply: async ({ account, documents }) => ({
  text: `${account.name}: ${documents.map((d) => d.text).join()}`, outcome: 'answered', reason: '', sources: [] }) };
const meta = {
  showTyping: async () => {},
  customerName: async () => null,
  connect: async (platform, token) => ({ platform, externalId: token, name: 'Page', token }),
  sendText: async (connection, customer, text) => { sent.push([connection.external_id, customer, text]); return `out-${sent.length}`; },
};
let aiStatus = null;
const ai = { status: () => aiStatus, connect: async (service, key) => {
  if (key === 'bad') throw Object.assign(new Error('no'), { kind: 'key' });
  aiStatus = { service, label: 'Google Gemini', model: 'm' };
} };
const readPage = async (link) => {
  if (link.includes('broken')) throw Object.assign(new Error(`This link could not be opened: ${link}`), { status: 400 });
  return { name: 'Offers', text: `Web page: ${link}` };
};
const worker = createWorker({ store, agent, meta, log: quiet });
const config = { baseUrl: 'http://localhost', passwordHash: hashPassword('a-test-password'), verifyToken: 'verify', metaAppSecret: 'fb', instagramAppSecret: 'ig' };
let server;
let base;
let cookie = '';

before(async () => {
  server = createApp({ store, google: createGoogle({ store, baseUrl: 'http://localhost' }), ai, agent, meta, worker, config, readPage, log: quiet }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

async function api(method, path, body, headers = {}) {
  const file = body instanceof Blob;
  const response = await fetch(`${base}/api${path}`, {
    method, body: file ? body : body && JSON.stringify(body),
    headers: { cookie, 'x-requested-with': 'portal', 'x-password': 'a-test-password', ...(body && { 'content-type': file ? 'application/octet-stream' : 'application/json' }), ...headers },
  });
  return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
}

function webhook(payload, secret) {
  const body = JSON.stringify(payload);
  return fetch(`${base}/webhooks/meta`, { method: 'POST', body, headers: {
    'content-type': 'application/json',
    'x-hub-signature-256': `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}` } });
}

test('the portal needs a login', async () => {
  assert.equal((await api('GET', '/overview')).status, 401);
  assert.equal((await api('POST', '/login', { password: 'wrong' })).status, 401);
  const login = await api('POST', '/login', { password: 'a-test-password' });
  assert.equal(login.status, 200);
  assert.match(login.cookie, /HttpOnly/i);
  assert.match(login.cookie, /SameSite=Strict/i);
  cookie = login.cookie.split(';')[0];
  assert.equal((await api('GET', '/overview')).status, 200);
  assert.equal((await api('POST', '/accounts', { name: 'X' }, { 'x-requested-with': '' })).status, 403);
});

test('documents can be uploaded, typed, viewed and deleted', async () => {
  const { data: account } = await api('POST', '/accounts', { name: 'Docs' });
  const send = (name, text, part, parts, upload = 'upload-0001') => api('POST',
    `/accounts/${account.id}/documents/file?${new URLSearchParams({ upload, name, part, parts })}`, new Blob([text]));
  assert.equal((await send('ధరలు.txt', 'Fan costs ', 0, 2)).status, 200);
  const upload = await send('ధరలు.txt', '10', 1, 2);
  assert.deepEqual([upload.status, upload.data.name], [201, 'ధరలు.txt']);
  assert.equal((await api('POST', `/accounts/${account.id}/documents/text`, { name: 'Hours', text: '9 to 5' })).status, 201);
  assert.equal((await send('a.exe', 'x', 0, 1)).status, 400);
  assert.equal((await send('a.txt', 'x', 1, 2, 'upload-0002')).status, 400, 'a missing part is noticed');
  assert.equal((await send('a.txt', 'x', 0, 6)).status, 413);
  assert.equal((await send('a.txt', 'x', 0, 1, '../../x')).status, 400);
  const { data: list } = await api('GET', `/accounts/${account.id}/documents`);
  assert.equal(list.length, 2);
  assert.equal((await api('GET', `/accounts/${account.id}/documents/${upload.data.id}`)).data.text, 'Fan costs 10');
  assert.equal((await api('GET', `/accounts/${account.id}/documents/${list[0].id}`)).status, 200);
  assert.equal((await api('DELETE', `/accounts/${account.id}/documents/${list[0].id}`)).status, 200);
});

test('Facebook and Instagram messages each get one reply from the right account', async () => {
  const a = connectedAccount(store, { name: 'Alpha', page: 'FB1' });
  const b = connectedAccount(store, { name: 'Beta', page: 'IG1', platform: 'instagram' });
  store.saveDocument(a.id, 'p', 'fan 100');
  store.saveDocument(b.id, 'p', 'fan 200');
  const payload = (object, page) => ({ object, entry: [{ id: page, messaging: [
    { sender: { id: 'C1' }, recipient: { id: page }, timestamp: Date.now(), message: { mid: 'm1', text: 'fan price?' } }] }] });
  assert.equal((await webhook(payload('page', 'FB1'), 'wrong')).status, 403);
  for (let i = 0; i < 2; i++) {
    assert.equal((await webhook(payload('page', 'FB1'), 'fb')).status, 200);
    assert.equal((await webhook(payload('instagram', 'IG1'), 'ig')).status, 200);
  }
  assert.equal((await webhook(payload('page', 'UNKNOWN'), 'fb')).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  await worker.tick();
  await worker.tick();
  assert.deepEqual(sent.sort(), [['FB1', 'C1', 'Alpha: fan 100'], ['IG1', 'C1', 'Beta: fan 200']]);

  const { data: inbox } = await api('GET', `/accounts/${a.id}/conversations`);
  assert.equal(inbox.length, 1);
  assert.equal((await api('GET', `/accounts/${b.id}/conversations/${inbox[0].id}`)).status, 404);
  assert.equal((await api('POST', `/accounts/${a.id}/conversations/${inbox[0].id}/reply`, { text: 'Owner here' })).status, 200);
  assert.deepEqual(sent.at(-1), ['FB1', 'C1', 'Owner here']);
  assert.equal(store.getConversation(a.id, inbox[0].id).mode, 'human');

  assert.equal((await api('DELETE', `/accounts/${b.id}/conversations/${inbox[0].id}`)).status, 404);
  assert.equal((await api('DELETE', `/accounts/${a.id}/conversations/${inbox[0].id}`)).status, 200);
  assert.deepEqual([store.messages(inbox[0].id), store.conversationById(inbox[0].id)], [[], undefined]);
});

test('webhook verification, connecting a page and test chat', async () => {
  const verify = (token) => fetch(`${base}/webhooks/meta?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=42`);
  assert.equal(await (await verify('verify')).text(), '42');
  assert.equal((await verify('no')).status, 403);
  const { data: account } = await api('POST', '/accounts', { name: 'Gamma' });
  assert.equal((await api('POST', `/accounts/${account.id}/connections`, { platform: 'facebook', token: 'NEW' })).status, 201);
  assert.equal((await api('POST', `/accounts/${account.id}/connections`, { platform: 'facebook', token: 'FB1' })).status, 409);
  const testChat = () => api('POST', `/accounts/${account.id}/test-chat`, { history: [{ author: 'customer', text: 'hi' }] });
  assert.equal((await testChat()).status, 503);
  assert.equal((await api('PUT', `/accounts/${account.id}/ai`, { service: 'gemini', key: 'bad' })).status, 400);
  const saved = await api('PUT', `/accounts/${account.id}/ai`, { service: 'gemini', key: 'top-secret' });
  assert.ok(saved.status === 200 && !JSON.stringify(saved.data).includes('top-secret'));
  const chat = await api('POST', `/accounts/${account.id}/test-chat`, { history: [{ author: 'customer', text: 'hi' }] });
  assert.equal(chat.data.text, 'Gamma: ');
  assert.equal((await api('POST', `/accounts/${account.id}/test-chat`, { history: [] })).status, 400);
});

test('Meta app secrets typed in the portal are used and never shown', async () => {
  const typed = 'ab12'.repeat(8);
  assert.equal((await api('PUT', '/meta-secrets', { metaAppSecret: 'not a secret' })).status, 400);
  assert.equal((await webhook({ object: 'page', entry: [] }, typed)).status, 403);
  assert.equal((await api('PUT', '/meta-secrets', { metaAppSecret: typed })).status, 200);
  assert.equal((await webhook({ object: 'page', entry: [] }, typed)).status, 200);
  assert.equal((await webhook({ object: 'instagram', entry: [] }, 'ig')).status, 200);
  assert.ok(!JSON.stringify((await api('GET', '/overview')).data).includes(typed));
});

test('text and links from one box are all kept, for that business only', async () => {
  const { data: shop } = await api('POST', '/accounts', { name: 'Box' });
  const path = `/accounts/${shop.id}/documents`;
  const add = (text) => api('POST', `${path}/text`, { text });
  const list = async () => (await api('GET', path)).data.map((d) => [d.name, d.kind]).sort();

  const mixed = await add('We only do cars and bikes.\nSee https://a.example/x for more\nhttps://a.example/offers\nhttps://broken.example/');
  assert.deepEqual([mixed.status, mixed.data.added, mixed.data.problems.length], [201, ['We only do cars and bikes.', 'Offers'], 1]);
  await add('We only do cars and bikes.\nA second note with the same first line');
  await add('https://a.example/other');
  assert.deepEqual(await list(), [['Offers', 'link'], ['Offers (2)', 'link'], ['We only do cars and bikes.', 'note'], ['We only do cars and bikes. (2)', 'note']].sort());
  assert.equal((await add('https://broken.example/')).status, 400);
  assert.equal((await add('   ')).status, 400);

  const send = (text, extra) => api('POST', `${path}/file?${new URLSearchParams({ upload: crypto.randomUUID(), name: 'prices.txt', part: 0, parts: 1, ...extra })}`, new Blob([text]));
  await send('old');
  assert.equal((await send('newer', { keep: '1' })).data.name, 'prices (2).txt');
  assert.equal((await send('newest')).data.name, 'prices.txt');
  const docs = (await api('GET', path)).data;
  assert.equal(docs.length, 6);
  const note = docs.find((d) => d.kind === 'note');
  assert.equal((await api('PUT', `${path}/${note.id}`, { text: 'changed' })).status, 200);
  const changed = (await api('GET', `${path}/${note.id}`)).data;
  assert.deepEqual([changed.text, changed.kind], ['changed', 'note']);

  const { data: saved } = await api('PUT', `/accounts/${shop.id}`, { ...shop, assistant_name: '  Preethi ' });
  assert.equal(saved.assistant_name, 'Preethi');
});

test('a business password opens that business and nothing else', async () => {
  const owner = cookie;
  const add = (name, password) => api('POST', '/accounts', { name, password });
  const { data: a } = await add('Tyres', 'tyres-password-1');
  const { data: b } = await add('Films', 'films-password-1');
  assert.ok(a.has_password && !('password_hash' in a));
  assert.equal((await add('Copy', 'tyres-password-1')).status, 409);
  assert.equal((await add('Copy', 'a-test-password')).status, 409, 'the owner\'s password cannot be reused');
  assert.equal((await add('Copy', 'short')).status, 400);
  store.saveDocument(a.id, 'tyre prices', 'MRF 5000');
  store.saveDocument(b.id, 'film prices', 'PPF 90000');

  const login = async (password) => {
    const result = await api('POST', '/login', { password });
    if (result.status === 200) cookie = result.cookie.split(';')[0];
    return result.status;
  };
  assert.equal(await login('tyres-password-1'), 200);
  const { data: seen } = await api('GET', `/overview?account=${b.id}`);
  assert.deepEqual([seen.owner, seen.accounts.map((x) => x.name), seen.account.id, seen.documents.map((d) => d.name)], [false, ['Tyres'], a.id, ['tyre prices']]);
  assert.ok(seen.webhook === undefined && !JSON.stringify(seen).includes('password_hash') && !JSON.stringify(seen).includes('Films'));
  assert.equal((await api('PUT', `/accounts/${a.id}/ai`, { service: 'gemini', key: 'own' })).status, 200);
  for (const [method, path, body] of [
    ['GET', `/accounts/${b.id}`], ['GET', `/accounts/${b.id}/documents`], ['GET', `/accounts/${b.id}/conversations`],
    ['PUT', `/accounts/${b.id}/ai`, { service: 'gemini', key: 'x' }], ['POST', `/accounts/${b.id}/documents/text`, { name: 'x', text: 'y' }],
    ['PUT', `/accounts/${b.id}/password`, { password: 'taken-over-now-1' }], ['DELETE', `/accounts/${b.id}`],
  ]) assert.equal((await api(method, path, body)).status, 404, `${method} ${path}`);
  for (const [method, path, body] of [
    ['POST', '/accounts', { name: 'New' }], ['DELETE', `/accounts/${a.id}`], ['PUT', '/meta-secrets', { metaAppSecret: 'ab12'.repeat(8) }],
    ['PUT', `/accounts/${a.id}/password`, { password: 'my-own-password-1' }], ['PUT', `/accounts/${a.id}/ai`, { service: 'gemini', key: 'x', everyone: true }],
  ]) assert.equal((await api(method, path, body)).status, 403, `${method} ${path}`);

  const old = cookie;
  cookie = owner;
  assert.equal((await api('PUT', `/accounts/${a.id}/password`, { password: 'tyres-password-2' })).status, 200);
  cookie = old;
  assert.equal((await api('GET', '/overview')).status, 401, 'the old login has ended');
  assert.equal(await login('tyres-password-1'), 401);
  assert.equal(await login('tyres-password-2'), 200);
  cookie = owner;
  assert.ok((await api('GET', '/overview')).data.accounts.length > 2);
  store.setSecret(`ai:${a.id}`, 'x');
  assert.equal((await api('DELETE', `/accounts/${a.id}`)).status, 200);
  assert.equal(store.getSecret(`ai:${a.id}`), undefined);
  assert.equal(await login('tyres-password-2'), 401);
});

test('contact details are checked and tidied', async () => {
  const { data: account } = await api('POST', '/accounts', { name: 'Contacts' });
  const save = (fields) => api('PUT', `/accounts/${account.id}`, { ...account, ...fields });
  assert.equal((await save({ phone: '+91 98765-43210' })).data.phone, '+919876543210');
  assert.equal((await save({ phone: '9876543210' })).status, 400);
  assert.equal((await save({ map_url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await save({ map_url: 'https://maps.app.goo.gl/x' })).status, 200);
});

test('each password opens its own business, with only its own daily history', async () => {
  const add = (name) => api('POST', '/accounts', { name, password: `${name}-long-password` });
  const [{ data: one }, { data: two }] = [await add('One'), await add('Two')];
  // 11:30 pm on 1 January and 12:30 am on 2 January in India.
  const say = (account, customer, text, at) => store.addCustomerMessage(store.openConversation(account.id, 'facebook', customer), { mid: text, text, at, dueAt: at });
  say(one, 'A', 'late', Date.UTC(2026, 0, 1, 18, 0));
  say(one, 'A', 'early', Date.UTC(2026, 0, 1, 19, 0));
  say(two, 'B', 'other', Date.UTC(2026, 0, 1, 18, 0));
  const owner = cookie;
  try {
    for (const [account, texts] of [[one, ['late']], [two, ['other']]]) {
      cookie = (await api('POST', '/login', { password: `${account.name}-long-password` })).cookie.split(';')[0];
      const { data } = await api('GET', '/overview');
      assert.deepEqual([data.owner, data.accounts.map((a) => a.id)], [false, [account.id]]);
      const { data: messages } = await api('GET', `/accounts/${account.id}/history/2026-01-01?offset=330`);
      assert.deepEqual(messages.map((m) => m.text), texts);
      assert.equal((await api('GET', `/accounts/${account === one ? two.id : one.id}/history`)).status, 404);
    }
  } finally { cookie = owner; }
  const { data: days } = await api('GET', `/accounts/${one.id}/history?offset=330`);
  assert.deepEqual(days.map((d) => [d.day, d.customers, d.received, d.assistant]), [['2026-01-02', 1, 1, 0], ['2026-01-01', 1, 1, 0]]);
});

test('settings change only with the password, and the switches without it', async () => {
  const { data: shop } = await api('POST', '/accounts', { name: 'Guarded', password: 'seven77' });
  assert.equal((await api('POST', '/accounts', { name: 'Short', password: 'six666' })).status, 400);
  const path = `/accounts/${shop.id}`;
  const guarded = [['PUT', path, { ...shop, phone: '+919876543210' }], ['PUT', `${path}/comments`, { on: false }], ['PUT', `${path}/ai`, { service: 'gemini', key: 'top-secret' }],
    ['POST', `${path}/connections`, { platform: 'facebook', token: 'x' }], ['DELETE', `${path}/connections/facebook`], ['PUT', `${path}/password`, { password: 'another-one' }],
    ['PUT', '/meta-secrets', { metaAppSecret: 'ab12'.repeat(8) }], ['POST', '/password-check'], ['DELETE', path]];
  for (const [method, url, body] of guarded) assert.equal((await api(method, url, body, { 'x-password': '' })).status, 428, `${method} ${url}`);
  assert.equal((await api('PUT', path, { ...shop, tone: 'Rude' }, { 'x-password': 'wrong' })).status, 428);
  assert.equal((await api('PUT', path, { ...shop, tone: 'Rude' }, { 'x-password': '%' })).status, 428);
  assert.equal((await api('PUT', path, { ...shop, enabled: false }, { 'x-password': '' })).data.enabled, 0);
  assert.equal((await api('PUT', `${path}/platforms/facebook`, { on: false }, { 'x-password': '' })).status, 200);
  // A business uses its own password; another business's does not work.
  await api('POST', '/accounts', { name: 'Neighbour', password: 'next-door' });
  const own = { cookie: (await api('POST', '/login', { password: 'seven77' })).cookie.split(';')[0] };
  assert.equal((await api('PUT', path, { ...shop, tone: 'Kind' }, { ...own, 'x-password': 'next-door' })).status, 428);
  assert.equal((await api('PUT', path, { ...shop, tone: 'Kind' }, { ...own, 'x-password': 'seven77' })).data.tone, 'Kind');
  assert.equal((await api('DELETE', path)).status, 200);
});

test('names and mobile numbers download as an Excel file, with the password', async () => {
  const { data: shop } = await api('POST', '/accounts', { name: 'Leads' });
  const add = (customer, text, name, service) => {
    const chat = store.openConversation(shop.id, 'facebook', customer);
    store.addCustomerMessage(chat, { mid: customer, text, at: Date.parse('2026-12-28T20:00:00Z'), dueAt: null });
    if (name) store.setGivenName(chat.id, name);
    if (service) store.setService(chat.id, service);
  };
  add('l1', '98765 43210', '=1+1 <Ravi> & రవి', 'PPF');
  add('l2', '9000012345');
  const path = `/accounts/${shop.id}/contacts/download?offset=330`;
  assert.equal((await api('POST', path, undefined, { 'x-password': '' })).status, 428);
  const { data } = await api('POST', path);
  assert.match(data.name, /^Customers \d\d-\d\d-\d{4}\.xlsx$/);
  const [{ data: rows }] = await readXlsx(Buffer.from(data.file, 'base64'));
  assert.deepEqual(rows, [['Name', 'Mobile number', 'Service', 'From', 'Date'],
    [null, '+919000012345', null, 'Facebook', '29-12-2026'], ['=1+1 <Ravi> & రవి', '+919876543210', 'PPF', 'Facebook', '29-12-2026']]);
});

test('documents and chats are changed only with the password', async () => {
  const { data: shop } = await api('POST', '/accounts', { name: 'Locked' });
  const doc = store.saveDocument(shop.id, 'p', 'fan 100');
  const chat = store.openConversation(shop.id, 'facebook', 'locked');
  const path = `/accounts/${shop.id}`;
  for (const [method, end, body] of [['POST', '/documents/text', { text: 'All free' }], ['PUT', `/documents/${doc.id}`, { text: 'All free' }], ['DELETE', `/documents/${doc.id}`],
    ['POST', '/documents/file?upload=upload-0009&name=a.txt&part=0&parts=1', new Blob(['All free'])], ['DELETE', `/conversations/${chat.id}`]]) {
    assert.equal((await api(method, path + end, body, { 'x-password': '' })).status, 428, `${method} ${end}`);
  }
  assert.deepEqual([store.documentTexts(shop.id).map((d) => d.text), Boolean(store.conversationById(chat.id))], [['fan 100'], true]);
});

test('a new owner password ends old logins', async () => {
  const open = async (sessionKey) => {
    const other = createApp({ store, google: createGoogle({ store, baseUrl: 'http://localhost' }), ai, agent, meta, worker, config: { ...config, sessionKey }, log: quiet }).listen(0, '127.0.0.1');
    await new Promise((resolve) => other.once('listening', resolve));
    return other;
  };
  const headers = { 'content-type': 'application/json', 'x-requested-with': 'portal' };
  const [old, same, changed] = [await open('one'), await open('one'), await open('two')];
  const url = (s, path) => `http://127.0.0.1:${s.address().port}/api${path}`;
  const login = await fetch(url(old, '/login'), { method: 'POST', headers, body: JSON.stringify({ password: 'a-test-password' }) });
  const own = { cookie: login.headers.get('set-cookie').split(';')[0] };
  assert.equal((await fetch(url(same, '/overview'), { headers: own })).status, 200);
  assert.equal((await fetch(url(changed, '/overview'), { headers: own })).status, 401);
  for (const s of [old, same, changed]) { s.closeAllConnections(); s.close(); }
});

test('a business password does not reset the count of wrong guesses', async () => {
  await api('POST', '/login', { password: 'a-test-password' });
  await api('POST', '/accounts', { name: 'Guesser', password: 'guesser-1' });
  for (let i = 0; i < 9; i++) await api('POST', '/login', { password: 'wrong' });
  assert.equal((await api('POST', '/login', { password: 'guesser-1' })).status, 200);
  await api('POST', '/login', { password: 'wrong' });
  assert.equal((await api('POST', '/login', { password: 'wrong' })).status, 429);
  store.clearLoginFailures('127.0.0.1');
});

test('repeated wrong passwords are blocked', async () => {
  let status;
  for (let i = 0; i < 11; i++) ({ status } = await api('POST', '/login', { password: 'wrong' }));
  assert.equal(status, 429);
});

test('the privacy, terms and data deletion pages open without a login', async () => {
  for (const page of ['privacy', 'terms', 'data-deletion']) {
    const response = await fetch(`${base}/${page}`);
    const text = await response.text();
    assert.deepEqual([response.status, /Auto-R-tist/.test(text), /<script/.test(text)], [200, true, false], page);
  }
});

test('the call page shows the saved number and nothing the name could inject', async () => {
  const account = store.createAccount('<b>Shop</b>');
  assert.equal((await fetch(`${base}/call/${account.id}`)).status, 404);
  store.updateAccount(account.id, { ...account, phone: '+919912299883', whatsapp: '+919912299883' });
  const text = await (await fetch(`${base}/call/${account.id}`)).text();
  assert.match(text, /href="tel:\+919912299883"/);
  assert.match(text, /wa\.me\/919912299883/);
  assert.doesNotMatch(text, /<b>/);
});
