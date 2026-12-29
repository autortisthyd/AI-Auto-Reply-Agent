import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { publicReply } from '../src/comments.js';
import { MetaError, createMeta, parseComments } from '../src/meta.js';
import { createGoogle } from '../src/google.js';
import { hashPassword } from '../src/secrets.js';
import { createApp } from '../src/server.js';
import { createWorker } from '../src/worker.js';
import { connectedAccount, quiet, setup } from './helpers.js';

function scene({ reply, dm, open, person, platform = 'facebook', on = true } = {}) {
  const clock = { now: 1_000_000_000_000 };
  const { store } = setup(() => clock.now);
  const account = connectedAccount(store, { platform });
  if (on) store.setComments(account.id, true);
  const connection = store.getConnection(account.id, platform);
  const log = [];
  const asked = [];
  const meta = {
    postText: async () => 'PPF on a new Thar',
    sendPrivateReply: async (c, id, text, buttons) => { log.push(['dm', id, text]); await dm?.(text, buttons); return { recipientId: person ?? `u-${id}`, mid: `mid-${id}` }; },
    replyToComment: async (c, id, text) => { log.push(['public', id, text]); await open?.(); },
    recentComments: async () => [{ commentId: 'p1', postId: 'v', customerName: 'ravi', text: 'price?', at: clock.now }],
    showTyping: async () => {}, customerName: async () => null, sendText: async (c, to, text) => { log.push(['chat', to, text]); return 'x'; },
  };
  const agent = { reply: async (input) => { asked.push(input); return { text: `About ${input.history.at(-1).text}`, outcome: 'answered', sources: [], buttons: [], ...(await reply?.(input)) }; } };
  const worker = createWorker({ store, agent, meta, log: quiet, now: () => clock.now, retryDelay: 1 });
  const comment = (commentId, text, more) => store.addComments(connection, [{ commentId, postId: 'v', customerId: `u-${commentId}`, customerName: 'Ravi', text, at: clock.now, ...more }]);
  return { clock, store, account, connection, log, asked, worker, comment, rows: () => store.listComments(account.id).reverse() };
}

test('each comment gets one private message about it and one public reply, once', async () => {
  const s = scene();
  assert.equal(s.comment('1', 'price?'), 1);
  assert.equal(s.comment('1', 'price?'), 0);
  s.comment('2', 'ceramic undha');
  await s.worker.drain();
  await s.worker.tick();
  assert.deepEqual(s.log.filter(([kind]) => kind === 'dm').map(([, id, text]) => [id, text]).sort(), [['1', 'About price?'], ['2', 'About ceramic undha']]);
  assert.equal(s.log.filter(([kind]) => kind === 'public').length, 2);
  assert.equal(s.log[0][0], 'dm');
  assert.equal(s.asked[0].comment.post, 'PPF on a new Thar');
  const chat = s.store.findConversation(s.account.id, 'facebook', 'u-1');
  assert.deepEqual(s.store.messages(chat.id).map((m) => [m.author, m.text]), [['customer', 'Commented on your post: price?'], ['ai', 'About price?']]);
  assert.equal(chat.mode, 'ai');
  s.store.addCustomerMessage(chat, { mid: 'm', text: 'thar', at: s.clock.now, dueAt: s.clock.now });
  await s.worker.tick();
  assert.equal(s.log.at(-1)[0], 'chat');
  assert.equal(s.asked.at(-1).introduce, false);
});

test('public replies use many different words, in the customer\'s letters', () => {
  const recent = [];
  for (let i = 0; i < 60; i++) recent.unshift(publicReply('price?', true, recent.slice(0, 20)));
  assert.ok(new Set(recent).size >= 15);
  for (let i = 0; i < 50; i++) assert.notEqual(recent[i], recent[i + 1]);
  assert.match(publicReply('ధర ఎంత', true), /\p{Script=Telugu}/u);
  assert.match(publicReply('कितना है', true), /\p{Script=Devanagari}/u);
  assert.match(publicReply('ಬೆಲೆ ಎಷ್ಟು', false), /\p{Script=Kannada}/u);
});

test('it never says a message was sent when Meta refused it', async () => {
  const s = scene({ dm: () => { throw new MetaError('Meta refused the request: no permission', { code: 10 }); } });
  s.comment('1', 'price?');
  await s.worker.drain();
  const [row] = s.rows();
  assert.equal(row.status, 'done');
  assert.match(row.problem, /no permission/);
  assert.match(row.public_text, /message|DM us|send us a DM/i);
  assert.doesNotMatch(row.public_text, /sent|inbox|check/i);
  assert.equal(s.log.filter(([kind]) => kind === 'public').length, 1);
  const { totals, replies } = s.store.dashboard(s.account.id, 330, 'day', 'all');
  assert.deepEqual([totals.day.replies, totals.day.complicated, replies[0].question], [1, 1, 'price?']);
});

test('our own, old and switched-off comments are left alone', async () => {
  const s = scene();
  s.comment('own', 'Thanks', { customerId: 'P1' });
  s.comment('own-name', 'Thanks', { customerId: undefined, customerName: 'Shop' });
  s.comment('old', 'price?', { at: s.clock.now - 1 });
  assert.equal(s.rows().length, 0);
  s.comment('1', 'price?');
  s.store.updateAccount(s.account.id, { ...s.store.getAccount(s.account.id), enabled: false });
  s.clock.now += 1000;
  assert.equal(s.comment('2', 'price?'), 0);
  await s.worker.tick();
  s.store.updateAccount(s.account.id, { ...s.store.getAccount(s.account.id), enabled: true });
  assert.equal(s.comment('2', 'price?', { at: s.clock.now - 500 }), 0);
  await s.worker.tick();
  assert.deepEqual(s.log, []);
  assert.equal(scene({ on: false }).comment('1', 'hi'), 0);
});

test('a busy AI is waited for, and a broken one still gets the customer a message', async () => {
  let kind = 'limit';
  const s = scene({ reply: () => { throw Object.assign(new Error('no'), { kind }); } });
  s.comment('1', 'price?');
  for (let i = 0; i < 6; i++) { await s.worker.tick(); s.clock.now += 31_000; }
  assert.deepEqual(s.log, []);
  kind = undefined;
  await s.worker.tick();
  assert.match(s.log[0][2], /Thank you for your comment/);
  assert.equal(s.log[1][0], 'public');
});

test('a private message coming back early does not look like the team', async () => {
  let s;
  s = scene({ dm: (text) => {
    const chat = s.store.openConversation(s.account.id, 'facebook', 'u-1');
    assert.equal(s.store.addEcho(chat, { mid: 'other', text, at: s.clock.now }), false);
  } });
  s.comment('1', 'price?');
  await s.worker.drain();
  assert.equal(s.store.findConversation(s.account.id, 'facebook', 'u-1').mode, 'ai');
});

test('a public reply is tried again only when Meta clearly did not take it', async () => {
  let failures = [new MetaError('wait', { retry: true })];
  const s = scene({ open: () => { const e = failures.shift(); if (e) throw e; } });
  s.comment('1', 'price?');
  await s.worker.tick();
  s.clock.now += 31_000;
  await s.worker.tick();
  assert.deepEqual(s.log.map(([kind]) => kind), ['dm', 'public', 'public']);
  failures = [new MetaError('lost', { uncertain: true })];
  s.comment('2', 'price?');
  await s.worker.tick();
  s.clock.now += 200_000;
  await s.worker.tick();
  assert.equal(s.log.length, 5);
});

test('Instagram comments are looked up, and deleting a chat empties them without a second answer', async () => {
  const s = scene({ platform: 'instagram' });
  await s.worker.lookUp();
  await s.worker.lookUp();
  await s.worker.drain();
  assert.equal(s.log.length, 2);
  s.store.deleteConversation(s.account.id, s.store.findConversation(s.account.id, 'instagram', 'u-p1').id);
  assert.deepEqual([s.rows()[0].text, s.rows()[0].private_text], ['', null]);
  await s.worker.lookUp();
  await s.worker.tick();
  assert.equal(s.log.length, 2);
});

test('reads new comments from Meta and skips threads and other changes', () => {
  const feed = (value) => ({ object: 'page', entry: [{ id: 'P', changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', post_id: 'P_1', parent_id: 'P_1', comment_id: 'c', created_time: 5, message: 'hi', from: { id: 'U', name: 'A' }, ...value } }] }] });
  assert.deepEqual(parseComments(feed()), [{ platform: 'facebook', pageId: 'P', customerId: 'U', commentId: 'c', postId: 'P_1', customerName: 'A', text: 'hi', at: 5000 }]);
  for (const other of [{ verb: 'edited' }, { item: 'like' }, { parent_id: 'c0' }]) assert.deepEqual(parseComments(feed(other)), []);
  const insta = (value) => ({ object: 'instagram', entry: [{ id: 'I', time: 7, changes: [{ field: 'comments', value: { id: 'c', text: 'yo', media: { id: 'm' }, from: { id: 'U', username: 'a' }, ...value } }] }] });
  assert.deepEqual(parseComments(insta()).map((c) => [c.platform, c.postId, c.customerName, c.at]), [['instagram', 'm', 'a', 7000]]);
  assert.deepEqual(parseComments(insta({ parent_id: 'x' })), []);
  assert.deepEqual(parseComments({ object: 'page', entry: [{ id: 'P', messaging: [] }] }), []);
  assert.deepEqual(parseComments(null), []);
});

test('asks Meta in the way each platform expects', async () => {
  const calls = [];
  const meta = createMeta({ fetch: async (url, { method, body }) => {
    calls.push([method, url.pathname.replace('/v27.0', ''), body && JSON.parse(body), url.searchParams.get('subscribed_fields')]);
    return new Response(JSON.stringify({ recipient_id: 9, message_id: 'm', data: [{ id: 'v', comments: { data: [{ id: 'c', text: 'hi', timestamp: '2026-12-29T10:00:00+0000', username: 'a' }] } }] }));
  } });
  const fb = { platform: 'facebook', external_id: 'P', token: 't' };
  const ig = { platform: 'instagram', external_id: 'I', token: 't' };
  assert.deepEqual(await meta.sendPrivateReply(ig, 'c', 'hello'), { recipientId: '9', mid: 'm' });
  await meta.replyToComment(ig, 'c', 'DM sent');
  await meta.replyToComment(fb, 'c', 'DM sent');
  await meta.watchComments(fb);
  assert.deepEqual(await meta.recentComments(ig), [{ commentId: 'c', postId: 'v', customerId: undefined, customerName: 'a', text: 'hi', at: Date.parse('2026-12-29T10:00:00Z') }]);
  assert.deepEqual(calls.slice(0, 4), [
    ['POST', '/I/messages', { recipient: { comment_id: 'c' }, message: { text: 'hello' } }, null],
    ['POST', '/c/replies', { message: 'DM sent' }, null],
    ['POST', '/c/comments', { message: 'DM sent' }, null],
    ['POST', '/P/subscribed_apps', undefined, 'messages,message_echoes,feed'],
  ]);
});

test('two businesses each answer only their own comments, from their own documents and page', async (t) => {
  const { store } = setup();
  const [cars, shoes] = [['Cars', 'PC'], ['Shoes', 'PS']].map(([name, page]) => {
    const account = connectedAccount(store, { name, page });
    store.saveDocument(account.id, 'facts', `${name} facts`);
    store.setAccountPassword(account.id, hashPassword(`password-${name}`));
    return account;
  });
  const sent = [];
  const watched = [];
  const meta = {
    postText: async () => '',
    watchComments: async (c) => { watched.push(c.external_id); if (c.external_id === 'PS') throw new MetaError('Meta refused the request: permission'); },
    sendPrivateReply: async (c, id, text) => { sent.push([c.external_id, c.token, id, text]); return { recipientId: `u-${id}` }; },
    replyToComment: async (c, id) => { sent.push([c.external_id, c.token, id, 'public']); },
  };
  const agent = { reply: async ({ account, documents }) => ({ text: `${account.name}: ${documents.map((d) => d.text)}`, outcome: 'answered', sources: [], buttons: [] }) };
  const worker = createWorker({ store, agent, meta, log: quiet });
  const server = createApp({ store, google: createGoogle({ store, baseUrl: 'http://localhost' }), ai: { status: () => null }, agent, meta, worker, log: quiet,
    config: { baseUrl: 'http://localhost', passwordHash: hashPassword('owner-password'), verifyToken: 'v', metaAppSecret: 'fb' } }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, cookie) => {
    const response = await fetch(`${base}/api${path}`, { method, body: body && JSON.stringify(body), headers: { 'x-requested-with': 'portal', 'x-password': 'owner-password', 'content-type': 'application/json', ...(cookie && { cookie }) } });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const inCars = (await call('POST', '/login', { password: 'password-Cars' })).cookie;
  const inShoes = (await call('POST', '/login', { password: 'password-Shoes' })).cookie;
  assert.deepEqual((await call('PUT', `/accounts/${cars.id}/comments`, { on: true }, inCars)).data, { on: true, problems: [] });
  assert.equal((await call('PUT', `/accounts/${shoes.id}/comments`, { on: true }, inCars)).status, 404);
  assert.match((await call('PUT', `/accounts/${shoes.id}/comments`, { on: true }, inShoes)).data.problems[0], /^Facebook: .*permission/);
  assert.deepEqual(watched, ['PC', 'PS']);

  const change = (id) => ({ field: 'feed', value: { item: 'comment', verb: 'add', post_id: 'p', parent_id: 'p', comment_id: id, message: 'price?', from: { id: 'U', name: 'Ravi' }, created_time: Date.now() / 1000 + 1 } });
  const body = JSON.stringify({ object: 'page', entry: [{ id: 'PC', changes: ['c1', 'c2', 'c3', 'c4'].map(change) }, { id: 'PS', changes: [change('s1')] }, { id: 'unknown', changes: [change('x')] }] });
  const post = (signature) => fetch(`${base}/webhooks/meta`, { method: 'POST', body, headers: { 'x-hub-signature-256': signature } });
  assert.equal((await post('sha256=00')).status, 403);
  assert.equal((await post(`sha256=${crypto.createHmac('sha256', 'fb').update(body).digest('hex')}`)).status, 200);
  await worker.tick();
  assert.ok(sent.some(([page]) => page === 'PS'), 'the quiet business is answered in the first round');
  await worker.drain();
  assert.deepEqual(sent.filter(([, , id]) => id === 's1'), [['PS', 'token-PS', 's1', 'Shoes: Shoes facts'], ['PS', 'token-PS', 's1', 'public']]);
  assert.equal(sent.length, 10);
  assert.ok(sent.filter(([, , id]) => id !== 's1').every(([page, token, , text]) => page === 'PC' && token === 'token-PC' && !text.includes('Shoes')));
  assert.equal((await call('GET', `/accounts/${cars.id}/comments`, null, inCars)).data.length, 4);
  assert.equal((await call('GET', `/accounts/${cars.id}/comments`, null, inShoes)).status, 404);
  assert.equal(store.findConversation(shoes.id, 'facebook', 'u-s1').account_id, shoes.id);
  assert.equal((await call('PUT', `/accounts/${cars.id}/platforms/facebook`, { on: false }, inCars)).data.facebook_from, null);
  assert.equal((await call('PUT', `/accounts/${shoes.id}/platforms/facebook`, { on: false }, inCars)).status, 404);
  assert.equal((await call('PUT', `/accounts/${cars.id}/platforms/google`, { on: true }, inCars)).status, 400);
  assert.deepEqual([store.isOn(cars.id, 'facebook'), store.isOn(cars.id, 'instagram'), store.isOn(shoes.id, 'facebook')], [false, true, true]);
  const board = await call('GET', `/accounts/${cars.id}/dashboard?period=week&only=good&offset=330`, null, inCars);
  assert.equal(board.data.totals.day.replies, 4);
  assert.equal((await call('GET', `/accounts/${cars.id}/dashboard`, null, inShoes)).status, 404);
  assert.deepEqual(board.data.replies.map((r) => [r.kind, r.question]), Array(4).fill(['comment', 'price?']));
  assert.deepEqual(board.data.counts, { comments: 4, reviews: 0, messages: 0, replies: 4 });
  const [{ id, source }] = board.data.replies;
  const mark = (needs, cookie) => call('POST', `/accounts/${cars.id}/dashboard/person`, { id, source, needs }, cookie);
  assert.deepEqual([(await mark(true, inShoes)).status, (await mark('yes', inCars)).status, (await mark(true, inCars)).status], [404, 400, 200]);
  assert.equal((await call('GET', `/accounts/${cars.id}/dashboard?only=complicated&offset=330`, null, inCars)).data.replies.length, 1);
  const entries = board.data.replies.slice(0, 3).map(({ id, source }) => ({ id, source }));
  assert.equal((await call('POST', `/accounts/${cars.id}/dashboard/delete`, { entries }, inShoes)).status, 404);
  assert.equal((await call('POST', `/accounts/${cars.id}/dashboard/delete`, { entries: [{ id: 'x' }] }, inCars)).status, 400);
  assert.deepEqual((await call('POST', `/accounts/${cars.id}/dashboard/delete`, { entries }, inCars)).data, { deleted: 3 });
  assert.equal((await call('GET', `/accounts/${cars.id}/dashboard?offset=330`, null, inCars)).data.replies.length, 1);
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  assert.equal((await call('GET', `/accounts/${cars.id}/counts/${today}?offset=330`, null, inCars)).data.replies, 4);
  assert.equal((await call('GET', `/accounts/${cars.id}/conversations?day=${today}&offset=330`, null, inCars)).data.length, 4);
  assert.equal((await call('GET', `/accounts/${cars.id}/conversations?day=2020-01-01&offset=330`, null, inCars)).data.length, 0);
  assert.equal((await call('GET', `/accounts/${cars.id}/counts/2026-99-99`, null, inCars)).status, 400);
  assert.equal((await call('GET', `/accounts/${cars.id}/dashboard?period=year`, null, inCars)).status, 400);
  await call('PUT', `/accounts/${cars.id}/comments`, { on: false }, inCars);
  assert.equal(store.getAccount(shoes.id).comments_since !== null, true);
});

test('each platform can be switched off on its own, for messages and comments', async () => {
  const s = scene();
  s.store.saveConnection(s.account.id, { platform: 'instagram', externalId: 'IG', name: 'shop', token: 't' });
  const insta = s.store.getConnection(s.account.id, 'instagram');
  const chat = (platform) => s.store.openConversation(s.account.id, platform, 'U');
  const say = (platform, mid) => s.store.addCustomerMessage(chat(platform), { mid, text: 'hi', at: s.clock.now, dueAt: s.store.isOn(s.account.id, platform) ? s.clock.now : null });
  say('facebook', 'waiting');
  s.comment('waiting', 'price?');
  s.store.setPlatform(s.account.id, 'facebook', false);
  say('facebook', 'f1');
  say('instagram', 'i1');
  s.clock.now += 1000;
  assert.equal(s.comment('f2', 'price?'), 0);
  assert.equal(s.store.addComments(insta, [{ commentId: 'i2', customerId: 'V', text: 'price?', at: s.clock.now }]), 1);
  await s.worker.drain();
  assert.deepEqual(s.log.map(([kind, id]) => `${kind} ${id}`).sort(), ['chat U', 'dm i2', 'public i2']);
  assert.equal(s.store.messages(chat('facebook').id).some((m) => m.author === 'ai'), false);
  s.clock.now += 1000;
  s.store.setPlatform(s.account.id, 'facebook', true);
  assert.equal(s.comment('f2', 'price?', { at: s.clock.now - 500 }), 0);
  await s.worker.tick();
  assert.equal(s.log.length, 3);
  say('facebook', 'f3');
  s.comment('f4', 'price?');
  await s.worker.drain();
  assert.equal(s.log.length, 6);
  s.store.updateAccount(s.account.id, { ...s.store.getAccount(s.account.id), enabled: false });
  assert.equal(s.store.isOn(s.account.id, 'instagram'), false);
});

test('an abusive comment gets one private warning, nothing in public, and no more replies that day', async () => {
  const s = scene({ reply: () => ({ outcome: 'abusive', reason: 'Abusive', text: 'Warning' }) });
  s.comment('c1', 'idiots', { customerId: 'u-c1' });
  await s.worker.tick();
  s.comment('c2', 'idiots again', { customerId: 'u-c1' });
  await s.worker.tick();
  await s.worker.tick();
  assert.deepEqual(s.log, [['dm', 'c1', 'Warning']]);
  s.comment('c3', 'price?');
  await s.worker.tick();
  assert.equal(s.log.filter(([kind]) => kind === 'dm').length, 2, 'others are still answered');
});

test('the public reply is written for the comment, unless the private message failed', async () => {
  let fail = false;
  const s = scene({ reply: () => ({ publicText: 'We have sent the Thar PPF price in DM' }), dm: () => { if (fail) throw new MetaError('Refused'); } });
  const posted = () => s.log.filter(([kind]) => kind === 'public').map(([, , text]) => text);
  s.comment('c1', 'price?');
  await s.worker.tick();
  s.comment('c2', 'price?');
  await s.worker.tick();
  fail = true;
  s.comment('c3', 'price?');
  await s.worker.tick();
  assert.equal(posted()[0], 'We have sent the Thar PPF price in DM');
  assert.equal(new Set(posted()).size, 3, 'the same words are not used twice in a row');
  assert.ok(!/sent/i.test(posted()[2]));
});

test('one person cannot use up the AI with comments, and others still get answers', async () => {
  const s = scene({ person: 'same' });
  for (let i = 0; i < 12; i++) s.comment(`c${i}`, 'price?', { customerId: 'same' });
  for (let i = 0; i < 15; i++) await s.worker.tick();
  assert.equal(s.asked.length, 10);
  s.comment('other', 'price?');
  await s.worker.tick();
  assert.equal(s.asked.length, 11);
});
