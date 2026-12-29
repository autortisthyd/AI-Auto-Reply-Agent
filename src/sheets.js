import { randomToken } from './secrets.js';

const problem = (message) => Object.assign(new Error(message), { status: 400 });
const ADDRESS = /^https:\/\/script\.google\.com\/macros\/s\/[\w-]{20,200}\/exec$/;

// Runs inside the owner's Google Sheet. It accepts rows only together with the key, and can only add to that one sheet.
// Every value is written as text, so a name can never act as a formula. A chat keeps its row, whatever the team sorts or adds.
const script = (key) => `const KEY = '${key}';
const TITLES = ['Name', 'Mobile number', 'Service', 'From', 'Date', 'Chat'];
function doPost(e) {
  const answer = (data) => ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
  const body = JSON.parse(e.postData.contents);
  if (body.key !== KEY) return answer({ error: 'key' });
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
    if (sheet.getLastRow() === 0) sheet.getRange(1, 1, 1, TITLES.length).setValues([TITLES]).setFontWeight('bold');
    const last = sheet.getLastRow();
    const chats = sheet.getRange(1, TITLES.length, last, 1).getValues().map((row) => String(row[0]));
    for (const values of body.rows) {
      const found = chats.indexOf(String(values[TITLES.length - 1]));
      const row = found < 0 ? chats.push(String(values[TITLES.length - 1])) : found + 1;
      values.forEach((value, i) => { if (value) sheet.getRange(row, i + 1).setValue("'" + value); });
    }
    return answer({ ok: true });
  } finally { lock.releaseLock(); }
}
`;

// Copies names and mobile numbers into a Google Sheet, through a small script that the owner adds to it.
export function createSheets({ store, fetch: request = fetch, log = console }) {
  const name = (accountId) => `sheet:${accountId}`;
  const saved = async (accountId) => JSON.parse(await store.getSecret(name(accountId)) ?? 'null');
  const save = (accountId, value) => store.setSecret(name(accountId), JSON.stringify(value));

  async function send({ url, key }, rows) {
    let answer;
    try {
      const response = await request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, rows }), signal: AbortSignal.timeout(20_000) });
      answer = await response.json();
    } catch {
      throw problem('The Google Sheet did not answer. In Apps Script, deploy it as a web app with access for "Anyone", and copy the web app address again.');
    }
    if (answer.error === 'key') throw problem('The code in the Google Sheet is an old one. Copy the code again, deploy a new version and try again.');
    if (!answer.ok) throw problem('The Google Sheet did not accept the rows.');
  }

  async function sync(accountId) {
    const sheet = await saved(accountId);
    if (!sheet?.url) return;
    try {
      const rows = await store.sheetRows(accountId);
      if (rows.length) {
        await send(sheet, rows.map((r) => [r.name, r.mobile, r.service, { facebook: 'Facebook', instagram: 'Instagram' }[r.platform],
          new Date(r.mobile_at).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata' }), `#${r.id}`]));
        await store.sheetSent(rows);
      }
      if (sheet.problem) await save(accountId, { ...sheet, problem: null });
    } catch (error) {
      log.error(`Google Sheet: ${error.message}`);
      if (sheet.problem !== error.message) await save(accountId, { ...sheet, problem: error.message });
    }
  }

  return {
    async status(accountId) {
      const sheet = await saved(accountId);
      return { connected: Boolean(sheet?.url), problem: sheet?.problem ?? null };
    },
    async script(accountId) {
      const sheet = await saved(accountId) ?? { key: randomToken() };
      await save(accountId, sheet);
      return script(sheet.key);
    },
    async connect(accountId, url) {
      if (!ADDRESS.test(url)) throw problem('The web app address starts with https://script.google.com/macros/s/ and ends with /exec. Copy it again.');
      const sheet = await saved(accountId);
      if (!sheet) throw problem('Copy the code into your Google Sheet first.');
      await send({ url, key: sheet.key }, []);
      await store.sheetForget(accountId);
      await save(accountId, { key: sheet.key, url });
      await sync(accountId);
    },
    disconnect: (accountId) => store.deleteSecret(name(accountId)),
    lookUp: async () => { await Promise.all((await store.listAccounts()).map(({ id }) => sync(id))); },
  };
}
