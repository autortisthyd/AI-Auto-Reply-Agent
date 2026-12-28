import { encrypt, decrypt } from './secrets.js';

// After someone on the team replies, the assistant leaves that chat to them for this long.
const PAUSE = 3 * 60_000;
const TAKEN_FOR = 90_000;

// Every function that touches business data takes the account id, so one
// account can never read or change another account's records.
export function createStore(db, encryptionKey, now = Date.now) {
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const withToken = (row) => row && { ...row, token: decrypt(row.token, encryptionKey) };
  const touch = (id) => run('UPDATE conversations SET updated_at = ? WHERE id = ?', now(), id);

  const parts = new Map();

  const store = {
    // Groups several steps. On hosts without a disk, a group is saved in one go.
    run: (work) => work(store),

    // Accounts
    listAccounts: () => all(`
      SELECT a.*,
        (SELECT count(*) FROM documents d WHERE d.account_id = a.id) AS documents,
        (SELECT count(*) FROM conversations c WHERE c.account_id = a.id AND c.flag IS NOT NULL) AS flagged,
        (SELECT group_concat(platform) FROM connections x WHERE x.account_id = a.id) AS platforms
      FROM accounts a ORDER BY a.id`),
    getAccount: (id) => get('SELECT * FROM accounts WHERE id = ?', id),
    createAccount(name) {
      const { lastInsertRowid } = run('INSERT INTO accounts (name, enabled, created_at) VALUES (?, 1, ?)', name, now());
      return store.getAccount(lastInsertRowid);
    },
    updateAccount(id, { name, tone, instructions, enabled, phone = '', whatsapp = '', map_url = '', website = '', assistant_name = '' }) {
      transaction(() => {
        run('UPDATE accounts SET name = ?, tone = ?, instructions = ?, enabled = ?, phone = ?, whatsapp = ?, map_url = ?, website = ?, assistant_name = ? WHERE id = ?',
          name, tone, instructions, enabled ? 1 : 0, phone, whatsapp, map_url, website, assistant_name, id);
        // Switching off cancels waiting replies, so nothing old is sent later.
        if (!enabled) run('UPDATE conversations SET due_at = NULL WHERE account_id = ?', id);
      });
      return store.getAccount(id);
    },
    // Ids can be used again, so nothing that belongs to the old account may stay behind.
    deleteAccount: (id) => transaction(() => {
      run('DELETE FROM sessions WHERE account_id = ?', id);
      run('DELETE FROM secrets WHERE name = ?', `ai:${id}`);
      return run('DELETE FROM accounts WHERE id = ?', id).changes > 0;
    }),
    accountPasswords: () => all('SELECT id, password_hash AS hash FROM accounts WHERE password_hash IS NOT NULL ORDER BY id'),
    // Everyone who logged in with the old password is logged out.
    setAccountPassword: (id, hash) => transaction(() => {
      run('UPDATE accounts SET password_hash = ? WHERE id = ?', hash, id);
      run('DELETE FROM sessions WHERE account_id = ?', id);
    }),

    // Documents
    listDocuments: (accountId) => all(
      'SELECT id, name, kind, length(text) AS size, updated_at FROM documents WHERE account_id = ? ORDER BY name', accountId),
    documentTexts: (accountId) => all('SELECT id, name, kind, text FROM documents WHERE account_id = ? ORDER BY id', accountId),
    getDocument: (accountId, id) => get('SELECT * FROM documents WHERE account_id = ? AND id = ?', accountId, id),
    // A document with the same name is replaced, unless both should be kept.
    saveDocument(accountId, wanted, text, { kind = 'file', keep = false } = {}) {
      return transaction(() => {
        const find = (name) => get('SELECT id FROM documents WHERE account_id = ? AND name = ?', accountId, name);
        let name = wanted;
        for (let n = 2; keep && find(name); n++) name = wanted.replace(/(\.\w{1,5})?$/, (ending) => ` (${n})${ending}`);
        const existing = find(name);
        if (existing) {
          run('UPDATE documents SET text = ?, updated_at = ? WHERE id = ?', text, now(), existing.id);
          return { id: existing.id, name, replaced: true };
        }
        const { lastInsertRowid } = run(
          'INSERT INTO documents (account_id, name, text, kind, updated_at) VALUES (?, ?, ?, ?, ?)', accountId, name, text, kind, now());
        return { id: Number(lastInsertRowid), name, replaced: false };
      });
    },
    deleteDocument: (accountId, id) =>
      run('DELETE FROM documents WHERE account_id = ? AND id = ?', accountId, id).changes > 0,

    // Facebook and Instagram connections
    listConnections: (accountId) => all(
      'SELECT platform, external_id, name, token_updated_at, error FROM connections WHERE account_id = ?', accountId),
    getConnection: (accountId, platform) => withToken(
      get('SELECT * FROM connections WHERE account_id = ? AND platform = ?', accountId, platform)),
    findConnection: (platform, externalId) => withToken(
      get('SELECT * FROM connections WHERE platform = ? AND external_id = ?', platform, externalId)),
    saveConnection(accountId, { platform, externalId, name, token }) {
      const owner = get('SELECT account_id FROM connections WHERE platform = ? AND external_id = ?', platform, externalId);
      if (owner && owner.account_id !== accountId) {
        throw Object.assign(new Error('This page is already connected to another account.'), { status: 409 });
      }
      transaction(() => {
        run('DELETE FROM connections WHERE account_id = ? AND platform = ?', accountId, platform);
        run(`INSERT INTO connections (account_id, platform, external_id, name, token, token_updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`, accountId, platform, externalId, name, encrypt(token, encryptionKey), now());
      });
    },
    setConnectionError: (id, error) => run('UPDATE connections SET error = ? WHERE id = ?', error, id),
    deleteConnection: (accountId, platform) =>
      run('DELETE FROM connections WHERE account_id = ? AND platform = ?', accountId, platform).changes > 0,

    // Conversations
    listConversations: (accountId, flaggedOnly) => all(`
      SELECT c.*, (SELECT text FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS preview
      FROM conversations c WHERE c.account_id = ? ${flaggedOnly ? 'AND c.flag IS NOT NULL' : ''}
      ORDER BY c.updated_at DESC LIMIT 200`, accountId),
    getConversation: (accountId, id) => get('SELECT * FROM conversations WHERE account_id = ? AND id = ?', accountId, id),
    // Removes the chat and its messages for good, for a customer who asks for their data to be deleted.
    deleteConversation: (accountId, id) => run('DELETE FROM conversations WHERE account_id = ? AND id = ?', accountId, id).changes > 0,
    conversationById: (id) => get('SELECT * FROM conversations WHERE id = ?', id),
    messages: (conversationId, limit = 100) => all(`
      SELECT * FROM (SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT ?)
      ORDER BY created_at, id`, conversationId, limit).map((m) => ({ ...m, sources: JSON.parse(m.sources), buttons: JSON.parse(m.buttons) })),
    // Days are counted in the viewer's own time zone. Offset is in minutes, 330 for India.
    listDays: (accountId, offset) => all(`
      SELECT date(m.created_at / 1000 + ? * 60, 'unixepoch') AS day, count(DISTINCT c.id) AS customers,
        sum(m.author = 'customer') AS received, sum(m.author = 'ai' AND m.status = 'done') AS assistant, sum(m.author = 'human' AND m.status = 'done') AS team
      FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.account_id = ? GROUP BY day ORDER BY day DESC LIMIT 90`, offset, accountId),
    dayMessages: (accountId, day, offset) => all(`
      SELECT m.*, c.customer_name, c.platform FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.account_id = ? AND m.created_at >= unixepoch(?) * 1000 - ? * 60000 AND m.created_at < (unixepoch(?) + 86400) * 1000 - ? * 60000
      ORDER BY m.conversation_id, m.created_at, m.id LIMIT 2000`, accountId, day, offset, day, offset)
      .map((m) => ({ ...m, sources: JSON.parse(m.sources), buttons: JSON.parse(m.buttons) })),
    openConversation(accountId, platform, customerId) {
      run(`INSERT INTO conversations (account_id, platform, customer_id, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT DO NOTHING`, accountId, platform, customerId, now());
      return get('SELECT * FROM conversations WHERE account_id = ? AND platform = ? AND customer_id = ?',
        accountId, platform, customerId);
    },
    setCustomerName: (id, name) => run('UPDATE conversations SET customer_name = ? WHERE id = ?', name, id),

    // Returns false when Meta delivers the same message again.
    addCustomerMessage(conversation, { mid, text, at, dueAt }) {
      return transaction(() => {
        if (!run('INSERT INTO meta_ids VALUES (?, ?) ON CONFLICT DO NOTHING', conversation.id, mid).changes) return false;
        run(`INSERT INTO messages (conversation_id, author, text, created_at) VALUES (?, 'customer', ?, ?)`,
          conversation.id, text, at);
        run(`UPDATE conversations SET last_customer_at = max(coalesce(last_customer_at, 0), ?), updated_at = ?,
             attempts = 0, due_at = CASE WHEN mode = 'ai' THEN ? WHEN ? IS NULL THEN NULL ELSE max(paused_until, ?) END WHERE id = ?`,
          at, now(), dueAt, dueAt, dueAt, conversation.id);
        return true;
      });
    },
    // A reply typed in the Facebook or Instagram app. Echoes of our own sends return false.
    addEcho(conversation, { mid, text, at, body = text }) {
      return transaction(() => {
        if (get('SELECT 1 FROM meta_ids WHERE conversation_id = ? AND mid = ?', conversation.id, mid)) return false;
        run('INSERT INTO meta_ids VALUES (?, ?)', conversation.id, mid);
        // Our own message can come back before Meta has told us its id, or on Instagram under a different id.
        const typed = body.trim();
        const ours = all(`SELECT text, status, buttons FROM messages
          WHERE conversation_id = ? AND author != 'customer' AND created_at > ?`, conversation.id, now() - 10 * 60_000);
        const same = (m) => {
          if (!typed) return text === '[template]' && m.buttons !== '[]'; // Buttons come back without text.
          if (typed === m.text.trim()) return true;
          // Links can be added to the text we sent, and a long message comes back in pieces.
          const sure = m.status === 'sending' || Math.min(typed.length, m.text.length) >= 40;
          return sure && (typed.includes(m.text) || m.text.includes(typed));
        };
        if (ours.some(same)) return false;
        run(`INSERT INTO messages (conversation_id, author, text, created_at) VALUES (?, 'human', ?, ?)`,
          conversation.id, text, at);
        // Meta's own instant replies look the same as a person's, except that nobody types that fast.
        const { last_customer_at: asked } = get('SELECT last_customer_at FROM conversations WHERE id = ?', conversation.id);
        const wait = at - asked;
        const instant = asked && wait >= 0 && wait < (typed.length >= 40 ? 10_000 : 3_000);
        if (instant || (!typed && text === '[template]')) return true; // Button messages are never typed by hand.
        run(`UPDATE conversations SET mode = 'human', due_at = NULL, paused_until = ?, updated_at = ? WHERE id = ?`,
          now() + PAUSE, now(), conversation.id);
        return true;
      });
    },
    setMode(accountId, id, mode) {
      return run(`UPDATE conversations SET mode = ?, due_at = NULL, paused_until = NULL, attempts = 0,
        flag = CASE WHEN ? = 'ai' THEN NULL ELSE flag END,
        introduced = CASE WHEN ? = 'ai' THEN 0 ELSE introduced END
        WHERE account_id = ? AND id = ?`, mode, mode, mode, accountId, id).changes > 0;
    },
    setFlag: (id, reason) => run('UPDATE conversations SET flag = ?, updated_at = ? WHERE id = ?', reason, now(), id),
    clearFlag: (accountId, id) =>
      run('UPDATE conversations SET flag = NULL WHERE account_id = ? AND id = ?', accountId, id).changes > 0,

    // Work queue
    // Taken chats become due again later, in case whoever took them stops halfway.
    takeDue(limit, busy = []) {
      return transaction(() => {
        const due = all(`SELECT c.* FROM conversations c JOIN accounts a ON a.id = c.account_id
          WHERE c.due_at <= ? AND (c.mode = 'ai' OR c.paused_until <= ?) AND a.enabled = 1 ORDER BY c.due_at LIMIT 50`, now(), now())
          .filter((c) => !busy.includes(c.id)).slice(0, limit);
        for (const c of due) run(`UPDATE conversations SET mode = 'ai', paused_until = NULL, due_at = ? WHERE id = ?`, now() + TAKEN_FOR, c.id);
        return due;
      });
    },
    nextDue: () => get(`SELECT min(c.due_at) AS at FROM conversations c JOIN accounts a ON a.id = c.account_id
      WHERE (c.mode = 'ai' OR c.paused_until IS NOT NULL) AND a.enabled = 1`).at,
    retryLater: (id, dueAt) => run(
      'UPDATE conversations SET due_at = ?, attempts = attempts + 1 WHERE id = ? AND due_at IS NOT NULL', dueAt, id),
    stopReplying: (id, reason) => run(
      'UPDATE conversations SET due_at = NULL, flag = ?, updated_at = ? WHERE id = ?', reason, now(), id),
    aiRepliesSince: (id, since) => get(
      `SELECT count(*) AS n FROM messages WHERE conversation_id = ? AND author = 'ai' AND created_at > ?`, id, since).n,
    lastCustomerMessageId: (id) => get(
      `SELECT max(id) AS id FROM messages WHERE conversation_id = ? AND author = 'customer'`, id).id,

    // Claims the right to send one AI reply. Returns null if the owner took over, the agent was
    // switched off, or the customer wrote again while the reply was being prepared.
    claimAiReply(conversation, { text, sources, buttons = [], seenMessageId }) {
      return transaction(() => {
        const current = get(`SELECT c.mode, c.due_at, a.enabled FROM conversations c
          JOIN accounts a ON a.id = c.account_id WHERE c.id = ?`, conversation.id);
        if (!current || current.mode !== 'ai' || !current.enabled || current.due_at === null) return null;
        if (store.lastCustomerMessageId(conversation.id) !== seenMessageId) return null;
        run('UPDATE conversations SET due_at = NULL WHERE id = ?', conversation.id);
        return Number(run(`INSERT INTO messages (conversation_id, author, text, status, sources, buttons, created_at)
          VALUES (?, 'ai', ?, 'sending', ?, ?, ?)`, conversation.id, text, JSON.stringify(sources), JSON.stringify(buttons), now()).lastInsertRowid);
      });
    },
    addHumanReply(conversation, text) {
      return transaction(() => {
        run(`UPDATE conversations SET mode = 'human', due_at = NULL, paused_until = ? WHERE id = ?`, now() + PAUSE, conversation.id);
        return Number(run(`INSERT INTO messages (conversation_id, author, text, status, created_at)
          VALUES (?, 'human', ?, 'sending', ?)`, conversation.id, text, now()).lastInsertRowid);
      });
    },
    recordMid: (conversationId, mid) => run('INSERT INTO meta_ids VALUES (?, ?) ON CONFLICT DO NOTHING', conversationId, mid),
    finishMessage(id, conversationId, status) {
      run('UPDATE messages SET status = ? WHERE id = ?', status, id);
      if (status === 'done') run('UPDATE conversations SET introduced = 1, attempts = 0 WHERE id = ?', conversationId);
      touch(conversationId);
    },
    // After a crash we cannot know whether a half-sent message arrived, so a person checks it.
    flagInterruptedSends(before = now() + 1) {
      transaction(() => {
        run(`UPDATE conversations SET flag = 'Sending a reply was interrupted. Please check it arrived.'
             WHERE id IN (SELECT conversation_id FROM messages WHERE status = 'sending' AND created_at < ?)`, before);
        run(`UPDATE messages SET status = 'failed' WHERE status = 'sending' AND created_at < ?`, before);
      });
    },

    // Portal-wide secrets, such as the AI key
    getSecret(name) {
      const row = get('SELECT value FROM secrets WHERE name = ?', name);
      return row && decrypt(row.value, encryptionKey);
    },
    deleteSecret: (name) => run('DELETE FROM secrets WHERE name = ?', name),
    setSecret: (name, value) => run(
      'INSERT INTO secrets VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value', name, encrypt(value, encryptionKey)),

    // Pieces of a file that is still being uploaded
    savePart: (key, data) => { parts.set(key, data); },
    takeParts: (keys) => keys.map((key) => { const part = parts.get(key); parts.delete(key); return part; }),

    // Wrong passwords
    loginFailures: (ip, since) => get('SELECT count(*) AS n FROM login_failures WHERE ip = ? AND at > ?', ip, since).n,
    addLoginFailure(ip, since) {
      run('DELETE FROM login_failures WHERE at <= ?', since);
      run('INSERT INTO login_failures VALUES (?, ?)', ip, now());
    },
    clearLoginFailures: (ip) => run('DELETE FROM login_failures WHERE ip = ?', ip),

    // Portal sessions
    addSession: (hash, expiresAt, accountId = null) => {
      run('DELETE FROM sessions WHERE expires_at < ?', now());
      run('INSERT INTO sessions (token_hash, expires_at, account_id) VALUES (?, ?, ?)', hash, expiresAt, accountId);
    },
    getSession: (hash) => get('SELECT account_id FROM sessions WHERE token_hash = ? AND expires_at > ?', hash, now()),
    deleteSession: (hash) => run('DELETE FROM sessions WHERE token_hash = ?', hash),
  };
  return store;
}
