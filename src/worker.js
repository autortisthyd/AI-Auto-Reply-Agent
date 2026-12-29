import { createCommentReplies } from './comments.js';
import { createReviewReplies } from './reviews.js';
import { contactLinks } from './links.js';
import { BUTTON_TEXT_LIMIT, splitMessage } from './meta.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MAX_ATTEMPTS = 3;
// Stops two robots answering each other for ever, and one person using up the AI's daily limit.
// After that many the customer is told that the team will reply, and gets no automatic replies for a day.
const MAX_REPLIES_PER_HOUR = 10;
const MAX_REPLIES_PER_DAY = 60;
const TOO_MANY = 'Too many messages one after another. This customer gets no automatic replies for 24 hours. Please reply yourself.';
const MAX_OFF_TOPIC = 5; // In a row. The next one gets the shop's contacts instead of another answer.
const OFF_TOPIC = {
  Telugu: (name) => `ఈ ప్రశ్నలు మా సేవలకు సంబంధించినవి కావు.\n\nమా సేవల గురించి ఏదైనా కావాలంటే, దయచేసి ${name} టీమ్‌ను సంప్రదించండి.`,
  Devanagari: (name) => `ये सवाल हमारी सेवाओं से जुड़े नहीं हैं।\n\nहमारी सेवाओं के लिए कृपया ${name} टीम से संपर्क करें।`,
  Kannada: (name) => `ಈ ಪ್ರಶ್ನೆಗಳು ನಮ್ಮ ಸೇವೆಗಳಿಗೆ ಸಂಬಂಧಿಸಿಲ್ಲ.\n\nನಮ್ಮ ಸೇವೆಗಳಿಗಾಗಿ ದಯವಿಟ್ಟು ${name} ಟೀಮ್ ಅನ್ನು ಸಂಪರ್ಕಿಸಿ.`,
  English: (name) => `These questions are not about our services.\n\nIf you need any of our services, please contact the ${name} team.`,
};
// The fixed words in the customer's own letters.
const inTheirLetters = (words, text) => words[Object.keys(words).find((name) => name !== 'English' && new RegExp(`\\p{Script=${name}}`, 'u').test(text)) ?? 'English'];
const TEAM = {
  Telugu: ['మీ మెసేజ్‌లకు ధన్యవాదాలు. మా టీమ్ త్వరలో మీకు రిప్లై ఇస్తుంది.', 'మమ్మల్ని ఇక్కడ కూడా సంప్రదించవచ్చు:'],
  Devanagari: ['आपके मैसेज के लिए धन्यवाद। हमारी टीम जल्द ही आपको जवाब देगी।', 'आप हमसे यहाँ भी संपर्क कर सकते हैं:'],
  Kannada: ['ನಿಮ್ಮ ಮೆಸೇಜ್‌ಗಳಿಗೆ ಧನ್ಯವಾದಗಳು. ನಮ್ಮ ಟೀಮ್ ಶೀಘ್ರದಲ್ಲೇ ನಿಮಗೆ ಉತ್ತರಿಸುತ್ತದೆ.', 'ನೀವು ಇಲ್ಲಿಯೂ ನಮ್ಮನ್ನು ಸಂಪರ್ಕಿಸಬಹುದು:'],
  English: ['Thank you for your messages. Our team will reply to you shortly.', 'You can also reach us here:'],
};
// A short pause lets a customer finish a question they send in several messages.
export const REPLY_DELAY = 1_000;

export function createWorker({ store, agent, meta, google, sheets, log = console, now = Date.now, retryDelay = 5_000 }) {
  const active = new Set();
  const activeComments = new Set();
  const activeReviews = new Set();
  const reviews = createReviewReplies({ store, agent, google, log, now });
  const comments = createCommentReplies({ store, agent, meta, log, now });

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
    const mids = [];
    let sent = 0;
    const finish = (status, problem) => store.run((s) => {
      for (const mid of mids) s.recordMid(conversation.id, mid);
      s.finishMessage(messageId, conversation.id, status);
      s.setConnectionError(connection.id, problem);
    });
    const send = async (piece, withButtons) => {
      const mid = await sendPiece(connection, conversation.customer_id, piece, withButtons);
      if (mid) mids.push(mid);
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
    } catch (error) {
      await finish('failed', error.message);
      if (sent) error.uncertain = true;
      throw error;
    }
    await finish('done', null);
  }

  // Everything needed to write a reply, or null when the assistant should not reply.
  const prepare = (conversation) => store.run((s) => {
    const { id } = conversation;
    const stop = (reason) => { s.stopReplying(id, reason); return null; };
    if (now() - conversation.last_customer_at > DAY) return stop('The 24-hour reply window has closed.');
    const connection = s.getConnection(conversation.account_id, conversation.platform);
    if (!connection) return stop('This page is no longer connected.');
    const history = s.messages(id, 30).filter((m) => m.status !== 'failed');
    while (history.length && history.at(-1).author !== 'customer') history.pop();
    const tooMany = s.aiRepliesSince(id, now() - 60 * MINUTE, TOO_MANY) >= MAX_REPLIES_PER_HOUR || s.aiRepliesSince(id, now() - DAY, TOO_MANY) >= MAX_REPLIES_PER_DAY;
    return { tooMany, connection, history, seenMessageId: s.lastCustomerMessageId(id), account: s.getAccount(conversation.account_id) };
  });

  // A fixed message, so it costs nothing at the AI. It goes out once, and then the chat rests for a day.
  async function handToTeam(conversation, { connection, history, seenMessageId, account }) {
    const [thanks, reach] = inTheirLetters(TEAM, history.at(-1).text);
    const number = account.whatsapp || account.phone;
    const text = number ? `${thanks}\n\n${reach}\n📞 ${number}` : thanks;
    const messageId = await store.run((s) => {
      const claimed = s.claimAiReply(conversation, { text, sources: [], seenMessageId, problem: TOO_MANY });
      if (claimed !== null) { s.setFlag(conversation.id, TOO_MANY); s.block(conversation.id); }
      return claimed;
    });
    if (messageId !== null) await deliver(connection, conversation, messageId, text).catch((error) => log.error(error.message));
  }

  async function answer(conversation) {
    const { id } = conversation;
    const ready = await prepare(conversation);
    if (!ready) return;
    if (ready.tooMany) return handToTeam(conversation, ready);
    const { connection, history, seenMessageId, account } = ready;

    const extras = [meta.showTyping(connection, conversation.customer_id)];
    if (!conversation.customer_name) {
      extras.push(meta.customerName(connection, conversation.customer_id).then((name) => name && store.setCustomerName(id, name)));
    }
    try {
      const result = await agent.reply({
        account,
        documents: await store.documentTexts(conversation.account_id),
        history,
        introduce: !conversation.introduced,
      });
      if (result.offTopic && await store.offTopicInARow(id, now() - DAY) >= MAX_OFF_TOPIC) {
        const { whatsapp, call, map, website } = contactLinks(account);
        result.text = inTheirLetters(OFF_TOPIC, history.at(-1).text)(account.name);
        result.buttons = [whatsapp ?? call, map, website].filter(Boolean);
      }
      const messageId = await store.run((s) => {
        const problem = result.outcome === 'answered' ? null : result.reason || 'A customer needs a reply from your team.';
        const claimed = s.claimAiReply(conversation, { text: result.text, sources: result.sources, buttons: result.buttons, seenMessageId, problem, offTopic: result.offTopic });
        if (claimed === null) return null;
        if (problem) s.setFlag(id, problem);
        if (result.service) s.setService(id, result.service);
        if (result.customerName) s.setGivenName(id, result.customerName);
        // Set before sending, so what they write meanwhile is not answered either.
        if (result.outcome === 'abusive') s.block(id);
        return claimed;
      });
      if (messageId === null) return;
      try {
        await deliver(connection, conversation, messageId, result.text, result.buttons);
      } catch (error) {
        log.error(`Conversation ${id}: ${error.message}`);
        if (result.outcome === 'abusive' && !error.uncertain) await store.unblock(id); // They were never warned.
        await store.setFlag(id, error.uncertain
          ? 'A reply may not have arrived. Please check this chat.'
          : `A reply could not be sent. ${error.message}`);
      }
    } finally {
      await Promise.allSettled(extras);
    }
  }

  // The AI service could not write a reply, so the customer gets a short holding message instead of silence.
  async function apologise(conversation) {
    const reason = 'The assistant could not write a reply. Please answer this customer.';
    const ready = await prepare(conversation);
    if (!ready) return;
    const { whatsapp, phone } = ready.account;
    const text = `Thank you for your message. Our team will check this and reply to you shortly.${
      whatsapp || phone ? ` You can also reach us on ${whatsapp || phone}.` : ''}`;
    const messageId = await store.run((s) => {
      const claimed = s.claimAiReply(conversation, { text, sources: [], seenMessageId: ready.seenMessageId, problem: reason });
      if (claimed !== null) s.setFlag(conversation.id, reason);
      return claimed;
    });
    if (messageId !== null) await deliver(ready.connection, conversation, messageId, text).catch((error) => log.error(error.message));
  }

  async function handle(conversation) {
    try {
      await answer(conversation);
    } catch (error) {
      log.error(`Conversation ${conversation.id}: ${error.message}`);
      if (conversation.attempts + 1 >= MAX_ATTEMPTS) {
        await apologise(conversation);
      } else {
        await store.retryLater(conversation.id, now() + (error.kind === 'limit' ? 2 * retryDelay : retryDelay * (conversation.attempts + 1)));
      }
    }
  }

  return {
    // Handles everything due now. Different chats run side by side; one chat never overlaps itself.
    async tick() {
      const chats = async () => {
        const room = 10 - active.size;
        if (room <= 0) return;
        const due = await store.takeDue(room, [...active]);
        due.forEach((c) => active.add(c.id));
        await Promise.all(due.map((c) => handle(c).finally(() => active.delete(c.id))));
      };
      // Fewer at a time, so a busy post does not slow down the chats.
      const underPosts = async () => {
        const room = 3 - activeComments.size;
        if (room <= 0) return;
        const due = await store.takeDueComments(room, [...activeComments]);
        due.forEach((c) => activeComments.add(c.id));
        await Promise.all(due.map((c) => comments.handle(c).catch((error) => log.error(error)).finally(() => activeComments.delete(c.id))));
      };
      const onGoogle = async () => {
        const room = 2 - activeReviews.size;
        if (room <= 0) return;
        const due = await store.takeDueReviews(room, [...activeReviews]);
        due.forEach((r) => activeReviews.add(r.id));
        await Promise.all(due.map((r) => reviews.handle(r).catch((error) => log.error(error)).finally(() => activeReviews.delete(r.id))));
      };
      await Promise.all([chats(), underPosts(), onGoogle()]);
    },
    lookUp: async () => { await Promise.all([comments.lookUp(), reviews.lookUp(), sheets?.lookUp()]); },

    // For hosts that stop the program between requests: handles what is due now or very soon, then ends.
    async drain(limit = 20_000) {
      const end = now() + limit;
      for (;;) {
        const next = await store.nextDue();
        if (next === null || next > end) return;
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, next - now())));
        await this.tick();
      }
    },

    async sendHuman(conversation, text) {
      const connection = await store.getConnection(conversation.account_id, conversation.platform);
      if (!connection) throw Object.assign(new Error('This page is not connected.'), { status: 409 });
      if (now() - conversation.last_customer_at > DAY) {
        throw Object.assign(new Error('Meta only allows replies within 24 hours of the customer\'s last message.'), { status: 409 });
      }
      await deliver(connection, conversation, await store.addHumanReply(conversation, text), text);
    },

    start() {
      store.flagInterruptedSends();
      const run = (job) => job().catch((error) => log.error(error));
      const timer = setInterval(() => run(this.tick), 500);
      const lookUps = setInterval(() => run(this.lookUp), MINUTE);
      return () => { clearInterval(timer); clearInterval(lookUps); };
    },
  };
}
