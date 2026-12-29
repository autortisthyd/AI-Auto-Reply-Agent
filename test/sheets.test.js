import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { createSheets } from '../src/sheets.js';
import { connectedAccount, quiet, setup } from './helpers.js';

const URL_OK = 'https://script.google.com/macros/s/AKfycbx_sample-address-0001/exec';

// A stand-in for Google Sheets that runs the real script. A leading apostrophe marks text, as it does there.
function googleSheet() {
  const cells = [];
  const range = (row, column, height = 1, width = 1) => ({
    setValues(values) { values.forEach((line, r) => line.forEach((value, c) => { (cells[row - 1 + r] ??= [])[column - 1 + c] = value; })); return this; },
    setValue(value) { (cells[row - 1] ??= [])[column - 1] = value.replace(/^'/, ''); return this; },
    setFontWeight() { return this; },
    getValues: () => Array.from({ length: height }, (_, r) => Array.from({ length: width }, (__, c) => cells[row - 1 + r]?.[column - 1 + c] ?? '')),
  });
  const sheet = { getLastRow: () => cells.length, getRange: range };
  let context;
  return {
    cells,
    deploy(code) {
      context = vm.createContext({ SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheets: () => [sheet] }) }, LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
        ContentService: { MimeType: {}, createTextOutput: (text) => ({ setMimeType: () => text }) } });
      vm.runInContext(code, context);
    },
    fetch: async (url, { body }) => { context.e = { postData: { contents: body } }; return new Response(vm.runInContext('doPost(e)', context)); },
  };
}

test('names and numbers go to the sheet once, and a later service fills the same row', async () => {
  const { store } = setup(() => Date.parse('2026-12-29T20:00:00Z'));
  const [shop, other] = [connectedAccount(store), connectedAccount(store, { name: 'Other', page: 'P2' })];
  const google = googleSheet();
  const sheets = createSheets({ store, fetch: google.fetch, log: quiet });
  const add = (account, customer, text) => {
    const chat = store.openConversation(account.id, 'facebook', customer);
    store.addCustomerMessage(chat, { mid: customer, text, at: Date.parse('2026-12-29T20:00:00Z'), dueAt: null });
    return chat;
  };
  const ravi = add(shop, 'c1', '98765 43210');
  store.setGivenName(ravi.id, '=Ravi');
  await assert.rejects(sheets.connect(shop.id, 'https://evil.example/exec'), /script\.google\.com/);
  google.deploy(await sheets.script(shop.id));
  await sheets.connect(shop.id, URL_OK);
  assert.deepEqual(google.cells.map((row) => Array.from(row, (c) => c ?? '')), [['Name', 'Mobile number', 'Service', 'From', 'Date', 'Chat'], ['=Ravi', '+919876543210', '', 'Facebook', '30/12/2026', `#${ravi.id}`]]);
  add(other, 'x', '90000 11111');
  add(shop, 'c2', '90000 12345');
  store.setService(ravi.id, 'PPF');
  google.cells.splice(1, 0, ['Added by hand', '1', '', '', '', '']);
  await sheets.lookUp();
  await sheets.lookUp();
  assert.equal(google.cells.length, 4);
  assert.deepEqual(google.cells.map((row) => row[1]), ['Mobile number', '1', '+919876543210', '+919000012345'], 'another business stays out');
  assert.equal(google.cells[2][2], 'PPF');
});

test('a sheet that stops answering is shown, and the rows are sent later', async () => {
  const { store } = setup();
  const shop = connectedAccount(store);
  const google = googleSheet();
  let down = false;
  const sheets = createSheets({ store, log: quiet, fetch: async (...args) => (down ? new Response('<html>') : google.fetch(...args)) });
  google.deploy(await sheets.script(shop.id));
  await sheets.connect(shop.id, URL_OK);
  down = true;
  store.addCustomerMessage(store.openConversation(shop.id, 'instagram', 'c'), { mid: 'm', text: '98765 43210', at: Date.now(), dueAt: null });
  await sheets.lookUp();
  assert.match((await sheets.status(shop.id)).problem, /did not answer/);
  down = false;
  await sheets.lookUp();
  assert.equal((await sheets.status(shop.id)).problem, null);
  assert.equal(google.cells[1][1], '+919876543210');
  google.deploy('const KEY = "other";' + (await sheets.script(shop.id)).split('\n').slice(1).join('\n'));
  await assert.rejects(sheets.connect(shop.id, URL_OK), /old one/);
});
