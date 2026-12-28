import { BUTTON_TEXT_LIMIT, splitMessage } from './meta.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MAX_ATTEMPTS = 3;
const MAX_REPLIES_PER_HOUR = 30;
// A short pause lets a customer finish a question they send in several messages.
export const REPLY_DELAY = 1_000;

export function createWorker({ store, agent, meta, log = console, now = Date.now, retryDelay = 5_000 }) {
  const active = new Set();

  // Retries only when Meta clearly did not accept the message, so a customer never gets it twice.
  async function sendPiece(connection, customerId, piece, buttons) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await meta.sendText(connection, customerId, piece, buttons);
      } catch (error) {
        if (!error.retry || attempt >= MAX_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, retryDelay / 2 * attempt));
      }
    }
  }

  // Sends every piece of a message. Throws on the first failure.
  async function deliver(connection, conversation, messageId, text, buttons = []) {
    let sent = 0;
    const send = async (piece, withButtons) => {
      const mid = await sendPiece(connection, conversation.customer_id, piece, withButtons);
      if (mid) store.recordMid(conversation.id, mid);
      sent++;
    };
    try {
      const pieces = splitMessage(conversation.platform, text, buttons.length ? BUTTON_TEXT_LIMIT : undefined);
      const last = pieces.pop();
      for (const piece of pieces) await send(piece);
      try {
        await send(last, buttons);
      } catch (error) {
        // If Meta will not take the buttons, the same links go out as plain text.
        if (!buttons.length || error.uncertain || error.retry) throw error;
        const plain = [last, ...buttons.map((b) => `${b.title}: ${b.url ?? b.phone}`)].join('\n');
        for (const piece of splitMessage(conversation.platform, plain)) await send(piece);
      }
      store.finishMessage(messageId, conversation.id, 'done');
      store.setConnectionError(connection.id, null);
    } catch (error) {
      store.finishMessage(messageId, conversation.id, 'failed');
      store.setConnectionError(connection.id, error.message);
      if (sent) error.uncertain = true;
      throw error;
    }
  }

  async function answer(conversation) {
    const { id } = conversation;
    if (now() - conversation.last_customer_at > DAY) {
      return store.stopReplying(id, 'The 24-hour reply window has closed.');
    }
    if (store.aiRepliesSince(id, now() - 60 * MINUTE) >= MAX_REPLIES_PER_HOUR) {
      return store.stopReplying(id, 'Too many automatic replies in one hour. Please check this chat.');
    }
    const connection = store.getConnection(conversation.account_id, conversation.platform);
    if (!connection) return store.stopReplying(id, 'This page is no longer connected.');

    meta.showTyping(connection, conversation.customer_id);
    if (!conversation.customer_name) {
      meta.customerName(connection, conversation.customer_id).then((name) => name && store.setCustomerName(id, name));
    }

    const seenMessageId = store.lastCustomerMessageId(id);
    const history = store.messages(id, 30).filter((m) => m.status !== 'failed');
    while (history.length && history.at(-1).author !== 'customer') history.pop();
    const result = await agent.reply({
      account: store.getAccount(conversation.account_id),
      documents: store.documentTexts(conversation.account_id),
      history,
      introduce: !conversation.introduced,
    });

    const messageId = store.claimAiReply(conversation, { text: result.text, sources: result.sources, buttons: result.buttons, seenMessageId });
    if (messageId === null) return;
    if (result.outcome === 'handover') store.setMode(conversation.account_id, id, 'human');
    if (result.outcome !== 'answered') store.setFlag(id, result.reason || 'A customer needs a reply from your team.');
    try {
      await deliver(connection, conversation, messageId, result.text, result.buttons);
    } catch (error) {
      log.error(`Conversation ${id}: ${error.message}`);
      store.setFlag(id, error.uncertain
        ? 'A reply may not have arrived. Please check this chat.'
        : `A reply could not be sent. ${error.message}`);
    }
  }

  async function handle(conversation) {
    try {
      await answer(conversation);
    } catch (error) {
      log.error(`Conversation ${conversation.id}: ${error.message}`);
      if (conversation.attempts + 1 >= MAX_ATTEMPTS) {
        store.stopReplying(conversation.id, 'The assistant could not write a reply. Please answer this customer.');
      } else {
        store.retryLater(conversation.id, now() + (error.kind === 'limit' ? 30_000 : retryDelay * (conversation.attempts + 1)));
      }
    }
  }

  return {
    // Handles everything due now. Different chats run side by side; one chat never overlaps itself.
    async tick() {
      const due = store.dueConversations().filter((c) => !active.has(c.id)).slice(0, Math.max(0, 10 - active.size));
      due.forEach((c) => active.add(c.id));
      await Promise.all(due.map((c) => handle(c).finally(() => active.delete(c.id))));
    },

    async sendHuman(conversation, text) {
      const connection = store.getConnection(conversation.account_id, conversation.platform);
      if (!connection) throw Object.assign(new Error('This page is not connected.'), { status: 409 });
      if (now() - conversation.last_customer_at > DAY) {
        throw Object.assign(new Error('Meta only allows replies within 24 hours of the customer\'s last message.'), { status: 409 });
      }
      await deliver(connection, conversation, store.addHumanReply(conversation, text), text);
    },

    async refreshTokens() {
      for (const c of store.allConnections()) {
        if (c.platform !== 'instagram' || now() - c.token_updated_at < 7 * DAY) continue;
        try {
          store.updateToken(c.id, await meta.refreshInstagramToken(c.token));
        } catch (error) {
          store.setConnectionError(c.id, error.message);
        }
      }
    },

    start() {
      store.flagInterruptedSends();
      const run = (job) => job().catch((error) => log.error(error));
      run(this.refreshTokens);
      const timers = [setInterval(() => run(this.tick), 500), setInterval(() => run(this.refreshTokens), DAY)];
      return () => timers.forEach(clearInterval);
    },
  };
}
