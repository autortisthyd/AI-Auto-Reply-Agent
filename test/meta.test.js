import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createMeta, parseEvents, splitMessage, validSignature } from '../src/meta.js';

const respond = (status, data) => async () => new Response(JSON.stringify(data), { status });

test('accepts only correctly signed webhooks', () => {
  const body = Buffer.from('{"a":1}');
  const sign = (secret) => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
  assert.ok(validSignature(body, sign('fb'), ['fb', 'ig']));
  assert.ok(validSignature(body, sign('ig'), ['fb', 'ig']));
  assert.ok(!validSignature(body, sign('other'), ['fb', 'ig']));
  assert.ok(!validSignature(body, sign(''), [undefined, '']));
  assert.ok(!validSignature(body, undefined, ['fb']));
  assert.ok(!validSignature(body, 'sha256=zz', ['fb']));
});

test('reads messages and echoes, and ignores other events', () => {
  const event = (message) => ({ sender: { id: 'S' }, recipient: { id: 'R' }, timestamp: 5, message });
  const events = parseEvents({
    object: 'instagram',
    entry: [{ id: 'P', messaging: [
      event({ mid: '1', text: 'hi' }), event({ mid: '2', text: 'yo', is_echo: true }),
      event({ mid: '3', attachments: [{ type: 'image' }] }), event({ mid: '4', is_deleted: true }),
      { sender: { id: 'S' }, read: {} },
    ] }, { id: 'P', changes: [] }],
  });
  assert.deepEqual(events.map((e) => [e.customerId, e.text, e.echo]), [['S', 'hi', false], ['R', 'yo', true], ['S', '[image]', false]]);
  assert.deepEqual(parseEvents({ object: 'user' }), []);
  assert.deepEqual(parseEvents(null), []);
});

test('splits long messages within each platform\'s limit without losing text', () => {
  const telugu = 'ధర వివరాలు '.repeat(100).trim();
  const parts = splitMessage('instagram', telugu);
  assert.ok(parts.length > 1 && parts.every((p) => Buffer.byteLength(p) <= 1000));
  assert.equal(parts.join(' '), telugu);
  assert.deepEqual(splitMessage('facebook', 'x'.repeat(2500)).map((p) => p.length), [2000, 500]);
});

test('connects a page and subscribes it', async () => {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push([options.method, url.pathname, url.searchParams.get('subscribed_fields')]);
    return new Response(JSON.stringify({ id: '10', name: 'Shop', success: true }));
  };
  const result = await createMeta({ fetch }).connect('facebook', 't');
  assert.deepEqual([result.externalId, result.name], ['10', 'Shop']);
  assert.deepEqual(calls[1], ['POST', '/v27.0/10/subscribed_apps', 'messages,message_echoes']);
});

test('connects a page whose name may not be read', async () => {
  const calls = [];
  let owner = { type: 'PAGE', profile_id: '10' };
  const fetch = async (url, options) => {
    calls.push([options.method, url.pathname.replace('/v27.0', ''), options.headers.authorization]);
    if (url.pathname.endsWith('/me')) return respond(400, { error: { code: 100, message: 'missing permission' } })();
    if (url.pathname.endsWith('/app')) return respond(200, { id: '77' })();
    if (url.pathname.endsWith('/debug_token')) return respond(200, { data: owner })();
    return respond(200, { success: true })();
  };
  const meta = createMeta({ fetch });
  const result = await meta.connect('facebook', 't', { appSecret: 's' });
  assert.deepEqual([result.externalId, result.name], ['10', 'Facebook page 10']);
  assert.deepEqual(calls.slice(-2), [['GET', '/debug_token', 'Bearer 77|s'], ['POST', '/10/subscribed_apps', 'Bearer t']]);
  owner = { type: 'USER', profile_id: undefined };
  await assert.rejects(meta.connect('facebook', 't', { appSecret: 's' }), /does not belong to a Facebook page/);
  await assert.rejects(meta.connect('facebook', 't'), /missing permission/);
});

test('marks which failures are safe to retry', async () => {
  const send = (fetch) => createMeta({ fetch }).sendText({ platform: 'facebook', external_id: '1', token: 't' }, 'c', 'hi');
  await assert.rejects(send(respond(429, { error: { code: 4, message: 'slow' } })), { retry: true, uncertain: false });
  await assert.rejects(send(respond(400, { error: { code: 190, message: 'expired' } })), { retry: false, uncertain: false });
  await assert.rejects(send(async () => { throw new Error('reset'); }), { retry: false, uncertain: true });
});

test('builds button messages, and leaves out the call button on Instagram when there is no page for it', async () => {
  const bodies = [];
  const meta = createMeta({ fetch: async (url, o) => { bodies.push(JSON.parse(o.body)); return new Response('{"message_id":"1"}'); } });
  const buttons = [{ title: 'Chat', url: 'https://wa.me/91' }, { title: 'Call us', phone: '+91' }];
  for (const platform of ['facebook', 'instagram']) await meta.sendText({ platform, external_id: '1', token: 't' }, 'c', 'Hi', buttons);
  const types = bodies.map((b) => b.message.attachment.payload.buttons.map((x) => x.type));
  assert.deepEqual(types, [['web_url', 'phone_number'], ['web_url']]);
  await meta.sendText({ platform: 'instagram', external_id: '1', token: 't' }, 'c', 'Hi', [buttons[1]]);
  assert.deepEqual(bodies[2].message, { text: 'Hi' });
});

test('connects an Instagram account through unified login', async () => {
  const calls = [];
  let accounts = [{ id: '55', username: 'shop' }];
  const meta = createMeta({ fetch: async (url, o) => {
    calls.push([o.method, url.origin + url.pathname, url.searchParams.get('subscribed_fields')]);
    return respond(200, url.pathname.endsWith('/assigned_instagram_accounts') ? { data: accounts } : { success: true })();
  } });
  const result = await meta.connect('instagram', 't');
  assert.deepEqual([result.externalId, result.name], ['55', 'shop']);
  assert.deepEqual(calls[1], ['POST', 'https://graph.facebook.com/v27.0/55/subscribed_apps', 'messages']);
  accounts = [];
  await assert.rejects(meta.connect('instagram', 't'), /does not open an Instagram account/);
  accounts = [{ id: '1' }, { id: '2' }];
  await assert.rejects(meta.connect('instagram', 't'), /more than one Instagram account/);
});

test('on Instagram the call button opens a page that can call', async () => {
  let sent;
  const meta = createMeta({ baseUrl: 'https://portal.test', fetch: async (url, o) => { sent = JSON.parse(o.body); return new Response('{"message_id":"1"}'); } });
  await meta.sendText({ platform: 'instagram', external_id: '1', token: 't', account_id: 7 }, 'c', 'Hi', [{ title: 'Call us', phone: '+91' }]);
  assert.deepEqual(sent.message.attachment.payload.buttons, [{ type: 'web_url', url: 'https://portal.test/call/7', title: 'Call us' }]);
});

test('a long list is cut between lines, with nothing lost', () => {
  const list = Array.from({ length: 40 }, (_, i) => `Film ${i}: clear gloss, 5 years warranty`).join('\n');
  const pieces = splitMessage('instagram', list);
  assert.ok(pieces.length > 1 && pieces.every((p) => Buffer.byteLength(p) <= 1000 && /^Film \d+:/.test(p) && p.endsWith('warranty')));
  assert.equal(pieces.join('\n'), list);
});

test('a short-lived personal token becomes a lasting page token', async () => {
  let info = { type: 'USER', user_id: '5' };
  let pages = [{ id: '10', name: 'Shop', access_token: 'page-10' }, { id: '20', name: 'Other', access_token: 'page-20' }];
  const calls = [];
  const fetch = async (url, { headers }) => {
    const path = url.pathname.replace('/v27.0', '');
    calls.push([path, headers.authorization]);
    if (path === '/app') return respond(200, { id: '77' })();
    if (path === '/debug_token') return respond(200, { data: info })();
    if (path === '/oauth/access_token') {
      assert.deepEqual(['grant_type', 'client_id', 'client_secret', 'fb_exchange_token'].map((k) => url.searchParams.get(k)), ['fb_exchange_token', '77', 's', 'short']);
      return respond(200, { access_token: 'long' })();
    }
    if (path === '/5/accounts') return respond(200, { data: pages })();
    return respond(200, { id: '10', name: 'Shop', success: true })();
  };
  const connect = (currentPage) => createMeta({ fetch }).connect('facebook', 'short', { appSecret: 's', currentPage });
  assert.deepEqual(await connect('20'), { platform: 'facebook', externalId: '20', name: 'Other', token: 'page-20' });
  assert.deepEqual(calls.slice(-2), [['/5/accounts', 'Bearer long'], ['/20/subscribed_apps', 'Bearer page-20']]);
  await assert.rejects(connect(), /more than one Facebook page/);
  await assert.rejects(connect('30'), /does not include the Facebook page connected here/);
  pages = pages.slice(0, 1);
  assert.equal((await connect()).token, 'page-10');
  // A page token that is about to end would stop the replies within hours.
  info = { type: 'PAGE', profile_id: '10', expires_at: Math.floor(Date.now() / 1000) + 3600 };
  await assert.rejects(connect('10'), /stops working within a day/);
  info = { type: 'PAGE', profile_id: '10', expires_at: 0 };
  assert.equal((await connect('10')).token, 'short');
});
