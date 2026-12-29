import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { getStore } from '@netlify/blobs';
import { BlobsServer } from '@netlify/blobs/server';
import { createCloudStore } from '../src/cloud-store.js';
import { handleRequest, settingsProblem, upkeep } from '../src/netlify.js';
import { createWorker } from '../src/worker.js';
import { connectedAccount, KEY, quiet } from './helpers.js';

// Netlify's own local copy of its storage.
let directory;
let server;
let context;
before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'blobs-'));
  server = new BlobsServer({ directory, token: 't', logger() {} });
  const { port } = await server.start();
  const url = `http://localhost:${port}`;
  context = { edgeURL: url, uncachedEdgeURL: url, siteID: 'site', token: 't' };
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify(context)).toString('base64');
});
after(async () => { await server.stop(); await fs.rm(directory, { recursive: true, force: true }); });

const storage = (name) => getStore({ name, ...context, consistency: 'strong' });
const copy = (name, now) => createCloudStore({ blobs: storage(name), encryptionKey: KEY, now, wait: 20 });

// Netlify's local copy cannot be used for races: it checks and writes in two steps, and it can mistake one
// version for another when two saves have the same size and time. This keeps the real rule: one save wins.
function exactStorage() {
  let current = null;
  let version = 0;
  const pause = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 6));
  return {
    refused: 0,
    async getWithMetadata(key, { etag }) {
      await pause();
      return current && { etag: current.etag, data: current.etag === etag ? null : await current.blob.arrayBuffer() };
    },
    async set(key, blob, { onlyIfMatch, onlyIfNew }) {
      await pause();
      if (onlyIfNew ? current : current?.etag !== onlyIfMatch) { this.refused++; return { modified: false }; }
      const etag = `v${++version}`;
      current = { blob, etag };
      await pause();
      return { modified: true, etag };
    },
  };
}

test('copies running at the same time never lose each other\'s changes', async () => {
  const blobs = exactStorage();
  const copies = Array.from({ length: 5 }, () => createCloudStore({ blobs, encryptionKey: KEY, wait: 10 }));
  await Promise.all(Array.from({ length: 40 }, (_, i) => copies[i % 4].createAccount(`Shop ${i}`)));
  const names = (await copies[4].listAccounts()).map((a) => a.name).sort();
  assert.deepEqual(names, Array.from({ length: 40 }, (_, i) => `Shop ${i}`).sort());
  assert.ok(blobs.refused > 0, 'the copies really did compete');
});

test('documents are kept, replaced and removed for good', async () => {
  const store = copy('docs');
  const a = await store.createAccount('A');
  const b = await store.createAccount('B');
  const saved = await store.saveDocument(a.id, 'prices', 'fan 100');
  await store.saveDocument(b.id, 'prices', 'fan 900');
  assert.deepEqual(await store.saveDocument(a.id, 'prices', 'fan 2000'), { id: saved.id, name: 'prices', replaced: true });
  const other = copy('docs');
  assert.deepEqual((await other.documentTexts(a.id)).map((d) => d.text), ['fan 2000']);
  assert.deepEqual((await other.listDocuments(a.id)).map((d) => d.size), [8]);
  assert.equal((await other.getDocument(a.id, saved.id)).text, 'fan 2000');
  assert.equal(await other.getDocument(b.id, saved.id), undefined);
  const texts = async () => (await storage('docs').list({ prefix: 'documents/' })).blobs.length;
  assert.equal(await texts(), 2);
  await other.deleteAccount(a.id);
  assert.equal(await texts(), 1);
  assert.deepEqual((await store.documentTexts(b.id)).map((d) => d.text), ['fan 900']);
});

test('a failed step changes nothing', async () => {
  const store = copy('fail');
  await store.createAccount('Kept');
  await assert.rejects(store.run((s) => { s.createAccount('Lost'); throw new Error('stop'); }), /stop/);
  assert.deepEqual((await store.listAccounts()).map((a) => a.name), ['Kept']);
});

test('copies woken by the same message send one reply', async () => {
  const sent = [];
  const agent = { reply: async () => ({ text: 'Hello', outcome: 'answered', reason: '', sources: [], buttons: [] }) };
  const meta = { showTyping: async () => {}, customerName: async () => 'Asha', sendText: async (c, customer, text) => { sent.push(text); return `o${sent.length}`; } };
  const blobs = exactStorage();
  const another = () => createCloudStore({ blobs, encryptionKey: KEY, wait: 10 });
  const stores = [another(), another(), another()];
  const { id } = await stores[0].run((s) => {
    const chat = s.openConversation(connectedAccount(s).id, 'facebook', 'C1');
    s.addCustomerMessage(chat, { mid: 'm1', text: 'hi', at: Date.now(), dueAt: Date.now() + 50 });
    return chat;
  });
  await Promise.all(stores.map((store) => createWorker({ store, agent, meta, log: quiet }).drain()));
  assert.deepEqual(sent, ['Hello']);
  const chat = await another().conversationById(id);
  assert.deepEqual([chat.due_at, chat.introduced, chat.customer_name], [null, 1, 'Asha']);
});

test('a reply cut off halfway is written later', async () => {
  const clock = { now: Date.now() };
  const store = copy('cut', () => clock.now);
  await store.run((s) => {
    const chat = s.openConversation(connectedAccount(s).id, 'facebook', 'C1');
    s.addCustomerMessage(chat, { mid: 'm1', text: 'hi', at: clock.now, dueAt: clock.now });
  });
  assert.equal((await store.takeDue(10)).length, 1);
  assert.equal((await store.takeDue(10)).length, 0);
  clock.now += 91_000;
  assert.equal((await store.takeDue(10)).length, 1);
});

test('the portal works end to end the way Netlify runs it', async () => {
  const jobs = [];
  const call = (method, url, body, headers = {}) => handleRequest(
    new Request(`https://portal.example${url}`, { method, body: body && JSON.stringify(body),
      headers: { 'x-requested-with': 'portal', 'x-password': 'a-long-test-password', 'x-forwarded-for': '1.1.1.1', ...(body && { 'content-type': 'application/json' }), ...headers } }),
    { ip: '9.9.9.9', waitUntil: (job) => jobs.push(job) });
  delete process.env.PORTAL_PASSWORD;
  assert.equal((await call('GET', '/health')).status, 503);
  Object.assign(process.env, { PORTAL_PASSWORD: 'a-long-test-password', ENCRYPTION_KEY: KEY, URL: 'https://portal.example' });
  assert.equal(settingsProblem(process.env), null);
  assert.equal((await call('GET', '/api/overview')).status, 401);
  assert.equal((await call('POST', '/api/login', { password: 'wrong' })).status, 401);
  const login = await call('POST', '/api/login', { password: 'a-long-test-password' });
  assert.match(login.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Strict/);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const shop = await (await call('POST', '/api/accounts', { name: 'Shop' }, { cookie })).json();
  assert.equal(shop.name, 'Shop');
  const { webhook: details, owner } = await (await call('GET', '/api/overview', null, { cookie })).json();
  assert.equal(owner, true);
  assert.equal(details.callbackUrl, 'https://portal.example/webhooks/meta');
  const check = await call('GET', `/webhooks/meta?hub.mode=subscribe&hub.verify_token=${details.verifyToken}&hub.challenge=77`);
  assert.equal(await check.text(), '77');
  const secret = 'cd34'.repeat(8);
  assert.equal((await call('PUT', '/api/meta-secrets', { metaAppSecret: secret }, { cookie })).status, 200);
  const message = { object: 'page', entry: [] };
  const signature = `sha256=${crypto.createHmac('sha256', secret).update(JSON.stringify(message)).digest('hex')}`;
  assert.equal((await call('POST', '/webhooks/meta', message, { 'x-hub-signature-256': signature })).status, 200);
  assert.equal(jobs.length, 1);
  await jobs[0];
  await upkeep();
  assert.equal((await storage('reply-desk').list({ prefix: 'backups/' })).blobs.length, 1);
  for (let i = 0; i < 10; i++) await call('POST', '/api/login', { password: 'wrong' });
  assert.equal((await call('POST', '/api/login', { password: 'a-long-test-password' })).status, 429);
});

// Netlify gives each request a key to its storage that stops working after a while, but keeps the same copy running.
test('a running copy keeps working when Netlify changes its storage key', async () => {
  const health = () => handleRequest(new Request('https://desk.example/call/999'), {});
  assert.equal((await health()).status, 404);
  const before = process.env.NETLIFY_BLOBS_CONTEXT;
  const renewed = new BlobsServer({ directory, token: 'new-key', logger() {} });
  const { port } = await renewed.start();
  const url = `http://localhost:${port}`;
  try {
    await new Promise((resolve) => setTimeout(resolve, 400));
    process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: 'site', token: 'expired' })).toString('base64');
    assert.equal((await health()).status, 500, 'a storage problem must not look like a logged-out visitor');
    process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ edgeURL: url, uncachedEdgeURL: url, siteID: 'site', token: 'new-key' })).toString('base64');
    assert.equal((await health()).status, 404);
  } finally {
    process.env.NETLIFY_BLOBS_CONTEXT = before;
    await renewed.stop();
  }
});

test('every address the portal answers reaches it on Netlify', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const served = read('../netlify/functions/portal.js').match(/path: \[(.*)\]/)[1];
  for (const [, first] of read('../src/server.js').matchAll(/app\.(?:get|post|use)\('\/([\w-]+)/g)) assert.match(served, new RegExp(`'/${first}[/']`), first);
});
