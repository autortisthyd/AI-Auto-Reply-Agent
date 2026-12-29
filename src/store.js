import { encrypt, decrypt } from './secrets.js';

// After someone on the team replies, the assistant leaves that chat to them for this long.
const BLOCKED_FOR = 24 * 60 * 60_000;
const PAUSE = 3 * 60_000;
const TAKEN_FOR = 90_000;
const DAY = 24 * 60 * 60_000;
// How a comment is shown in the chat that its private message opened.
const COMMENTED = 'Commented on your post: ';
// An Indian mobile number, as people type it.
const MOBILE = /(?<!\d)(?:\+?91[\s-]*|0)?([6-9]\d{4})[\s-]?(\d{5})(?!\d)/g;
const SWITCHED_OFF = 'Replies were switched off.';
// The main switch and the one of that platform, for a query that joins accounts as a.
const ON = (platform) => `(a.enabled = 1 AND CASE ${platform} WHEN 'facebook' THEN a.facebook_from ELSE a.instagram_from END IS NOT NULL)`;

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

  const cancelReviews = (accountId) => run(
    `UPDATE reviews SET status = 'done', due_at = NULL WHERE account_id = ? AND status = 'waiting'`, accountId);
  const cancelComments = (accountId, platform = null) => run(
    `UPDATE comments SET status = 'done', due_at = NULL, problem = ?
     WHERE account_id = ? AND status IN ('waiting', 'public') AND platform = coalesce(?, platform)`, SWITCHED_OFF, accountId, platform);

  // Keeps a mobile number the customer typed, unless it is the shop's own, and asks the team to call.
  function noteMobile(chat, text, at) {
    const { phone, whatsapp } = store.getAccount(chat.account_id);
    const number = [...text.matchAll(MOBILE)].map((m) => m[1] + m[2]).findLast((n) => !`${phone} ${whatsapp}`.includes(n));
    if (!number || get('SELECT 1 FROM conversations WHERE id = ? AND mobile = ?', chat.id, `+91${number}`)) return;
    run(`UPDATE conversations SET mobile = ?, mobile_at = ?, flag = coalesce(flag, 'This customer shared their mobile number. Please call them.') WHERE id = ?`, `+91${number}`, at, chat.id);
  }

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
      const { lastInsertRowid } = run('INSERT INTO accounts (name, enabled, booking_text, created_at) VALUES (?, 1, ?, ?)', name, 'Hi, I need an appointment.', now());
      return store.getAccount(lastInsertRowid);
    },
    updateAccount(id, { name, tone, instructions, enabled, phone = '', whatsapp = '', map_url = '', website = '', assistant_name = '', booking_text = null }) {
      transaction(() => {
        // Comments made while it was off stay unanswered, like messages.
        if (enabled) run('UPDATE accounts SET google_from = ? WHERE id = ? AND enabled = 0 AND google_from IS NOT NULL', now(), id);
        if (enabled) run('UPDATE accounts SET comments_since = ? WHERE id = ? AND enabled = 0 AND comments_since IS NOT NULL', now(), id);
        run('UPDATE accounts SET name = ?, tone = ?, instructions = ?, enabled = ?, phone = ?, whatsapp = ?, map_url = ?, website = ?, assistant_name = ?, booking_text = coalesce(?, booking_text) WHERE id = ?',
          name, tone, instructions, enabled ? 1 : 0, phone, whatsapp, map_url, website, assistant_name, booking_text, id);
        // Switching off cancels waiting replies, so nothing old is sent later.
        if (!enabled) {
          cancelReviews(id);
          run('UPDATE conversations SET due_at = NULL WHERE account_id = ?', id);
          cancelComments(id);
        }
      });
      return store.getAccount(id);
    },
    // Answers on one platform only, below the main switch.
    isOn(accountId, platform) {
      const account = store.getAccount(accountId);
      return Boolean(account.enabled) && account[`${platform}_from`] !== null;
    },
    setPlatform(accountId, platform, on) {
      const column = { facebook: 'facebook_from', instagram: 'instagram_from', google: 'google_from' }[platform];
      transaction(() => {
        if (on) { run(`UPDATE accounts SET ${column} = ? WHERE id = ? AND ${column} IS NULL`, now(), accountId); return; }
        run(`UPDATE accounts SET ${column} = NULL WHERE id = ?`, accountId);
        run('UPDATE conversations SET due_at = NULL WHERE account_id = ? AND platform = ?', accountId, platform);
        if (platform === 'google') cancelReviews(accountId);
        else cancelComments(accountId, platform);
      });
      return store.getAccount(accountId);
    },
    // Ids can be used again, so nothing that belongs to the old account may stay behind.
    deleteAccount: (id) => transaction(() => {
      run('DELETE FROM sessions WHERE account_id = ?', id);
      run('DELETE FROM secrets WHERE name IN (?, ?, ?)', `ai:${id}`, `google:${id}`, `sheet:${id}`);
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
    // With a day, only the chats in which something was said on it.
    listConversations: (accountId, flaggedOnly, { start = 0, end = Number.MAX_SAFE_INTEGER } = {}) => all(`
      SELECT c.*, (SELECT text FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS preview
      FROM conversations c WHERE c.account_id = ? ${flaggedOnly ? 'AND c.flag IS NOT NULL' : ''}
        AND (? = 0 OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.created_at >= ? AND m.created_at < ?))
      ORDER BY c.updated_at DESC LIMIT 200`, accountId, start, start, end),
    // A period is day, week, month or one date, in the viewer's own time zone.
    range(offset, period) {
      if (/^\d/.test(period)) {
        const start = Date.parse(`${period}T00:00:00Z`) - offset * 60_000;
        return { start, end: start + DAY };
      }
      const midnight = Math.floor((now() + offset * 60_000) / DAY) * DAY - offset * 60_000;
      return { start: midnight - { day: 0, week: 6, month: 29 }[period] * DAY, end: Number.MAX_SAFE_INTEGER };
    },
    counts: (accountId, { start, end }) => ({ ...get(`SELECT
      (SELECT count(*) FROM comments WHERE account_id = :account AND text != '' AND created_at >= :start AND created_at < :end) AS comments,
      (SELECT count(*) FROM reviews WHERE account_id = :account AND created_at >= :start AND created_at < :end) AS reviews,
      count(CASE WHEN m.author = 'customer' AND m.text NOT LIKE '${COMMENTED}%' THEN 1 END) AS messages,
      count(CASE WHEN m.author = 'ai' AND m.status = 'done' THEN 1 END)
        + (SELECT count(*) FROM reviews WHERE account_id = :account AND status = 'done' AND reply_text IS NOT NULL AND received_at >= :start AND received_at < :end) AS replies
      FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.account_id = :account AND m.created_at >= :start AND m.created_at < :end`, { account: accountId, start, end }) }),
    getConversation: (accountId, id) => get('SELECT * FROM conversations WHERE account_id = ? AND id = ?', accountId, id),
    // Removes the chat and its messages for good, for a customer who asks for their data to be deleted.
    // Their comments are emptied but still known by number, so they are not answered a second time.
    deleteConversation: (accountId, id) => transaction(() => {
      run(`UPDATE comments SET text = '', customer_name = NULL, customer_id = NULL, private_text = NULL, public_draft = NULL, status = 'done', due_at = NULL
           WHERE account_id = ? AND (platform, customer_id) IN (SELECT platform, customer_id FROM conversations WHERE id = ?)`, accountId, id);
      return run('DELETE FROM conversations WHERE account_id = ? AND id = ?', accountId, id).changes > 0;
    }),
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
    // How many replies went out today and in the last 7 and 30 days, and the replies themselves.
    // One is complicated when it needed the team or could not be delivered.
    dashboard(accountId, offset, period, only) {
      const replies = `(SELECT *, coalesce(needs_person, problem IS NOT NULL) AS complicated FROM (
        SELECT m.id, 'chat' AS source, NULL AS stars, m.needs_person, c.id AS conversation_id, c.platform, c.customer_name, m.text, m.created_at,
          CASE WHEN m.status = 'failed' THEN coalesce(m.problem, 'This reply may not have arrived.') ELSE m.problem END AS problem,
          (SELECT q.text FROM messages q WHERE q.conversation_id = c.id AND q.author = 'customer' AND q.id < m.id ORDER BY q.id DESC LIMIT 1) AS question
        FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.account_id = :account AND m.author = 'ai' AND m.status != 'sending' AND NOT m.hidden AND m.created_at >= :start AND m.created_at < :end
        UNION ALL
        SELECT id, 'comment', NULL, needs_person, NULL, platform, customer_name, coalesce(public_text, 'No reply was posted.'), received_at, problem, text
        FROM comments WHERE account_id = :account AND status = 'done' AND problem IS NOT NULL AND problem != '${SWITCHED_OFF}' AND text != '' AND NOT hidden
          AND received_at >= :start AND received_at < :end
        UNION ALL
        SELECT id, 'review', stars, needs_person, NULL, 'google', customer_name, coalesce(reply_text, 'No reply was posted.'), received_at, problem, text
        FROM reviews WHERE account_id = :account AND status = 'done' AND (reply_text IS NOT NULL OR problem IS NOT NULL) AND NOT hidden
          AND received_at >= :start AND received_at < :end))`;
      const totals = {};
      for (const name of ['day', 'week', 'month']) {
        totals[name] = { ...get(`SELECT count(*) AS replies, coalesce(sum(complicated), 0) AS complicated FROM ${replies}`, { account: accountId, ...store.range(offset, name) }) };
      }
      const which = { complicated: 'WHERE complicated', good: 'WHERE NOT complicated' }[only] ?? '';
      const range = store.range(offset, period);
      const rows = all(`SELECT * FROM ${replies} ${which} ORDER BY created_at DESC, id DESC LIMIT 200`, { account: accountId, ...range });
      return {
        totals,
        counts: store.counts(accountId, range),
        contacts: store.contacts(accountId),
        replies: rows.map((r) => {
          const commented = Boolean(r.question?.startsWith(COMMENTED));
          return { ...r, question: commented ? r.question.slice(COMMENTED.length) : r.question, kind: r.source === 'review' ? 'review' : commented || r.source === 'comment' ? 'comment' : 'message' };
        }),
      };
    },
    // Customers who shared a mobile number, the newest first. The profile name is shown until they give their own.
    contacts: (accountId) => all(`SELECT id, platform, coalesce(given_name, customer_name) AS name, mobile, mobile_at, service
      FROM conversations WHERE account_id = ? AND mobile IS NOT NULL ORDER BY mobile_at DESC, id DESC LIMIT 1000`, accountId),
    // Marks a reply as needing a person or as handled. Its chat shows the same in the inbox.
    setNeedsPerson: (accountId, { id, source }, needs) => transaction(() => {
      const table = { comment: 'comments', review: 'reviews' }[source];
      if (table) return run(`UPDATE ${table} SET needs_person = ? WHERE id = ? AND account_id = ?`, Number(needs), id, accountId).changes > 0;
      const chat = get(`SELECT c.id, c.flag FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE m.id = ? AND m.author = 'ai' AND c.account_id = ?`, id, accountId);
      if (!chat) return false;
      run('UPDATE messages SET needs_person = ? WHERE id = ?', Number(needs), id);
      run('UPDATE conversations SET flag = ? WHERE id = ?', needs ? chat.flag ?? 'Marked on the Dashboard as needing a person.' : null, chat.id);
      return true;
    }),
    // Takes entries off the dashboard. The chats themselves stay in the inbox and the history.
    hideReplies: (accountId, entries) => transaction(() => entries.reduce((hidden, { id, source }) => hidden + (source !== 'chat'
      ? run(`UPDATE ${source === 'review' ? 'reviews' : 'comments'} SET hidden = 1 WHERE id = ? AND account_id = ?`, id, accountId)
      : run('UPDATE messages SET hidden = 1 WHERE id = ? AND conversation_id IN (SELECT id FROM conversations WHERE account_id = ?)', id, accountId)
    ).changes, 0)),
    openConversation(accountId, platform, customerId) {
      run(`INSERT INTO conversations (account_id, platform, customer_id, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT DO NOTHING`, accountId, platform, customerId, now());
      return get('SELECT * FROM conversations WHERE account_id = ? AND platform = ? AND customer_id = ?',
        accountId, platform, customerId);
    },
    findConversation: (accountId, platform, customerId) => get(
      'SELECT * FROM conversations WHERE account_id = ? AND platform = ? AND customer_id = ?', accountId, platform, customerId),
    // New or changed ones that the Google Sheet does not have yet.
    sheetRows: (accountId) => all(`SELECT * FROM (SELECT id, platform, coalesce(given_name, customer_name) AS name, mobile, mobile_at, service, sheet_sent,
        mobile || '|' || coalesce(given_name, customer_name, '') || '|' || coalesce(service, '') AS now_is FROM conversations WHERE account_id = ? AND mobile IS NOT NULL)
      WHERE sheet_sent IS NOT now_is ORDER BY mobile_at, id LIMIT 50`, accountId),
    sheetSent: (rows) => transaction(() => rows.forEach((r) => run('UPDATE conversations SET sheet_sent = ? WHERE id = ?', r.now_is, r.id))),
    sheetForget: (accountId) => run('UPDATE conversations SET sheet_sent = NULL WHERE account_id = ?', accountId),
    setService: (id, service) => run('UPDATE conversations SET service = ? WHERE id = ?', service, id),
    setGivenName: (id, name) => run('UPDATE conversations SET given_name = ? WHERE id = ?', name, id),
    setCustomerName: (id, name) => run('UPDATE conversations SET customer_name = ? WHERE id = ?', name, id),

    // Returns false when Meta delivers the same message again.
    addCustomerMessage(conversation, { mid, text, at, dueAt }) {
      return transaction(() => {
        if (!run('INSERT INTO meta_ids VALUES (?, ?) ON CONFLICT DO NOTHING', conversation.id, mid).changes) return false;
        run(`INSERT INTO messages (conversation_id, author, text, created_at) VALUES (?, 'customer', ?, ?)`,
          conversation.id, text, at);
        run(`UPDATE conversations SET last_customer_at = max(coalesce(last_customer_at, 0), ?), updated_at = ?,
             attempts = 0, due_at = CASE WHEN blocked_until > ? THEN NULL WHEN mode = 'ai' THEN ? WHEN ? IS NULL THEN NULL ELSE max(paused_until, ?) END WHERE id = ?`,
          at, now(), now(), dueAt, dueAt, dueAt, conversation.id);
        noteMobile(conversation, text, at);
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
          WHERE conversation_id = ? AND author != 'customer' AND created_at > ?
          UNION ALL SELECT private_text, status, private_buttons FROM comments
          WHERE account_id = ? AND platform = ? AND status = 'sending'`,
        conversation.id, now() - 10 * 60_000, conversation.account_id, conversation.platform);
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
        // Missed messages can arrive late and out of order, so the time is counted from the question before it.
        const { asked } = get(`SELECT max(created_at) AS asked FROM messages
          WHERE conversation_id = ? AND author = 'customer' AND created_at <= ?`, conversation.id, at);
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
        introduced = CASE WHEN ? = 'ai' THEN 0 ELSE introduced END,
        blocked_until = CASE WHEN ? = 'ai' THEN NULL ELSE blocked_until END
        WHERE account_id = ? AND id = ?`, mode, mode, mode, mode, accountId, id).changes > 0;
    },
    // After abusive or too many messages the customer is left alone for a day. A person can end that earlier.
    block: (id) => run('UPDATE conversations SET blocked_until = ?, due_at = NULL WHERE id = ?', now() + BLOCKED_FOR, id),
    unblock: (id) => run('UPDATE conversations SET blocked_until = NULL WHERE id = ?', id),
    isBlocked: (accountId, platform, customerId) => Boolean(get(`SELECT 1 FROM conversations
      WHERE account_id = ? AND platform = ? AND customer_id = ? AND blocked_until > ?`, accountId, platform, customerId, now())),
    setFlag: (id, reason) => run('UPDATE conversations SET flag = ?, updated_at = ? WHERE id = ?', reason, now(), id),
    clearFlag: (accountId, id) =>
      run('UPDATE conversations SET flag = NULL WHERE account_id = ? AND id = ?', accountId, id).changes > 0,

    // Work queue
    // Taken chats become due again later, in case whoever took them stops halfway.
    takeDue(limit, busy = []) {
      return transaction(() => {
        const due = all(`SELECT c.* FROM conversations c JOIN accounts a ON a.id = c.account_id
          WHERE c.due_at <= ? AND (c.mode = 'ai' OR c.paused_until <= ?) AND ${ON('c.platform')} ORDER BY c.due_at LIMIT 50`, now(), now())
          .filter((c) => !busy.includes(c.id)).slice(0, limit);
        for (const c of due) run(`UPDATE conversations SET mode = 'ai', paused_until = NULL, due_at = ? WHERE id = ?`, now() + TAKEN_FOR, c.id);
        return due;
      });
    },
    nextDue: () => get(`SELECT min(at) AS at FROM (
      SELECT min(c.due_at) AS at FROM conversations c JOIN accounts a ON a.id = c.account_id
      WHERE (c.mode = 'ai' OR c.paused_until IS NOT NULL) AND ${ON('c.platform')}
      UNION ALL SELECT min(due_at) FROM comments WHERE status IN ('waiting', 'public')
      UNION ALL SELECT min(due_at) FROM reviews WHERE status = 'waiting')`).at,
    retryLater: (id, dueAt) => run(
      'UPDATE conversations SET due_at = ?, attempts = attempts + 1 WHERE id = ? AND due_at IS NOT NULL', dueAt, id),
    stopReplying: (id, reason) => run(
      'UPDATE conversations SET due_at = NULL, flag = ?, updated_at = ? WHERE id = ?', reason, now(), id),
    // Counted afresh after the message that said the team will reply, so a chat that is allowed again is not stopped at once.
    aiRepliesSince: (id, since, stopped) => get(`SELECT count(*) AS n FROM messages WHERE conversation_id = ? AND author = 'ai' AND created_at > ?
      AND id > coalesce((SELECT max(id) FROM messages WHERE conversation_id = ? AND problem = ?), 0)`, id, since, id, stopped).n,
    // How many of the latest replies in a row were to questions that had nothing to do with the business.
    offTopicInARow: (id, since) => get(`SELECT count(*) AS n FROM messages WHERE conversation_id = ? AND author = 'ai' AND created_at > ?
      AND id > coalesce((SELECT max(id) FROM messages WHERE conversation_id = ? AND author = 'ai' AND NOT off_topic), 0)`, id, since, id).n,
    lastCustomerMessageId: (id) => get(
      `SELECT max(id) AS id FROM messages WHERE conversation_id = ? AND author = 'customer'`, id).id,

    // Claims the right to send one AI reply. Returns null if the owner took over, the agent was
    // switched off, or the customer wrote again while the reply was being prepared.
    claimAiReply(conversation, { text, sources, buttons = [], seenMessageId, problem = null, offTopic = false }) {
      return transaction(() => {
        const current = get(`SELECT c.mode, c.due_at, ${ON('c.platform')} AS enabled FROM conversations c
          JOIN accounts a ON a.id = c.account_id WHERE c.id = ?`, conversation.id);
        if (!current || current.mode !== 'ai' || !current.enabled || current.due_at === null) return null;
        if (store.lastCustomerMessageId(conversation.id) !== seenMessageId) return null;
        run('UPDATE conversations SET due_at = NULL WHERE id = ?', conversation.id);
        return Number(run(`INSERT INTO messages (conversation_id, author, text, status, sources, buttons, problem, off_topic, created_at)
          VALUES (?, 'ai', ?, 'sending', ?, ?, ?, ?, ?)`, conversation.id, text, JSON.stringify(sources), JSON.stringify(buttons), problem, Number(offTopic), now()).lastInsertRowid);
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
        run(`UPDATE comments SET status = 'done', due_at = NULL, problem = 'Sending the private message was interrupted.'
             WHERE status = 'sending' AND due_at < ?`, before + TAKEN_FOR);
      });
    },

    // Comments under posts
    // Google reviews. Only those written after the switch was turned on are answered.
    reviewAccounts: () => all('SELECT id FROM accounts WHERE enabled = 1 AND google_from IS NOT NULL').map(({ id }) => id),
    setGoogleProblem: (accountId, problem) => run(
      'UPDATE accounts SET google_problem = ? WHERE id = ? AND google_problem IS NOT ?', problem, accountId, problem),
    addReviews: (accountId, reviews) => transaction(() => {
      if (!store.isOn(accountId, 'google')) return 0;
      const { google_from: since } = store.getAccount(accountId);
      let added = 0;
      for (const r of reviews) {
        if (r.refused) run(`UPDATE reviews SET problem = 'Google did not accept this reply. Please answer it yourself.' WHERE account_id = ? AND review_id = ?`, accountId, r.name);
        if (r.answered || r.at < since) continue;
        added += Number(run(`INSERT INTO reviews (account_id, review_id, customer_name, stars, text, due_at, created_at, received_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, accountId, r.name, r.customerName ?? null, r.stars, r.text, now(), r.at, now()).changes);
      }
      return added;
    }),
    takeDueReviews: (limit, busy = []) => transaction(() => all(`SELECT id FROM reviews WHERE due_at <= ? AND status = 'waiting'
      ORDER BY row_number() OVER (PARTITION BY account_id ORDER BY due_at, id), due_at LIMIT 50`, now())
      .filter((r) => !busy.includes(r.id)).slice(0, limit).map(({ id }) => {
        run('UPDATE reviews SET due_at = ?, attempts = attempts + 1 WHERE id = ?', now() + TAKEN_FOR, id);
        return get('SELECT * FROM reviews WHERE id = ?', id);
      })),
    setReviewReply: (id, text) => run(`UPDATE reviews SET reply_text = ? WHERE id = ? AND status = 'waiting'`, text, id).changes > 0,
    retryReview: (id, dueAt) => run(`UPDATE reviews SET due_at = ? WHERE id = ? AND status = 'waiting'`, dueAt, id),
    finishReview: (id, problem) => run(`UPDATE reviews SET status = 'done', due_at = NULL, problem = ? WHERE id = ?`, problem, id),
    // Google allows its content to be kept for 30 days. The number stays, so no review is answered twice.
    forgetOldReviews: () => run(`UPDATE reviews SET text = '', customer_name = NULL, reply_text = NULL, problem = NULL, status = 'done', due_at = NULL
      WHERE received_at < ? AND (reply_text IS NOT NULL OR text != '' OR problem IS NOT NULL)`, now() - 30 * DAY),
    setComments(accountId, on) {
      transaction(() => {
        run('UPDATE accounts SET comments_since = ?, comments_problem = NULL WHERE id = ?', on ? now() : null, accountId);
        if (!on) cancelComments(accountId);
      });
      return store.getAccount(accountId);
    },
    setCommentProblem: (accountId, problem) => run(
      'UPDATE accounts SET comments_problem = ? WHERE id = ? AND comments_problem IS NOT ?', problem, accountId, problem),
    commentConnections: (platform) => all(`SELECT x.* FROM connections x JOIN accounts a ON a.id = x.account_id
      WHERE x.platform = ? AND ${ON('x.platform')} AND a.comments_since IS NOT NULL`, platform).map(withToken),
    // Each comment is kept once, however often Meta reports it. Older ones and our own are left alone.
    addComments: (connection, comments) => transaction(() => {
      const account = store.getAccount(connection.account_id);
      if (!store.isOn(account.id, connection.platform) || account.comments_since === null) return 0;
      const since = Math.max(account.comments_since, account[`${connection.platform}_from`]);
      let added = 0;
      for (const c of comments) {
        if (c.at < since || c.customerId === connection.external_id || (c.customerName && c.customerName === connection.name)) continue;
        added += Number(run(`INSERT INTO comments (account_id, platform, comment_id, post_id, customer_id, customer_name, text, due_at, created_at, received_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, connection.account_id, connection.platform, c.commentId, c.postId ?? null,
        c.customerId ?? null, c.customerName ?? null, c.text, now(), c.at, now()).changes);
      }
      return added;
    }),
    getComment: (id) => get('SELECT * FROM comments WHERE id = ?', id),
    listComments: (accountId) => all('SELECT * FROM comments WHERE account_id = ? ORDER BY id DESC LIMIT 20', accountId),
    takeDueComments: (limit, busy = []) => transaction(() => {
      // Businesses take turns, so a busy post of one does not hold up the others.
      const due = all(`SELECT id FROM comments WHERE due_at <= ? AND status IN ('waiting', 'public')
        ORDER BY row_number() OVER (PARTITION BY account_id ORDER BY due_at, id), due_at LIMIT 50`, now())
        .filter((c) => !busy.includes(c.id)).slice(0, limit);
      return due.map(({ id }) => {
        run('UPDATE comments SET due_at = ?, attempts = attempts + 1 WHERE id = ?', now() + TAKEN_FOR, id);
        return store.getComment(id);
      });
    }),
    claimComment: (id, { text, buttons, publicDraft = null }) => run(`UPDATE comments SET status = 'sending', private_text = ?, private_buttons = ?, public_draft = ?, due_at = ?
      WHERE id = ? AND status = 'waiting'`, text, JSON.stringify(buttons), publicDraft, now() + TAKEN_FOR, id).changes > 0,
    retryComment: (id, dueAt) => run(`UPDATE comments SET status = 'waiting', due_at = ? WHERE id = ? AND status IN ('waiting', 'sending')`, dueAt, id),
    // The private message opens a chat, so the comment and the answer are shown there too.
    commentMessaged: (id, { customerId, mid, text, buttons, sources, flag, abusive, service = null }) => transaction(() => {
      run(`UPDATE comments SET status = 'public', messaged = 1, attempts = 0, due_at = ?, customer_id = coalesce(?, customer_id) WHERE id = ?`,
        now() + TAKEN_FOR, customerId ?? null, id);
      const comment = store.getComment(id);
      if (!comment.customer_id) return;
      const chat = store.openConversation(comment.account_id, comment.platform, comment.customer_id);
      if (mid) store.recordMid(chat.id, mid);
      run(`INSERT INTO messages (conversation_id, author, text, created_at) VALUES (?, 'customer', ?, ?)`,
        chat.id, COMMENTED + comment.text, comment.created_at);
      noteMobile(chat, comment.text, comment.created_at);
      run(`INSERT INTO messages (conversation_id, author, text, sources, buttons, problem, created_at) VALUES (?, 'ai', ?, ?, ?, ?, ?)`,
        chat.id, text, JSON.stringify(sources), JSON.stringify(buttons), flag, now());
      run(`UPDATE conversations SET introduced = 1, updated_at = ?, customer_name = coalesce(customer_name, ?), flag = coalesce(?, flag),
           last_customer_at = coalesce(last_customer_at, ?) WHERE id = ?`, now(), comment.customer_name, flag, comment.created_at, chat.id);
      if (service) store.setService(chat.id, service);
      if (abusive) store.block(chat.id);
    }),
    commentNotMessaged: (id, problem) => run(
      `UPDATE comments SET status = 'public', attempts = 0, due_at = ?, problem = ? WHERE id = ?`, now() + TAKEN_FOR, problem, id),
    // Counted by number, so comments answered at the same moment do not miss each other.
    commentsBefore: ({ id, account_id: accountId, platform, customer_id: customerId }, since) => get(`SELECT count(*) AS n FROM comments
      WHERE account_id = ? AND platform = ? AND customer_id = ? AND received_at > ? AND id < ?`, accountId, platform, customerId, since, id).n,
    recentPublicReplies: (accountId) => all(
      'SELECT public_text FROM comments WHERE account_id = ? AND public_text IS NOT NULL ORDER BY id DESC LIMIT 20', accountId).map((c) => c.public_text),
    claimPublicReply: (id, text) => run(
      `UPDATE comments SET status = 'done', due_at = NULL, public_text = ? WHERE id = ? AND status = 'public'`, text, id).changes > 0,
    retryPublicReply: (id, dueAt) => run(`UPDATE comments SET status = 'public', public_text = NULL, due_at = ? WHERE id = ?`, dueAt, id),
    finishComment: (id, problem) => run(`UPDATE comments SET status = 'done', due_at = NULL, problem = ? WHERE id = ?`, problem, id),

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
