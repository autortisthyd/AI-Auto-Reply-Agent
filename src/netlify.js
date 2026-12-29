import { getStore } from '@netlify/blobs';
import { createAgent } from './agent.js';
import { createAi } from './ai.js';
import { createCloudStore } from './cloud-store.js';
import { createGoogle } from './google.js';
import { createMeta } from './meta.js';
import { hashPassword, sha256 } from './secrets.js';
import { createApp } from './server.js';
import { createWorker } from './worker.js';
import { createSheets } from './sheets.js';

// What is wrong with the settings, in words the owner can act on. Null when all is well.
export function settingsProblem(env) {
  if (!env.PORTAL_PASSWORD || env.PORTAL_PASSWORD.length < 12) {
    return 'Setup is not finished: add PORTAL_PASSWORD in Netlify, with at least 12 characters, then deploy again.';
  }
  if (!/^[0-9a-f]{64}$/i.test(env.ENCRYPTION_KEY ?? '')) {
    return 'Setup is not finished: add ENCRYPTION_KEY in Netlify, then deploy again.';
  }
  return null;
}

// Netlify's key to the storage runs out while a copy keeps running, so every use picks up the current one.
const storage = new Proxy({}, {
  get: (_, name) => (...args) => getStore({ name: 'reply-desk', consistency: 'strong' })[name](...args),
});

let started;
// One portal per running copy of the function. Netlify may run several copies at once.
function start(env = process.env) {
  started ??= (async () => {
    const store = createCloudStore({ blobs: storage, encryptionKey: env.ENCRYPTION_KEY });
    const ai = createAi({ store, env });
    const baseUrl = (env.BASE_URL || env.URL || 'http://localhost').replace(/\/+$/, '');
    const meta = createMeta({ version: env.META_API_VERSION || 'v27.0', baseUrl });
    const agent = createAgent({ ask: ai.ask });
    const google = createGoogle({ store, baseUrl });
    const sheets = createSheets({ store });
    const worker = createWorker({ store, agent, meta, google, sheets });
    const app = createApp({ store, ai, agent, meta, google, sheets, worker, config: {
      baseUrl,
      passwordHash: hashPassword(env.PORTAL_PASSWORD),
      sessionKey: sha256(`session:${env.ENCRYPTION_KEY}:${env.PORTAL_PASSWORD}`),
      verifyToken: env.VERIFY_TOKEN || sha256(`verify:${env.ENCRYPTION_KEY}`).slice(0, 32),
      metaAppSecret: env.META_APP_SECRET,
      instagramAppSecret: env.INSTAGRAM_APP_SECRET,
    } });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    return { store, worker, address: `http://127.0.0.1:${server.address().port}` };
  })();
  started.catch(() => { started = undefined; });
  return started;
}

// Passes a Netlify request to the portal, then writes any replies that are waiting.
export async function handleRequest(request, context) {
  const problem = settingsProblem(process.env);
  if (problem) return Response.json({ error: problem }, { status: 503 });
  const { worker, address } = await start();
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  for (const name of ['host', 'connection', 'content-length', 'transfer-encoding', 'expect', 'accept-encoding']) headers.delete(name);
  headers.set('x-forwarded-for', context.ip || 'unknown');
  const response = await fetch(address + url.pathname + url.search, {
    method: request.method,
    headers,
    body: ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer(),
    redirect: 'manual',
  });
  if (request.method === 'POST' && url.pathname === '/webhooks/meta' && response.ok) context.waitUntil(worker.drain());
  const answer = new Headers(response.headers);
  for (const name of ['connection', 'keep-alive', 'transfer-encoding', 'content-length']) answer.delete(name);
  return new Response([204, 304].includes(response.status) ? null : await response.arrayBuffer(), { status: response.status, headers: answer });
}

// Runs every five minutes: finishes replies that were cut off, looks for new Instagram comments and Google reviews and makes the daily copy.
export async function upkeep() {
  if (settingsProblem(process.env)) return;
  const { store, worker } = await start();
  await store.flagInterruptedSends(Date.now() - 2 * 60_000);
  await worker.lookUp();
  await worker.drain(1_000);
  await store.dailyCare();
}
