import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractText } from './documents.js';
import { parseComments, parseEvents, validSignature } from './meta.js';
import { hashPassword, randomToken, sha256, verifyPassword } from './secrets.js';
import { toXlsx } from './sheet.js';
import { readPage as readWebPage } from './webpage.js';
import { REPLY_DELAY } from './worker.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const SESSION_LENGTH = 7 * 24 * 60 * 60_000;
const LOGIN_WINDOW = 15 * 60_000;
const MAX_LOGIN_FAILURES = 10;
const PART_SIZE = 4 * 1024 * 1024;
const MAX_PARTS = 5;
const MAX_TEXT = 1_500_000;
const MAX_LINKS = 10;

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

function requireText(value, label, max) {
  if (typeof value !== 'string' || !value.trim()) fail(400, `${label} is required.`);
  if (value.trim().length > max) fail(400, `${label} is too long (maximum ${max} characters).`);
  return value.trim();
}

function phoneNumber(value, label) {
  const number = String(value ?? '').replace(/[\s().-]/g, '');
  if (number && !/^\+[1-9]\d{7,14}$/.test(number)) fail(400, `${label} needs the country code, for example +91 98765 43210.`);
  return number;
}

function webLink(value, label) {
  const link = String(value ?? '').trim();
  if (link && (link.length > 1000 || !URL.canParse(link) || new URL(link).protocol !== 'https:')) {
    fail(400, `${label} must be a full link starting with https://`);
  }
  return link;
}

const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const callPage = ({ name, phone, whatsapp }) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Call ${escapeHtml(name)}</title>
  <link rel="stylesheet" href="/legal.css">
</head>
<body class="call">
  <main>
    <h1>${escapeHtml(name)}</h1>
    <a class="big" href="tel:${escapeHtml(phone)}">Call ${escapeHtml(phone)}</a>
    ${whatsapp ? `<a class="big quiet" href="https://wa.me/${escapeHtml(whatsapp.slice(1))}">Chat on WhatsApp</a>` : ''}
  </main>
</body>
</html>`;

export function createApp({ store, ai, agent, meta, google, sheets, worker, config, readPage = readWebPage, log = console }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });

  app.get('/health', (req, res) => res.json({ ok: true }));

  // Meta's app secrets are typed in the portal. Ones set on the server work too.
  const metaSecrets = async () => ({
    metaAppSecret: config.metaAppSecret,
    instagramAppSecret: config.instagramAppSecret,
    ...JSON.parse(await store.getSecret('meta') ?? '{}'),
  });

  // Google sends people back here. The login cookie is not sent along from another site,
  // so this page moves on by itself to an address where it is.
  app.get('/google/callback', (req, res) => {
    const query = new URLSearchParams();
    for (const name of ['code', 'state', 'error']) if (typeof req.query[name] === 'string') query.set(name, req.query[name]);
    res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html><meta http-equiv="refresh" content="0;url=/api/google/finish?${escapeHtml(query.toString())}"><title>Connecting</title><p>Connecting Google...`);
  });

  // Meta webhook
  app.get('/webhooks/meta', (req, res) => {
    if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === config.verifyToken) {
      return res.type('text/plain').send(String(req.query['hub.challenge']));
    }
    res.sendStatus(403);
  });

  app.post('/webhooks/meta', express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)
      || !validSignature(req.body, req.get('x-hub-signature-256'), Object.values(await metaSecrets()).filter(Boolean))) {
      return res.sendStatus(403);
    }
    let events;
    let comments;
    try {
      const body = JSON.parse(req.body.toString('utf8'));
      events = parseEvents(body);
      comments = parseComments(body);
    } catch {
      return res.sendStatus(400);
    }
    // Messages are saved before we confirm, so Meta sends them again if saving fails.
    if (events.length || comments.length) await store.run((s) => {
      for (const comment of comments) {
        const connection = s.findConnection(comment.platform, comment.pageId);
        if (connection) s.addComments(connection, [comment]);
      }
      for (const event of events) {
        const connection = s.findConnection(event.platform, event.pageId);
        if (!connection) {
          console.warn(`A ${event.platform} message arrived for ${event.pageId}, which is not connected.`);
          continue;
        }
        const conversation = s.openConversation(connection.account_id, event.platform, event.customerId);
        if (event.echo) s.addEcho(conversation, event);
        else {
          s.addCustomerMessage(conversation, { ...event, dueAt: s.isOn(connection.account_id, event.platform) ? Date.now() + REPLY_DELAY : null });
        }
      }
    });
    res.sendStatus(200);
  });

  // Opened by the Call button on Instagram, which cannot start a call by itself.
  app.get('/call/:id', async (req, res) => {
    const account = await store.getAccount(Number(req.params.id));
    if (!account?.phone) return res.status(404).type('text').send('This number is not available.');
    res.type('html').send(callPage(account));
  });

  // Portal
  app.use(express.static(PUBLIC, { extensions: ['html'] }));
  const api = express.Router();
  app.use('/api', api);
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Browsers never add this header to requests that other sites trigger.
    if (req.method !== 'GET' && req.get('x-requested-with') !== 'portal') fail(403, 'Request blocked.');
    next();
  });
  api.use(express.json({ limit: '5mb' }));

  const cookie = { httpOnly: true, sameSite: 'strict', secure: config.baseUrl.startsWith('https:'), path: '/' };
  // The key changes with the owner's password, so a new password ends every login made with the old one.
  const sessionId = (token) => sha256(`${token}${config.sessionKey ?? ''}`);
  const sessionHash = (req) => {
    const match = /(?:^|;\s*)session=([a-f0-9]{64})/.exec(req.get('cookie') ?? '');
    return match && sessionId(match[1]);
  };

  // null for the owner, the business's id for its own password, undefined for a wrong one.
  const whoseIs = (password, businesses) => (verifyPassword(password, config.passwordHash) ? null
    : businesses.find(({ hash }) => verifyPassword(password, hash))?.id);

  api.post('/login', async (req, res) => {
    const since = Date.now() - LOGIN_WINDOW;
    if (await store.loginFailures(req.ip, since) >= MAX_LOGIN_FAILURES) fail(429, 'Too many attempts. Try again in 15 minutes.');
    const { password } = req.body ?? {};
    const accountId = typeof password === 'string' ? whoseIs(password, await store.accountPasswords()) : undefined;
    if (accountId === undefined) {
      await store.addLoginFailure(req.ip, since);
      fail(401, 'Wrong password.');
    }
    const token = randomToken();
    await store.run((s) => {
      // Only the owner's password clears the count. A business could otherwise go on guessing the owner's.
      if (accountId === null) s.clearLoginFailures(req.ip);
      s.addSession(sessionId(token), Date.now() + SESSION_LENGTH, accountId);
    });
    res.cookie('session', token, { ...cookie, maxAge: SESSION_LENGTH }).json({ ok: true });
  });

  api.use(async (req, res, next) => {
    const hash = sessionHash(req);
    const session = hash && await store.getSession(hash);
    if (!session) fail(401, 'Please log in.');
    req.sessionHash = hash;
    req.onlyAccount = session.account_id;
    next();
  });

  api.post('/logout', async (req, res) => {
    await store.deleteSession(req.sessionHash);
    res.clearCookie('session', cookie).json({ ok: true });
  });

  // A business that logged in with its own password sees and changes only itself.
  const ownerOnly = (req, res, next) => {
    if (req.onlyAccount !== null) fail(403, 'Only the owner can do this.');
    next();
  };
  // Settings are changed only by someone who types the password again, not by whoever finds the portal open.
  // Wrong tries count together with wrong logins. 428 tells the page to ask for it.
  const passwordAgain = async (req, res, next) => {
    let typed = '';
    try { typed = decodeURIComponent(req.get('x-password') ?? ''); } catch { /* treated as wrong */ }
    if (!typed) fail(428, 'Enter your password to change this.');
    const since = Date.now() - LOGIN_WINDOW;
    if (await store.loginFailures(req.ip, since) >= MAX_LOGIN_FAILURES) fail(429, 'Too many attempts. Try again in 15 minutes.');
    const who = whoseIs(typed, (await store.accountPasswords()).filter(({ id }) => id === req.onlyAccount));
    if (who === undefined) {
      await store.addLoginFailure(req.ip, since);
      fail(428, 'Wrong password. Try again.');
    }
    await next();
  };
  api.post('/password-check', passwordAgain, (req, res) => res.json({ ok: true }));
  const shown = ({ password_hash: hash, ...account }) => ({ ...account, has_password: Boolean(hash) });

  // Everything the portal shows for one business, in one request, so changing tabs needs no waiting.
  api.get('/overview', async (req, res) => {
    const owner = req.onlyAccount === null;
    const { accounts, account, connections, conversations } = await store.run((s) => {
      const all = s.listAccounts().filter((a) => owner || a.id === req.onlyAccount).map(shown);
      const chosen = all.find((a) => a.id === Number(req.query.account)) ?? all[0];
      return chosen
        ? { accounts: all, account: shown(s.getAccount(chosen.id)), connections: s.listConnections(chosen.id), conversations: s.listConversations(chosen.id) }
        : { accounts: all };
    });
    const saved = owner && await metaSecrets();
    res.json({
      owner,
      accounts,
      ...(account && {
        account: { ...account, connections }, conversations,
        documents: await store.listDocuments(account.id),
        ai: await ai.status(account.id) ?? {},
        google: await google.status(account.id),
        sheet: await sheets?.status(account.id) ?? { connected: false },
      }),
      ...(owner && { webhook: {
        callbackUrl: `${config.baseUrl}/webhooks/meta`,
        verifyToken: config.verifyToken,
        metaSecretSet: Boolean(saved.metaAppSecret),
        instagramSecretSet: Boolean(saved.instagramAppSecret),
      } }),
    });
  });
  // Like the AI key, these are never sent back to the browser. An empty box keeps the saved one.
  api.put('/meta-secrets', ownerOnly, passwordAgain, async (req, res) => {
    const typed = {};
    for (const name of ['metaAppSecret', 'instagramAppSecret']) {
      const value = String(req.body?.[name] ?? '').trim();
      if (value && !/^[0-9a-f]{16,128}$/i.test(value)) fail(400, 'An app secret has only numbers and the letters a to f. Copy it again.');
      if (value) typed[name] = value;
    }
    if (!Object.keys(typed).length) fail(400, 'Paste at least one app secret.');
    await store.run((s) => s.setSecret('meta', JSON.stringify({ ...JSON.parse(s.getSecret('meta') ?? '{}'), ...typed })));
    res.json({ ok: true });
  });

  api.put('/google-app', ownerOnly, passwordAgain, async (req, res) => {
    const clientId = requireText(req.body?.clientId, 'Client ID', 300);
    const clientSecret = requireText(req.body?.clientSecret, 'Client secret', 300);
    if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) fail(400, 'The client ID ends with .apps.googleusercontent.com. Copy it again.');
    await store.setSecret('google', JSON.stringify({ clientId, clientSecret }));
    res.json({ ok: true });
  });
  api.get('/google/finish', async (req, res) => {
    const name = `google-state:${req.sessionHash}`;
    const wanted = JSON.parse(await store.getSecret(name) ?? 'null');
    await store.deleteSecret(name);
    const { state, code, error } = req.query;
    if (!wanted || typeof state !== 'string' || state !== wanted.state || wanted.until < Date.now()) return res.redirect('/?google=again');
    if (error || typeof code !== 'string') return res.redirect('/?google=refused');
    try {
      await google.finishSignIn(wanted.accountId, code);
      res.redirect(`/?google=${wanted.accountId}`);
    } catch (problem) {
      log.error(`Google sign-in: ${problem.message}`);
      res.redirect('/?google=refused');
    }
  });

  // A password must open one business only, so two can never share one.
  async function newPassword(password, accountId) {
    if (typeof password !== 'string' || password.length < 7) fail(400, 'Use at least 7 characters for the password.');
    const owner = whoseIs(password, (await store.accountPasswords()).filter((p) => p.id !== accountId));
    if (owner !== undefined) fail(409, 'This password is already used. Choose a different one.');
    return hashPassword(password);
  }

  api.post('/accounts', ownerOnly, async (req, res) => {
    const name = requireText(req.body?.name, 'Business name', 100);
    const hash = req.body.password ? await newPassword(req.body.password) : null;
    res.status(201).json(shown(await store.run((s) => {
      const { id } = s.createAccount(name);
      if (hash) s.setAccountPassword(id, hash);
      return s.getAccount(id);
    })));
  });

  const account = express.Router({ mergeParams: true });
  api.use('/accounts/:accountId', async (req, res, next) => {
    const id = Number(req.params.accountId);
    if (req.onlyAccount !== null && req.onlyAccount !== id) fail(404, 'Account not found.');
    req.account = await store.getAccount(id) ?? fail(404, 'Account not found.');
    next();
  }, account);

  account.get('/', async (req, res) => res.json({ ...shown(req.account), connections: await store.listConnections(req.account.id) }));
  account.put('/', async (req, res) => {
    const body = req.body ?? {};
    const instructions = typeof body.instructions === 'string' ? body.instructions.trim() : '';
    if (instructions.length > 4000) fail(400, 'Extra guidance is too long (maximum 4000 characters).');
    const changed = {
      name: requireText(body.name, 'Business name', 100),
      tone: requireText(body.tone, 'Tone', 200),
      instructions,
      phone: phoneNumber(body.phone, 'Phone number'),
      whatsapp: phoneNumber(body.whatsapp, 'WhatsApp number'),
      map_url: webLink(body.map_url, 'Google Maps link'),
      website: webLink(body.website, 'Website'),
      assistant_name: String(body.assistant_name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40),
      booking_text: String(body.booking_text ?? req.account.booking_text).trim().slice(0, 200) || 'Hi, I need an appointment.',
    };
    const save = async () => res.json(shown(await store.updateAccount(req.account.id, { ...changed, enabled: Boolean(body.enabled) })));
    // The main switch is saved here too, and turning it on or off needs no password.
    if (Object.entries(changed).every(([field, value]) => value === req.account[field])) await save();
    else await passwordAgain(req, res, save);
  });
  account.put('/platforms/:platform', async (req, res) => {
    if (!['facebook', 'instagram', 'google'].includes(req.params.platform)) fail(400, 'Choose Facebook, Instagram or Google.');
    if (req.params.platform === 'google' && req.body?.on && !(await google.status(req.account.id)).title) fail(400, 'Connect Google first.');
    if (typeof req.body?.on !== 'boolean') fail(400, 'Choose on or off.');
    res.json(shown(await store.setPlatform(req.account.id, req.params.platform, req.body.on)));
  });
  account.put('/password', ownerOnly, passwordAgain, async (req, res) => {
    await store.setAccountPassword(req.account.id, await newPassword(req.body?.password, req.account.id));
    res.json({ ok: true });
  });
  // The key itself is never sent back to the browser.
  account.put('/ai', passwordAgain, async (req, res) => {
    const key = requireText(req.body?.key, 'Key', 500);
    const everyone = req.body.everyone === true;
    if (everyone && req.onlyAccount !== null) fail(403, 'Only the owner can do this.');
    try {
      await ai.connect(req.body.service, key, everyone ? undefined : req.account.id);
    } catch (error) {
      if (error.status) throw error;
      log.error(`AI key: ${error.message}`);
      fail(400, error.kind === 'key' ? 'This key was not accepted. Copy it again. A brand-new key can take a minute to start working.'
        : error.kind === 'busy' ? 'Google\'s AI is very busy right now. Please try again in a minute.'
        : error.kind === 'limit' ? 'The key works, but its limit is used up right now. Try again later.'
          : `The key could not be checked. ${error.message}`);
    }
    // A key for everyone replaces this business's own one.
    if (everyone) await store.deleteSecret(`ai:${req.account.id}`);
    res.json(await ai.status(req.account.id));
  });
  account.delete('/', ownerOnly, passwordAgain, async (req, res) => {
    await store.deleteAccount(req.account.id);
    res.json({ ok: true });
  });

  // Google reviews
  account.post('/google/start', passwordAgain, async (req, res) => {
    const state = randomToken();
    const url = await google.signInUrl(state);
    await store.setSecret(`google-state:${req.sessionHash}`, JSON.stringify({ state, accountId: req.account.id, until: Date.now() + 15 * 60_000 }));
    res.json({ url });
  });
  account.get('/google/locations', async (req, res) => res.json(await google.locations(req.account.id)));
  // Part of connecting, so it works once. Choosing another profile later means connecting again.
  account.put('/google/location', async (req, res) => {
    if ((await google.status(req.account.id)).title) fail(409, 'A profile is already connected. Disconnect it first.');
    const chosen = (await google.locations(req.account.id)).find((l) => l.name === req.body?.name) ?? fail(400, 'Choose a profile.');
    await google.chooseLocation(req.account.id, chosen);
    res.json({ title: chosen.title });
  });
  account.delete('/google', passwordAgain, async (req, res) => {
    await store.setPlatform(req.account.id, 'google', false);
    await store.setGoogleProblem(req.account.id, null);
    await google.disconnect(req.account.id);
    res.json({ ok: true });
  });

  // Google Sheet that new names and mobile numbers are copied to
  account.post('/sheet/script', passwordAgain, async (req, res) => res.json({ script: await sheets.script(req.account.id) }));
  account.put('/sheet', passwordAgain, async (req, res) => {
    await sheets.connect(req.account.id, requireText(req.body?.url, 'Web app address', 400));
    res.json({ ok: true });
  });
  account.delete('/sheet', passwordAgain, async (req, res) => {
    await sheets.disconnect(req.account.id);
    res.json({ ok: true });
  });

  // Documents
  account.get('/documents', async (req, res) => res.json(await store.listDocuments(req.account.id)));
  // Files arrive in pieces, because some hosts only accept small requests. The last piece starts the reading.
  account.post('/documents/file', express.raw({ type: '*/*', limit: PART_SIZE }), passwordAgain, async (req, res) => {
    const { upload } = req.query;
    const name = requireText(req.query.name, 'File name', 1000).slice(-200);
    const part = Number(req.query.part);
    const total = Number(req.query.parts);
    if (!/^[\w-]{10,64}$/.test(upload ?? '') || !(Number.isInteger(part) && Number.isInteger(total) && part >= 0 && part < total)) {
      fail(400, 'The upload was not understood. Please try again.');
    }
    if (total > MAX_PARTS) fail(413, 'The file is larger than 20 MB.');
    if (!Buffer.isBuffer(req.body) || !req.body.length) fail(400, `${name} is empty.`);
    const key = (n) => `${req.account.id}/${upload}/${n}`;
    if (part < total - 1) {
      await store.savePart(key(part), req.body);
      return res.json({ ok: true });
    }
    const pieces = await store.takeParts(Array.from({ length: total - 1 }, (_, n) => key(n)));
    if (pieces.some((piece) => !piece)) fail(400, 'Part of the file did not arrive. Please try again.');
    const text = await extractText(name, Buffer.concat([...pieces, req.body]));
    if (!await store.getAccount(req.account.id)) fail(404, 'Account not found.');
    res.status(201).json({ size: text.length, ...await store.saveDocument(req.account.id, name, text, { keep: req.query.keep === '1' }) });
  });
  // Whatever was typed or pasted in the box. A line that is only a link is opened and read; the rest is a note.
  account.post('/documents/text', passwordAgain, async (req, res) => {
    const lines = requireText(req.body?.text, 'Information', MAX_TEXT).split('\n');
    const isLink = (line) => /^https?:\/\/\S+$/i.test(line.trim()) && URL.canParse(line.trim());
    const links = [...new Set(lines.filter(isLink).map((line) => line.trim()))];
    if (links.length > MAX_LINKS) fail(400, `Add up to ${MAX_LINKS} links at a time.`);
    const added = [];
    const problems = [];
    const note = lines.filter((line) => !isLink(line)).join('\n').trim();
    if (note) {
      const first = note.split('\n')[0].trim();
      const name = first.length > 60 ? `${first.slice(0, 57).trim()}...` : first;
      added.push(await store.saveDocument(req.account.id, name, note, { kind: 'note', keep: true }));
    }
    for (const page of await Promise.allSettled(links.map((link) => readPage(link)))) {
      if (page.status === 'fulfilled') added.push(await store.saveDocument(req.account.id, page.value.name, page.value.text, { kind: 'link', keep: true }));
      else problems.push(page.reason.status ? page.reason.message : 'A link could not be read.');
    }
    if (!added.length) fail(400, problems.join(' '));
    res.status(201).json({ added: added.map((d) => d.name), problems });
  });
  account.put('/documents/:id', passwordAgain, async (req, res) => {
    const current = await store.getDocument(req.account.id, Number(req.params.id)) ?? fail(404, 'Document not found.');
    await store.saveDocument(req.account.id, current.name, requireText(req.body?.text, 'Text', MAX_TEXT), { kind: current.kind });
    res.json({ ok: true });
  });
  account.get('/documents/:id', async (req, res) => {
    res.json(await store.getDocument(req.account.id, Number(req.params.id)) ?? fail(404, 'Document not found.'));
  });
  account.delete('/documents/:id', passwordAgain, async (req, res) => {
    if (!await store.deleteDocument(req.account.id, Number(req.params.id))) fail(404, 'Document not found.');
    res.json({ ok: true });
  });

  // Test chat: nothing is stored or sent to Meta.
  account.post('/test-chat', async (req, res) => {
    if (!await ai.status(req.account.id)) fail(503, 'Add your AI key under Connections first.');
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-30) : [];
    const valid = history.every((m) => ['customer', 'ai'].includes(m?.author) && typeof m.text === 'string' && m.text.trim());
    if (!valid || history.at(-1)?.author !== 'customer') fail(400, 'Type a message first.');
    try {
      res.json(await agent.reply({
        account: req.account,
        documents: await store.documentTexts(req.account.id),
        history: history.map(({ author, text }) => ({ author, text: text.slice(0, 4000) })),
        introduce: !history.some((m) => m.author === 'ai'),
      }));
    } catch (error) {
      log.error(`Test chat: ${error.message}`);
      fail(502, error.kind === 'key' ? 'The AI key was not accepted. Replace it under Connections.'
        : error.kind === 'limit' ? 'The AI limit is used up for now. Wait a minute and try again. If it still fails, the daily limit is used up.'
          : error.kind === 'busy' ? 'Google\'s AI is very busy right now. Please try again in a minute.'
            : 'The AI could not reply just now. Please try again.');
    }
  });

  // Facebook and Instagram
  account.post('/connections', passwordAgain, async (req, res) => {
    const { platform } = req.body ?? {};
    if (!['facebook', 'instagram'].includes(platform)) fail(400, 'Choose Facebook or Instagram.');
    const details = await meta.connect(platform, requireText(req.body.token, 'Access token', 2000), {
      appSecret: (await metaSecrets()).metaAppSecret,
      currentPage: (await store.getConnection(req.account.id, platform))?.external_id,
    });
    await store.saveConnection(req.account.id, details);
    // Connecting asks for messages only, so comments are asked for again when they are switched on.
    let problem = null;
    if (req.account.comments_since !== null) {
      await meta.watchComments(await store.getConnection(req.account.id, platform)).catch((error) => { problem = `Messages work, but comments do not yet. ${error.message}`; });
    }
    res.status(201).json({ platform, name: details.name, problem });
  });
  // Replies to comments. Meta is asked first, so the owner sees straight away if a permission is missing.
  account.get('/comments', async (req, res) => res.json(await store.listComments(req.account.id)));
  account.put('/comments', passwordAgain, async (req, res) => {
    const on = req.body?.on === true;
    const problems = [];
    if (on) {
      const connections = (await Promise.all(['facebook', 'instagram'].map((p) => store.getConnection(req.account.id, p)))).filter(Boolean);
      if (!connections.length) fail(400, 'Connect Facebook or Instagram first.');
      for (const connection of connections) {
        const name = connection.platform === 'facebook' ? 'Facebook' : 'Instagram';
        await meta.watchComments(connection).catch((error) => problems.push(`${name}: ${error.message}`));
      }
    }
    await store.setComments(req.account.id, on);
    res.json({ on, problems });
  });
  account.delete('/connections/:platform', passwordAgain, async (req, res) => {
    if (!await store.deleteConnection(req.account.id, req.params.platform)) fail(404, 'Not connected.');
    res.json({ ok: true });
  });

  // Inbox
  const findConversation = async (req) =>
    await store.getConversation(req.account.id, Number(req.params.id)) ?? fail(404, 'Conversation not found.');
  account.get('/conversations', async (req, res) => {
    const { day } = req.query;
    const range = day ? await store.range(offsetOf(req), realDay(day)) : undefined;
    res.json(await store.listConversations(req.account.id, req.query.flagged === '1', range));
  });
  account.get('/counts/:day', async (req, res) =>
    res.json(await store.counts(req.account.id, await store.range(offsetOf(req), realDay(req.params.day)))));
  account.get('/conversations/:id', async (req, res) => {
    const conversation = await findConversation(req);
    res.json({ ...conversation, messages: await store.messages(conversation.id) });
  });
  // What was said on each day. The browser sends its time zone, so a day starts at the viewer's midnight.
  const offsetOf = (req) => {
    const offset = Number(req.query.offset ?? 0);
    return Number.isInteger(offset) && Math.abs(offset) <= 900 ? offset : fail(400, 'Unknown time zone.');
  };
  const realDay = (day) => (/^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) ? day : fail(400, 'Unknown day.'));
  account.get('/dashboard', async (req, res) => {
    const { period = 'day', only = 'all' } = req.query;
    if (!['all', 'complicated', 'good'].includes(only)) fail(400, 'Unknown view.');
    if (!['day', 'week', 'month'].includes(period)) realDay(period);
    res.json(await store.dashboard(req.account.id, offsetOf(req), period, only));
  });
  // The names and mobile numbers as an Excel file. They are personal details, so the password is asked for.
  account.post('/contacts/download', passwordAgain, async (req, res) => {
    const offset = offsetOf(req);
    const day = (at) => new Date(at + offset * 60_000).toISOString().slice(0, 10).split('-').reverse().join('-');
    const rows = (await store.contacts(req.account.id)).map((c) => [c.name, c.mobile, c.service, { facebook: 'Facebook', instagram: 'Instagram' }[c.platform], day(c.mobile_at)]);
    const file = toXlsx('Customers', [['Name', 'Mobile number', 'Service', 'From', 'Date'], ...rows], [26, 18, 30, 12, 13]);
    res.json({ name: `Customers ${day(Date.now())}.xlsx`, file: file.toString('base64') });
  });
  account.post('/dashboard/person', async (req, res) => {
    const { id, source, needs } = req.body ?? {};
    if (!Number.isInteger(id) || !['chat', 'comment', 'review'].includes(source) || typeof needs !== 'boolean') fail(400, 'Choose a reply.');
    if (!await store.setNeedsPerson(req.account.id, { id, source }, needs)) fail(404, 'Reply not found.');
    res.json({ ok: true });
  });
  account.post('/dashboard/delete', async (req, res) => {
    const { entries } = req.body ?? {};
    const valid = Array.isArray(entries) && entries.length > 0 && entries.length <= 200
      && entries.every((e) => Number.isInteger(e?.id) && ['chat', 'comment', 'review'].includes(e.source));
    if (!valid) fail(400, 'Choose what to delete.');
    res.json({ deleted: await store.hideReplies(req.account.id, entries) });
  });
  account.get('/history', async (req, res) => res.json(await store.listDays(req.account.id, offsetOf(req))));
  account.get('/history/:day', async (req, res) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.day)) fail(400, 'Unknown day.');
    res.json(await store.dayMessages(req.account.id, req.params.day, offsetOf(req)));
  });
  account.post('/conversations/:id/mode', async (req, res) => {
    const conversation = await findConversation(req);
    if (!['ai', 'human'].includes(req.body?.mode)) fail(400, 'Unknown mode.');
    await store.setMode(req.account.id, conversation.id, req.body.mode);
    res.json({ ok: true });
  });
  account.delete('/conversations/:id', passwordAgain, async (req, res) => {
    await store.deleteConversation(req.account.id, (await findConversation(req)).id);
    res.json({ ok: true });
  });
  account.post('/conversations/:id/resolve', async (req, res) => {
    await store.clearFlag(req.account.id, (await findConversation(req)).id);
    res.json({ ok: true });
  });
  account.post('/conversations/:id/reply', async (req, res) => {
    await worker.sendHuman(await findConversation(req), requireText(req.body?.text, 'Message', 4000));
    res.json({ ok: true });
  });

  api.use((req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'That is too large to send.' });
    // Storage errors carry a status of their own, which says nothing about the visitor.
    const status = !/^Blobs/.test(error.name) && error.status >= 400 && error.status < 600 ? error.status : 500;
    if (status === 500) log.error(error);
    res.status(status).json({ error: status === 500 ? 'Something went wrong. Please try again.' : error.message });
  });
  return app;
}
