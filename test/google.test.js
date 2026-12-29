import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgent } from '../src/agent.js';
import { createGoogle } from '../src/google.js';
import { hashPassword } from '../src/secrets.js';
import { createApp } from '../src/server.js';
import { createWorker } from '../src/worker.js';
import { quiet, setup } from './helpers.js';

const SCOPE = 'https://www.googleapis.com/auth/business.manage';

// A pretend Google with one profile. It remembers every request.
function pretendGoogle() {
  const g = { reviews: [], posted: [], calls: [], refuse: null, revoked: [] };
  g.fetch = async (url, { method = 'GET', headers = {}, body } = {}) => {
    const { hostname, pathname } = new URL(url);
    g.calls.push(`${method} ${hostname}${pathname}`);
    const say = (data, status = 200) => Response.json(data, { status });
    if (hostname === 'oauth2.googleapis.com') {
      const f = new URLSearchParams(body);
      if (pathname === '/revoke') { g.revoked.push(f.get('token')); return say({}); }
      if (f.get('client_secret') !== 'shh') return say({ error: 'invalid_client' }, 401);
      if (f.get('grant_type') === 'refresh_token') return f.get('refresh_token') === 'R1' ? say({ access_token: 'A1', expires_in: 3600 }) : say({ error: 'invalid_grant', error_description: 'Token expired' }, 400);
      return f.get('code') === 'good' ? say({ access_token: 'A0', refresh_token: 'R1', expires_in: 3600, scope: SCOPE }) : say({ error: 'invalid_grant' }, 400);
    }
    if (headers.authorization !== 'Bearer A1') return say({ error: { message: 'no login' } }, 401);
    if (g.refuse) return say({ error: { message: 'Quota exceeded' } }, g.refuse);
    if (pathname.endsWith('/locations')) return say({ locations: [{ name: 'locations/7', title: 'Auto R Tist', storefrontAddress: { addressLines: ['Osman Nagar'] } }] });
    if (method === 'PATCH') { g.posted.push([pathname, JSON.parse(body).comment]); return say({}); }
    return say({ reviews: g.reviews });
  };
  g.review = (id, starRating, comment, extra = {}) => g.reviews.unshift({ name: `locations/7/reviews/${id}`, starRating, comment, reviewer: { displayName: 'Ravi' }, createTime: new Date(Date.now() + 1000).toISOString(), ...extra });
  return g;
}

test('connecting Google, then answering only new reviews', async (t) => {
  const g = pretendGoogle();
  const { store } = setup();
  const google = createGoogle({ store, baseUrl: 'http://localhost', fetch: g.fetch });
  const agent = { reviewReply: async ({ review }) => `Reply to ${review.text}` };
  const worker = createWorker({ store, agent, meta: {}, google, log: quiet });
  const server = createApp({ store, ai: { status: () => null }, agent, meta: {}, google, worker, log: quiet,
    config: { baseUrl: 'http://localhost', passwordHash: hashPassword('owner-password'), verifyToken: 'v' } }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const get = (path) => fetch(base + path, { headers: { cookie }, redirect: 'manual' });
  const api = async (method, path, body, password = 'owner-password') => {
    const r = await fetch(`${base}/api${path}`, { method, body: body && JSON.stringify(body), headers: { cookie, 'x-requested-with': 'portal', 'x-password': password, 'content-type': 'application/json' } });
    return { status: r.status, data: await r.json(), cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  ({ cookie } = await api('POST', '/login', { password: 'owner-password' }));
  const shop = store.createAccount('Auto R Tist');
  const other = store.createAccount('Shoes');
  const path = `/accounts/${shop.id}`;

  assert.equal((await api('POST', `${path}/google/start`)).status, 409); // No Google app yet.
  assert.equal((await api('PUT', '/google-app', { clientId: 'nonsense', clientSecret: 'shh' })).status, 400);
  assert.equal((await api('PUT', '/google-app', { clientId: '1-a.apps.googleusercontent.com', clientSecret: 'shh' }, '')).status, 428);
  assert.equal((await api('PUT', '/google-app', { clientId: '1-a.apps.googleusercontent.com', clientSecret: 'shh' })).status, 200);
  assert.equal((await api('PUT', `${path}/platforms/google`, { on: true })).status, 400);

  const start = async () => new URL((await api('POST', `${path}/google/start`)).data.url).searchParams;
  const asked = await start();
  assert.deepEqual([asked.get('scope'), asked.get('access_type'), asked.get('redirect_uri')], [SCOPE, 'offline', 'http://localhost/google/callback']);
  const page = await (await get(`/google/callback?code=good&state=${asked.get('state')}&x="><script>`)).text();
  assert.match(page, /url=\/api\/google\/finish\?code=good&#38;state=/);
  assert.ok(!page.includes('<script>'));
  assert.equal((await get('/api/google/finish?code=good&state=other')).headers.get('location'), '/?google=again');
  assert.equal((await get(`/api/google/finish?code=good&state=${asked.get('state')}`)).headers.get('location'), '/?google=again', 'a state works once');
  assert.equal((await get(`/api/google/finish?code=bad&state=${(await start()).get('state')}`)).headers.get('location'), '/?google=refused');
  assert.equal((await get(`/api/google/finish?code=good&state=${(await start()).get('state')}`)).headers.get('location'), `/?google=${shop.id}`);

  g.refuse = 429;
  assert.match((await api('GET', `${path}/google/locations`)).data.error, /not approved your API request yet/);
  g.refuse = null;
  assert.deepEqual((await api('GET', `${path}/google/locations`)).data, [{ name: 'locations/7', title: 'Auto R Tist', address: 'Osman Nagar' }]);
  assert.equal((await api('PUT', `${path}/google/location`, { name: 'locations/8' })).status, 400);
  assert.equal((await api('PUT', `${path}/google/location`, { name: 'locations/7' })).status, 200);
  assert.equal((await api('PUT', `${path}/google/location`, { name: 'locations/7' })).status, 409);
  const overview = (await api('GET', `/overview?account=${shop.id}`)).data;
  assert.equal(overview.google.title, 'Auto R Tist');
  assert.ok(!/R1|shh/.test(JSON.stringify(overview)));
  assert.equal((await api('GET', `/overview?account=${other.id}`)).data.google.signedIn, false);

  // Nothing is read or answered until the switch is on.
  g.review('early', 5, 'before');
  await worker.lookUp();
  await worker.drain(100);
  assert.deepEqual(g.posted, []);
  g.reviews[0].createTime = new Date(Date.now() - 60_000).toISOString();
  assert.equal((await api('PUT', `${path}/platforms/google`, { on: true })).status, 200);
  g.review('done', 5, 'already answered', { reviewReply: { comment: 'Thanks' } });
  g.review('good', 5, 'Great PPF');
  g.review('bad', 1, 'Scratches');
  await worker.lookUp();
  await worker.lookUp();
  await worker.drain(1000);
  assert.deepEqual(g.posted.sort(), [['/v1alpha/locations/7/reviews/bad/reply', 'Reply to Scratches'], ['/v1alpha/locations/7/reviews/good/reply', 'Reply to Great PPF']]);
  const board = (await api('GET', `${path}/dashboard?offset=330`)).data;
  assert.deepEqual(board.totals.day, { replies: 2, complicated: 1 });
  assert.deepEqual(board.replies.map((r) => [r.kind, r.platform, r.stars, Boolean(r.complicated)]).sort(), [['review', 'google', 1, true], ['review', 'google', 5, false]]);
  assert.equal(board.counts.reviews, 2);
  const bad = board.replies.find((r) => r.stars === 1);
  await api('POST', `${path}/dashboard/person`, { id: bad.id, source: 'review', needs: false });
  await api('POST', `${path}/dashboard/delete`, { entries: [{ id: bad.id, source: 'review' }] });
  assert.deepEqual((await api('GET', `${path}/dashboard?offset=330`)).data.totals.day, { replies: 1, complicated: 0 });

  // Google taking a reply down is shown.
  g.reviews.find((r) => r.name.endsWith('good')).reviewReply = { comment: 'x', reviewReplyState: 'REJECTED' };
  await worker.lookUp();
  assert.match((await api('GET', `${path}/dashboard?only=complicated&offset=330`)).data.replies[0].problem, /did not accept/);

  assert.equal((await api('DELETE', `${path}/google`)).status, 200);
  assert.deepEqual(g.revoked, ['R1']);
  assert.equal((await api('GET', `/overview?account=${shop.id}`)).data.account.google_from, null);
});

test('a review waits while Google is busy, and one that fails is shown to the team', async () => {
  const g = pretendGoogle();
  let now = Date.now();
  const { store } = setup(() => now);
  const google = createGoogle({ store, baseUrl: 'http://localhost', fetch: g.fetch, now: () => now });
  let written = 0;
  const worker = createWorker({ store, agent: { reviewReply: async () => `Reply ${++written}` }, meta: {}, google, log: quiet, now: () => now });
  const shop = store.createAccount('Shop');
  store.setSecret('google', JSON.stringify({ clientId: 'c', clientSecret: 'shh' }));
  store.setSecret(`google:${shop.id}`, JSON.stringify({ refreshToken: 'R1', location: 'locations/7', title: 'Shop' }));
  store.setPlatform(shop.id, 'google', true);
  now += 5000;
  store.addReviews(shop.id, [{ name: 'locations/7/reviews/a', stars: 5, text: 'Nice', at: now }]);
  g.refuse = 429;
  await worker.tick();
  now += 6 * 60_000;
  g.refuse = null;
  await worker.tick();
  assert.deepEqual([g.posted.length, written], [1, 1], 'written once, posted once');
  g.refuse = 403;
  await worker.lookUp();
  assert.match(store.getAccount(shop.id).google_problem, /not approved/);
  store.addReviews(shop.id, [{ name: 'locations/7/reviews/b', stars: 5, text: 'Good', at: now }]);
  for (let i = 0; i < 6; i++) { await worker.tick(); now += 10 * 60_000; }
  assert.match(store.dashboard(shop.id, 0, 'week', 'complicated').replies[0].problem, /not posted/);
  // A review that arrives while the main switch is off is not answered later.
  store.updateAccount(shop.id, { ...store.getAccount(shop.id), enabled: false });
  now += 1000;
  const missed = now;
  store.updateAccount(shop.id, { ...store.getAccount(shop.id), enabled: true });
  now += 1000;
  assert.equal(store.addReviews(shop.id, [{ name: 'locations/7/reviews/c', stars: 5, text: 'Hi', at: missed - 500 }]), 0);
  now += 31 * 86_400_000;
  store.forgetOldReviews();
  assert.equal(store.dashboard(shop.id, 0, 'week', 'all').replies.length, 0);
});

test('review replies are signed, give the number when unhappy, and never contain made-up figures', async () => {
  const account = { id: 1, name: 'Auto R Tist', tone: 'Warm', whatsapp: '+919912299883', phone: '+919912299883' };
  const reply = async (review, ...drafts) => {
    const prompts = [];
    const agent = createAgent({ ask: async (id, schema, system) => { prompts.push(system[0].text); const draft = drafts[Math.min(prompts.length, drafts.length) - 1]; return typeof draft === 'string' ? { reply: draft } : draft; } });
    return { text: await agent.reviewReply({ account, review }), prompts };
  };
  assert.equal((await reply({ stars: 5, text: 'Loved the PPF' }, 'Thank you for trusting us with your PPF!\nTeam Auto-R-tist')).text, 'Thank you for trusting us with your PPF!\n\nTeam Auto R Tist');
  const sad = await reply({ stars: 2, text: 'Late delivery' }, 'We are sorry for the delay.');
  assert.equal(sad.text, 'We are sorry for the delay.\nPlease message us on WhatsApp: +91 99122 99883\n\nTeam Auto R Tist');
  assert.match(sad.prompts[0], /very polite/);
  assert.equal((await reply({ stars: 1, text: 'Bad' }, 'Sorry! WhatsApp us at +91 99122 99883.')).text.match(/99883/g).length, 1);
  const fixed = await reply({ stars: 5, text: 'Good' }, 'Your 10 year warranty is active!', 'Thank you so much!');
  assert.deepEqual([fixed.prompts.length, fixed.text], [2, 'Thank you so much!\n\nTeam Auto R Tist']);
  const hindi = await reply({ stars: 4, text: 'Kaam accha hai' }, { language: 'Hindi in English letters', reply: 'Thanks!' }, 'Bahut dhanyavaad!');
  assert.match(hindi.prompts[1], /The review is in Hindi/);
  assert.match(hindi.text, /^Bahut/);
  await assert.rejects(reply({ stars: 5, text: 'Good' }, 'Get 50% off next time'));
});
