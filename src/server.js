import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractText } from './documents.js';
import { parseEvents, validSignature } from './meta.js';
import { randomToken, sha256, verifyPassword } from './secrets.js';
import { REPLY_DELAY } from './worker.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const SESSION_LENGTH = 7 * 24 * 60 * 60_000;
const LOGIN_WINDOW = 15 * 60_000;
const MAX_LOGIN_FAILURES = 10;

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

export function createApp({ store, ai, agent, meta, worker, config, log = console }) {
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

  // Meta webhook
  app.get('/webhooks/meta', (req, res) => {
    if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === config.verifyToken) {
      return res.type('text/plain').send(String(req.query['hub.challenge']));
    }
    res.sendStatus(403);
  });

  app.post('/webhooks/meta', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
    if (!Buffer.isBuffer(req.body)
      || !validSignature(req.body, req.get('x-hub-signature-256'), [config.metaAppSecret, config.instagramAppSecret])) {
      return res.sendStatus(403);
    }
    let events;
    try {
      events = parseEvents(JSON.parse(req.body.toString('utf8')));
    } catch {
      return res.sendStatus(400);
    }
    // Messages are saved before we confirm, so Meta sends them again if saving fails.
    for (const event of events) {
      const connection = store.findConnection(event.platform, event.pageId);
      if (!connection) continue;
      const conversation = store.openConversation(connection.account_id, event.platform, event.customerId);
      if (event.echo) store.addEcho(conversation, event);
      else {
        const { enabled } = store.getAccount(connection.account_id);
        store.addCustomerMessage(conversation, { ...event, dueAt: enabled ? Date.now() + REPLY_DELAY : null });
      }
    }
    res.sendStatus(200);
  });

  // Portal
  app.use(express.static(PUBLIC));
  const api = express.Router();
  app.use('/api', api);
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Browsers never add this header to requests that other sites trigger.
    if (req.method !== 'GET' && req.get('x-requested-with') !== 'portal') fail(403, 'Request blocked.');
    next();
  });
  api.use(express.json({ limit: '2mb' }));

  const cookie = { httpOnly: true, sameSite: 'strict', secure: config.baseUrl.startsWith('https:'), path: '/' };
  const sessionHash = (req) => {
    const match = /(?:^|;\s*)session=([a-f0-9]{64})/.exec(req.get('cookie') ?? '');
    return match && sha256(match[1]);
  };
  const failures = new Map();

  api.post('/login', (req, res) => {
    const recent = (failures.get(req.ip) ?? []).filter((t) => t > Date.now() - LOGIN_WINDOW);
    if (recent.length >= MAX_LOGIN_FAILURES) fail(429, 'Too many attempts. Try again in 15 minutes.');
    const { password } = req.body ?? {};
    if (typeof password !== 'string' || !verifyPassword(password, config.passwordHash)) {
      if (failures.size > 10_000) failures.clear();
      failures.set(req.ip, [...recent, Date.now()]);
      fail(401, 'Wrong password.');
    }
    failures.delete(req.ip);
    const token = randomToken();
    store.addSession(sha256(token), Date.now() + SESSION_LENGTH);
    res.cookie('session', token, { ...cookie, maxAge: SESSION_LENGTH }).json({ ok: true });
  });

  api.use((req, res, next) => {
    const hash = sessionHash(req);
    if (!hash || !store.hasSession(hash)) fail(401, 'Please log in.');
    req.sessionHash = hash;
    next();
  });

  api.post('/logout', (req, res) => {
    store.deleteSession(req.sessionHash);
    res.clearCookie('session', cookie).json({ ok: true });
  });

  api.get('/webhook-details', (req, res) => res.json({
    callbackUrl: `${config.baseUrl}/webhooks/meta`,
    verifyToken: config.verifyToken,
    metaSecretSet: Boolean(config.metaAppSecret || config.instagramAppSecret),
  }));

  // The key itself is never sent back to the browser.
  api.get('/ai', (req, res) => res.json(ai.status() ?? {}));
  api.put('/ai', async (req, res) => {
    const key = requireText(req.body?.key, 'Key', 500);
    try {
      await ai.connect(req.body.service, key);
    } catch (error) {
      if (error.status) throw error;
      log.error(`AI key: ${error.message}`);
      fail(400, error.kind === 'key' ? 'This key was not accepted. Copy it again. A brand-new key can take a minute to start working.'
        : error.kind === 'busy' ? 'Google\'s AI is very busy right now. Please try again in a minute.'
        : error.kind === 'limit' ? 'The key works, but its limit is used up right now. Try again later.'
          : `The key could not be checked. ${error.message}`);
    }
    res.json(ai.status());
  });

  api.get('/accounts', (req, res) => res.json(store.listAccounts()));
  api.post('/accounts', (req, res) => {
    res.status(201).json(store.createAccount(requireText(req.body?.name, 'Business name', 100)));
  });

  const account = express.Router({ mergeParams: true });
  api.use('/accounts/:accountId', (req, res, next) => {
    req.account = store.getAccount(Number(req.params.accountId)) ?? fail(404, 'Account not found.');
    next();
  }, account);

  account.get('/', (req, res) => res.json({ ...req.account, connections: store.listConnections(req.account.id) }));
  account.put('/', (req, res) => {
    const body = req.body ?? {};
    const instructions = typeof body.instructions === 'string' ? body.instructions.trim() : '';
    if (instructions.length > 4000) fail(400, 'Extra guidance is too long (maximum 4000 characters).');
    res.json(store.updateAccount(req.account.id, {
      name: requireText(body.name, 'Business name', 100),
      tone: requireText(body.tone, 'Tone', 200),
      instructions,
      enabled: Boolean(body.enabled),
      phone: phoneNumber(body.phone, 'Phone number'),
      whatsapp: phoneNumber(body.whatsapp, 'WhatsApp number'),
      map_url: webLink(body.map_url, 'Google Maps link'),
      website: webLink(body.website, 'Website'),
    }));
  });
  account.delete('/', (req, res) => {
    store.deleteAccount(req.account.id);
    res.json({ ok: true });
  });

  // Documents
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 } });
  account.get('/documents', (req, res) => res.json(store.listDocuments(req.account.id)));
  account.post('/documents/file', upload.single('file'), async (req, res) => {
    if (!req.file) fail(400, 'Choose a file to upload.');
    // Browsers send file names as UTF-8, which multer reads as latin1.
    const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8').slice(0, 200);
    const text = await extractText(name, req.file.buffer);
    if (!store.getAccount(req.account.id)) fail(404, 'Account not found.');
    res.status(201).json({ name, size: text.length, ...store.saveDocument(req.account.id, name, text) });
  });
  account.post('/documents/text', (req, res) => {
    const name = requireText(req.body?.name, 'Title', 200);
    const text = requireText(req.body?.text, 'Text', 500_000);
    res.status(201).json({ name, ...store.saveDocument(req.account.id, name, text) });
  });
  account.get('/documents/:id', (req, res) => {
    res.json(store.getDocument(req.account.id, Number(req.params.id)) ?? fail(404, 'Document not found.'));
  });
  account.delete('/documents/:id', (req, res) => {
    if (!store.deleteDocument(req.account.id, Number(req.params.id))) fail(404, 'Document not found.');
    res.json({ ok: true });
  });

  // Test chat: nothing is stored or sent to Meta.
  account.post('/test-chat', async (req, res) => {
    if (!ai.status()) fail(503, 'Add your AI key in Settings first.');
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-30) : [];
    const valid = history.every((m) => ['customer', 'ai'].includes(m?.author) && typeof m.text === 'string' && m.text.trim());
    if (!valid || history.at(-1)?.author !== 'customer') fail(400, 'Type a message first.');
    try {
      res.json(await agent.reply({
        account: req.account,
        documents: store.documentTexts(req.account.id),
        history: history.map(({ author, text }) => ({ author, text: text.slice(0, 4000) })),
        introduce: !history.some((m) => m.author === 'ai'),
      }));
    } catch (error) {
      log.error(`Test chat: ${error.message}`);
      fail(502, error.kind === 'key' ? 'The AI key was not accepted. Replace it in Settings.'
        : error.kind === 'limit' ? 'The AI limit is used up for now. Wait a minute and try again. If it still fails, the daily limit is used up.'
          : error.kind === 'busy' ? 'Google\'s AI is very busy right now. Please try again in a minute.'
            : 'The AI could not reply just now. Please try again.');
    }
  });

  // Facebook and Instagram
  account.post('/connections', async (req, res) => {
    const { platform } = req.body ?? {};
    if (!['facebook', 'instagram'].includes(platform)) fail(400, 'Choose Facebook or Instagram.');
    const details = await meta.connect(platform, requireText(req.body.token, 'Access token', 2000));
    store.saveConnection(req.account.id, details);
    res.status(201).json({ platform, name: details.name });
  });
  account.delete('/connections/:platform', (req, res) => {
    if (!store.deleteConnection(req.account.id, req.params.platform)) fail(404, 'Not connected.');
    res.json({ ok: true });
  });

  // Inbox
  const findConversation = (req) =>
    store.getConversation(req.account.id, Number(req.params.id)) ?? fail(404, 'Conversation not found.');
  account.get('/conversations', (req, res) =>
    res.json(store.listConversations(req.account.id, req.query.flagged === '1')));
  account.get('/conversations/:id', (req, res) => {
    const conversation = findConversation(req);
    res.json({ ...conversation, messages: store.messages(conversation.id) });
  });
  account.post('/conversations/:id/mode', (req, res) => {
    const conversation = findConversation(req);
    if (!['ai', 'human'].includes(req.body?.mode)) fail(400, 'Unknown mode.');
    store.setMode(req.account.id, conversation.id, req.body.mode);
    res.json({ ok: true });
  });
  account.post('/conversations/:id/resolve', (req, res) => {
    store.clearFlag(req.account.id, findConversation(req).id);
    res.json({ ok: true });
  });
  account.post('/conversations/:id/reply', async (req, res) => {
    await worker.sendHuman(findConversation(req), requireText(req.body?.text, 'Message', 4000));
    res.json({ ok: true });
  });

  api.use((req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'The file is larger than 20 MB.' });
    const status = error.status >= 400 && error.status < 600 ? error.status : 500;
    if (status === 500) log.error(error);
    res.status(status).json({ error: status === 500 ? 'Something went wrong. Please try again.' : error.message });
  });
  return app;
}
