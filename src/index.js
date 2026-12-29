import path from 'node:path';
import { createAgent } from './agent.js';
import { createAi } from './ai.js';
import { openDb } from './db.js';
import { createGoogle } from './google.js';
import { createMeta } from './meta.js';
import { createApp } from './server.js';
import { createStore } from './store.js';
import { createSheets } from './sheets.js';
import { createWorker } from './worker.js';

const env = process.env;
const missing = ['PASSWORD_HASH', 'ENCRYPTION_KEY', 'VERIFY_TOKEN'].filter((name) => !env[name]);
if (missing.length) {
  console.error(`Missing settings: ${missing.join(', ')}. Run "npm run setup" first.`);
  process.exit(1);
}

const port = Number(env.PORT) || 3000;
const config = {
  baseUrl: (env.BASE_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
  passwordHash: env.PASSWORD_HASH,
  sessionKey: env.PASSWORD_HASH,
  verifyToken: env.VERIFY_TOKEN,
  metaAppSecret: env.META_APP_SECRET,
  instagramAppSecret: env.INSTAGRAM_APP_SECRET,
};

const store = createStore(openDb(path.resolve(env.DATA_DIR || 'data', 'agent.db')), env.ENCRYPTION_KEY);
const ai = createAi({ store, env });
const agent = createAgent({ ask: ai.ask });
const meta = createMeta({ version: env.META_API_VERSION || 'v27.0' });
const google = createGoogle({ store, baseUrl: config.baseUrl });
const sheets = createSheets({ store });
const worker = createWorker({ store, agent, meta, google, sheets });

worker.start();
// Only the HTTPS proxy on the same machine should reach the app directly.
createApp({ store, ai, agent, meta, google, sheets, worker, config }).listen(port, env.HOST || '127.0.0.1', () => {
  console.log(`Portal running at ${config.baseUrl}`);
});
