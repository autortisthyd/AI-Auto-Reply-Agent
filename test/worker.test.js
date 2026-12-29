import assert from 'node:assert/strict';
import test from 'node:test';
import { MetaError } from '../src/meta.js';
import { createWorker } from '../src/worker.js';
import { connectedAccount, quiet, setup } from './helpers.js';

function scene({ reply, send } = {}) {
  const clock = { now: 1_000_000_000 };
  const { store } = setup(() => clock.now);
  const account = connectedAccount(store);
  const chat = store.openConversation(account.id, 'facebook', 'C1');
  const sent = [];
  const asked = [];
  let mids = 0;
  const agent = { reply: async (input) => {
    asked.push(input);
    return { outcome: 'answered', reason: '', sources: [], text: 'Hello', ...(await reply?.(input)) };
  } };
  const meta = {
    showTyping: async () => {},
    customerName: async () => 'Asha',
    sendText: async (connection, customer, text, buttons) => { await send?.(text, buttons); sent.push(text); return `out-${++mids}`; },
  };
  const worker = createWorker({ store, agent, meta, log: quiet, now: () => clock.now, retryDelay: 2 });
  const say = (mid, text, at = clock.now) => store.addCustomerMessage(chat, { mid, text, at, dueAt: clock.now });
  return { clock, store, account, chat, sent, asked, worker, say, current: () => store.conversationById(chat.id) };
}

test('a message delivered twice gets one reply', async () => {
  const s = scene();
  assert.equal(s.say('m1', 'hi'), true);
  assert.equal(s.say('m1', 'hi'), false);
  await s.worker.tick();
  s.say('m1', 'hi');
  await s.worker.tick();
  assert.deepEqual(s.sent, ['Hello']);
  assert.equal(s.current().customer_name, 'Asha');
});

test('several quick messages get one combined reply', async () => {
  const s = scene();
  s.say('m1', 'hi'); s.say('m2', 'price'); s.say('m3', 'of the fan?');
  await s.worker.tick();
  assert.equal(s.sent.length, 1);
  assert.deepEqual(s.asked[0].history.map((m) => m.text), ['hi', 'price', 'of the fan?']);
});

test('a message that arrives while writing causes one fresh reply', async () => {
  let s;
  let first = true;
  s = scene({ reply: () => { if (first) { first = false; s.say('m2', 'and warranty?'); } return { text: `reply ${s.asked.length}` }; } });
  s.say('m1', 'price?');
  await s.worker.tick();
  assert.deepEqual(s.sent, []);
  await s.worker.tick();
  assert.deepEqual(s.sent, ['reply 2']);
});

test('the AI stays silent if a person takes over while it is writing', async () => {
  let s;
  s = scene({ reply: () => { s.store.setMode(s.account.id, s.chat.id, 'human'); } });
  s.say('m1', 'hi');
  await s.worker.tick();
  s.say('m2', 'still there?');
  await s.worker.tick();
  assert.deepEqual(s.sent, []);
});

test('a reply typed in the Facebook app takes over, but our own echo does not', async () => {
  let s;
  s = scene({ send: (text) => { s.store.addEcho(s.chat, { mid: 'early', text, at: 1 }); } });
  s.say('m1', 'hi');
  await s.worker.tick();
  s.store.addEcho(s.chat, { mid: 'out-1', text: 'Hello', at: 1 });
  assert.equal(s.current().mode, 'ai');
  s.store.addEcho(s.chat, { mid: 'typed', text: 'Owner here', at: 1 });
  assert.equal(s.current().mode, 'human');
});

test('missing answers and handovers are flagged, and the AI keeps replying', async () => {
  const s = scene({ reply: ({ history }) => ({ outcome: history.at(-1).text, reason: 'Needs you' }) });
  s.say('m1', 'missing');
  await s.worker.tick();
  assert.deepEqual([s.current().flag, s.current().mode], ['Needs you', 'ai']);
  s.say('m2', 'handover');
  await s.worker.tick();
  assert.deepEqual([s.current().flag, s.current().mode], ['Needs you', 'ai']);
  s.say('m3', 'answered');
  await s.worker.tick();
  assert.equal(s.sent.length, 3);
});

test('if the AI keeps failing, the customer gets a holding message and the chat is flagged', async () => {
  const s = scene({ reply: () => { throw new Error('down'); } });
  s.say('m1', 'hi');
  for (let i = 0; i < 6; i++) { await s.worker.tick(); s.clock.now += 60_000; }
  assert.equal(s.asked.length, 3);
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0], /Our team will check this/);
  assert.match(s.current().flag, /could not write a reply/);
});

test('a send that may have arrived is never repeated', async () => {
  let tries = 0;
  const s = scene({ send: () => { tries++; throw new MetaError('lost', { uncertain: true }); } });
  s.say('m1', 'hi');
  for (let i = 0; i < 3; i++) { await s.worker.tick(); s.clock.now += 60_000; }
  assert.equal(tries, 1);
  assert.match(s.current().flag, /may not have arrived/);
});

test('a send that Meta clearly refused for being busy is retried', async () => {
  let tries = 0;
  const s = scene({ send: () => { if (++tries < 3) throw new MetaError('busy', { retry: true }); } });
  s.say('m1', 'hi');
  await s.worker.tick();
  assert.deepEqual([tries, s.sent.length, s.current().flag], [3, 1, null]);
});

test('no reply after 24 hours, when switched off, or past the hourly cap', async () => {
  const late = scene();
  late.say('m1', 'hi', late.clock.now - 25 * 3_600_000);
  await late.worker.tick();
  assert.deepEqual(late.sent, []);
  assert.match(late.current().flag, /24-hour/);

  const off = scene();
  off.say('m1', 'hi');
  off.store.updateAccount(off.account.id, { ...off.account, enabled: false });
  await off.worker.tick();
  off.store.updateAccount(off.account.id, { ...off.account, enabled: true });
  await off.worker.tick();
  assert.deepEqual(off.sent, []);

  const busy = scene();
  for (let i = 0; i < 102; i++) { busy.say(`m${i}`, 'hi'); await busy.worker.tick(); }
  assert.equal(busy.sent.length, 100);
});

test('a restart in the middle of sending flags the chat instead of sending again', async () => {
  const s = scene();
  s.say('m1', 'hi');
  s.store.claimAiReply(s.chat, { text: 'x', sources: [], seenMessageId: s.store.lastCustomerMessageId(s.chat.id) });
  s.store.flagInterruptedSends();
  await s.worker.tick();
  assert.deepEqual(s.sent, []);
  assert.match(s.current().flag, /interrupted/);
});

test('buttons are sent once, and become plain links if Meta refuses them', async () => {
  const buttons = [{ title: 'Chat on WhatsApp', url: 'https://wa.me/91' }];
  const seen = [];
  const good = scene({ reply: () => ({ buttons }), send: (text, b) => { seen.push(b); } });
  good.say('m1', 'number?');
  await good.worker.tick();
  assert.deepEqual([good.sent, seen], [['Hello'], [buttons]]);
  assert.deepEqual(good.store.messages(good.chat.id).at(-1).buttons, buttons);

  const refused = scene({ reply: () => ({ buttons }), send: (text, b) => { if (b?.length) throw new MetaError('no templates'); } });
  refused.say('m1', 'number?');
  await refused.worker.tick();
  assert.deepEqual(refused.sent, ['Hello\nChat on WhatsApp: https://wa.me/91']);
  assert.equal(refused.current().flag, null);
});

test('the echo of a message with buttons does not take over the chat', async () => {
  let s;
  s = scene({ reply: () => ({ buttons: [{ title: 'x', url: 'https://x' }] }),
    send: () => { s.store.addEcho(s.chat, { mid: 'e', text: '[template]', body: '', at: 1 }); } });
  s.say('m1', 'hi');
  await s.worker.tick();
  assert.equal(s.current().mode, 'ai');
});

test('after a person replies, the assistant waits and then answers what is still open', async () => {
  const s = scene();
  s.say('m1', 'hi');
  await s.worker.tick();
  s.clock.now += 60_000;
  s.store.addEcho(s.chat, { mid: 'typed', text: 'Owner here', at: s.clock.now });
  s.say('m2', 'price?');
  await s.worker.tick();
  assert.equal(s.sent.length, 1);
  s.clock.now += 4 * 60_000;
  await s.worker.tick();
  assert.equal(s.sent.length, 2);
  s.store.setMode(s.account.id, s.chat.id, 'human');
  s.say('m3', 'more?');
  s.clock.now += 5 * 3_600_000;
  await s.worker.tick();
  assert.equal(s.sent.length, 2);
});

test('a long chat gets a reply to every message', async () => {
  let s;
  s = scene({ reply: () => ({ text: `Answer ${s.asked.length}`, buttons: s.asked.length % 2 ? [{ title: 'Map', url: 'https://x.y' }] : [] }) });
  for (let i = 1; i <= 25; i++) {
    s.say(`m${i}`, `question ${i}`);
    s.clock.now += 1_500;
    await s.worker.tick();
    s.clock.now += 4_000;
    // Instagram sends each reply back under a different id.
    s.store.addEcho(s.chat, i % 2 ? { mid: `e${i}`, text: '[template]', body: '', at: s.clock.now } : { mid: `e${i}`, text: `Answer ${i}`, at: s.clock.now });
    assert.equal(s.sent.length, i);
  }
});

test('the dashboard counts replies by day, week and month and tags the complicated ones', async () => {
  let outcome = {};
  const s = scene({ reply: () => outcome, send: () => { if (outcome.fail) throw new MetaError('no'); } });
  s.clock.now = Date.UTC(2026, 11, 29, 20, 0); // 1:30 in the morning of the 30th in India.
  const at = async (hours, mid, result = {}) => {
    const present = s.clock.now;
    s.clock.now -= hours * 3_600_000;
    outcome = result;
    s.say(mid, `question ${mid}`);
    await s.worker.tick();
    s.clock.now = present;
  };
  await at(24 * 40, 'old');
  await at(24 * 20, 'month');
  await at(24 * 3, 'week', { outcome: 'missing', reason: 'Price is not in the documents.' });
  await at(2, 'yesterday');
  await at(1, 'today', { fail: true });
  await at(0.5, 'now');
  const board = (period, only) => s.store.dashboard(s.account.id, 330, period, only);
  assert.deepEqual(board('day', 'all').totals, { day: { replies: 2, complicated: 1 }, week: { replies: 4, complicated: 2 }, month: { replies: 5, complicated: 2 } });
  assert.deepEqual(board('day', 'all').replies.map((r) => [r.question, Boolean(r.problem)]), [['question now', false], ['question today', true]]);
  assert.deepEqual(board('month', 'complicated').replies.map((r) => r.question), ['question today', 'question week']);
  assert.equal(board('week', 'complicated').replies[1].problem, 'Price is not in the documents.');
  assert.equal(board('month', 'good').replies.length, 3);
  const other = connectedAccount(s.store, { name: 'Other', page: 'P2' });
  assert.equal(s.store.dashboard(other.id, 330, 'month', 'all').totals.month.replies, 0);
});
