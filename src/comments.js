import { BUTTON_TEXT_LIMIT, splitMessage } from './meta.js';

const MINUTE = 60_000;
const WEEK = 7 * 24 * 60 * MINUTE; // Meta allows a private reply for seven days.
const MAX_ATTEMPTS = 3;
const MAX_PER_DAY = 10; // For one person, so nobody can use up the AI's daily limit.
const PATIENCE = 60 * MINUTE; // How long to wait for a busy AI before sending a simple message instead.

// Shown under the comment once the private message has gone out.
const SENT = {
  English: [
    'Please check your DM 😊', 'DM sent! 📩', 'We have sent you the details in DM.', 'Details are in your inbox 📥',
    'Just messaged you, please have a look.', 'Thank you! Please check your messages.', 'Sent you a message with the details 👍',
    'Hi! Kindly check your DM.', 'You have a message from us 💬', 'Check your inbox, we have shared the details.',
    'We have replied to you in DM ✅', 'Please see your inbox or message requests 📩', 'Thanks for your comment! DM sent.',
    'All the details are in your DM 👍', 'We just dropped you a message 😊', 'Replied in DM, please check once.',
  ],
  Telugu: [
    'దయచేసి మీ DM చూడండి 😊', 'మీకు DM పంపాము 📩', 'వివరాలు మీ ఇన్‌బాక్స్‌లో ఉన్నాయి.', 'మీకు మెసేజ్ పంపాము, ఒకసారి చూడండి.',
    'ధన్యవాదాలు! మీ మెసేజ్‌లు చూడండి.', 'పూర్తి వివరాలు DM లో పంపాము ✅', 'మీ ఇన్‌బాక్స్ ఒకసారి చెక్ చేయండి 📥', 'DM లో రిప్లై ఇచ్చాము, చూడండి 👍',
  ],
  Devanagari: [
    'कृपया अपना DM देखें 😊', 'आपको DM भेज दिया है 📩', 'पूरी जानकारी आपके इनबॉक्स में है.', 'आपको मैसेज भेजा है, एक बार देख लें.',
    'धन्यवाद! अपने मैसेज देखें.', 'सारी डिटेल्स DM में भेज दी हैं ✅', 'अपना इनबॉक्स चेक करें 📥', 'DM में जवाब दे दिया है 👍',
  ],
  Kannada: [
    'ದಯವಿಟ್ಟು ನಿಮ್ಮ DM ನೋಡಿ 😊', 'ನಿಮಗೆ DM ಕಳುಹಿಸಿದ್ದೇವೆ 📩', 'ವಿವರಗಳು ನಿಮ್ಮ ಇನ್‌ಬಾಕ್ಸ್‌ನಲ್ಲಿವೆ.', 'ನಿಮಗೆ ಮೆಸೇಜ್ ಕಳುಹಿಸಿದ್ದೇವೆ, ಒಮ್ಮೆ ನೋಡಿ.',
    'ಧನ್ಯವಾದಗಳು! ನಿಮ್ಮ ಮೆಸೇಜ್‌ಗಳನ್ನು ನೋಡಿ.', 'ಪೂರ್ತಿ ವಿವರಗಳನ್ನು DM ನಲ್ಲಿ ಕಳುಹಿಸಿದ್ದೇವೆ ✅', 'ನಿಮ್ಮ ಇನ್‌ಬಾಕ್ಸ್ ಚೆಕ್ ಮಾಡಿ 📥', 'DM ನಲ್ಲಿ ಉತ್ತರಿಸಿದ್ದೇವೆ 👍',
  ],
};
// Shown when Meta did not let the private message through, so it never claims that one was sent.
const NOT_SENT = {
  English: [
    'Thank you for your comment! Please send us a message and we will share the details 😊', 'Please DM us, we will send you the details 📩',
    'Hi! Message us once and we will help you right away.', 'Thanks! Drop us a message for the full details 💬',
    'Kindly send us a DM, we will reply with the details.',
  ],
  Telugu: ['ధన్యవాదాలు! మాకు మెసేజ్ చేయండి, వివరాలు పంపుతాము 😊', 'దయచేసి మాకు DM చేయండి 📩', 'మాకు ఒక మెసేజ్ పంపండి, పూర్తి వివరాలు ఇస్తాము.'],
  Devanagari: ['धन्यवाद! हमें मैसेज करें, हम जानकारी भेज देंगे 😊', 'कृपया हमें DM करें 📩', 'हमें एक मैसेज भेजें, पूरी जानकारी दे देंगे.'],
  Kannada: ['ಧನ್ಯವಾದಗಳು! ನಮಗೆ ಮೆಸೇಜ್ ಮಾಡಿ, ವಿವರ ಕಳುಹಿಸುತ್ತೇವೆ 😊', 'ದಯವಿಟ್ಟು ನಮಗೆ DM ಮಾಡಿ 📩', 'ನಮಗೆ ಒಂದು ಮೆಸೇಜ್ ಕಳುಹಿಸಿ, ಪೂರ್ತಿ ವಿವರ ಕೊಡುತ್ತೇವೆ.'],
};

// Picks words that were not used under the latest comments.
export function publicReply(comment, sent, recent = [], random = Math.random) {
  const set = sent ? SENT : NOT_SENT;
  const letters = Object.keys(set).find((name) => name !== 'English' && new RegExp(`\\p{Script=${name}}`, 'u').test(comment));
  const choices = set[letters ?? 'English'];
  const used = recent.slice(0, choices.length - 2);
  const fresh = choices.filter((text) => !used.includes(text));
  return fresh[Math.floor(random() * fresh.length)];
}

// Each comment gets one private message about what was asked, then one short public reply.
export function createCommentReplies({ store, agent, meta, log = console, now = Date.now }) {
  async function write(comment, account, post) {
    try {
      const customer = comment.customer_id && await store.findConversation(account.id, comment.platform, comment.customer_id);
      return await agent.reply({
        account,
        documents: await store.documentTexts(account.id),
        history: [{ author: 'customer', text: comment.text }],
        introduce: !customer?.introduced,
        comment: { post, recent: (await store.recentPublicReplies(account.id)).slice(0, 8) },
      });
    } catch (error) {
      log.error(`Comment ${comment.id}: ${error.message}`);
      const busy = ['limit', 'busy'].includes(error.kind);
      if (busy ? now() - comment.received_at < PATIENCE : comment.attempts < MAX_ATTEMPTS) {
        await store.retryComment(comment.id, now() + (busy ? 30_000 : 5_000 * comment.attempts));
        return null;
      }
      return { text: 'Thank you for your comment! Tell us what you would like to know and we will help you here.', buttons: [], sources: [],
        outcome: 'missing', reason: 'The assistant could not write a reply to this comment.' };
    }
  }

  // Meta takes a single private message per comment, so only what fits in one is sent.
  async function sendPrivately(connection, comment, text, buttons) {
    try {
      return await meta.sendPrivateReply(connection, comment.comment_id, text, buttons);
    } catch (error) {
      if (!buttons.length || error.uncertain || error.retry) throw error;
      const plain = [text, ...buttons.map((b) => `${b.title}: ${b.url ?? b.phone}`)].join('\n');
      return await meta.sendPrivateReply(connection, comment.comment_id, splitMessage(comment.platform, plain)[0], []);
    }
  }

  async function answerPrivately(comment, account, connection) {
    if (now() - comment.created_at > WEEK) return store.finishComment(comment.id, 'The comment is older than seven days.');
    if (comment.customer_id && await store.isBlocked(account.id, comment.platform, comment.customer_id)) return store.finishComment(comment.id, null);
    if (comment.customer_id && await store.commentsBefore(comment, now() - 24 * 60 * MINUTE) >= MAX_PER_DAY) {
      return store.finishComment(comment.id, 'Too many comments from this person in one day. Please check them.');
    }
    const post = comment.post_id ? await meta.postText(connection, comment.post_id) : '';
    const reply = await write(comment, account, post);
    if (!reply) return;
    const [text] = splitMessage(comment.platform, reply.text, reply.buttons.length ? BUTTON_TEXT_LIMIT : undefined);
    if (!await store.claimComment(comment.id, { text, buttons: reply.buttons, publicDraft: reply.publicText })) return;
    try {
      const { recipientId, mid } = await sendPrivately(connection, comment, text, reply.buttons);
      await store.commentMessaged(comment.id, {
        customerId: recipientId ?? comment.customer_id, mid, text, buttons: reply.buttons, sources: reply.sources,
        abusive: reply.outcome === 'abusive', service: reply.service,
        flag: reply.outcome && reply.outcome !== 'answered' ? reply.reason || 'A customer needs a reply from your team.' : null,
      });
      // Abuse gets the private warning only, not a cheerful line in public.
      if (reply.outcome === 'abusive') await store.finishComment(comment.id, null);
    } catch (error) {
      log.error(`Comment ${comment.id}: ${error.message}`);
      if (reply.outcome === 'abusive' && !error.retry) return store.finishComment(comment.id, `An abusive comment was not answered. ${error.message}`);
      if (error.retry && comment.attempts < MAX_ATTEMPTS) return store.retryComment(comment.id, now() + 30_000);
      await store.commentNotMessaged(comment.id, `The private message was not sent. ${error.message}`);
    }
  }

  async function answerPublicly(comment, connection) {
    // The AI's own words say that a DM was sent, so they are only used when that is true.
    const recent = await store.recentPublicReplies(comment.account_id);
    const draft = comment.messaged && !recent.includes(comment.public_draft) ? comment.public_draft : null;
    const text = draft || publicReply(comment.text, comment.messaged, recent);
    // Marked first, so a comment never gets two public replies.
    if (!await store.claimPublicReply(comment.id, text)) return;
    try {
      await meta.replyToComment(connection, comment.comment_id, text);
    } catch (error) {
      log.error(`Comment ${comment.id}: ${error.message}`);
      if (error.retry && comment.attempts < MAX_ATTEMPTS) return store.retryPublicReply(comment.id, now() + 30_000);
      await store.finishComment(comment.id, [comment.problem, `The public reply was not posted. ${error.message}`].filter(Boolean).join(' '));
    }
  }

  return {
    async handle(comment) {
      const account = await store.getAccount(comment.account_id);
      const connection = await store.getConnection(comment.account_id, comment.platform);
      if (!connection) return store.finishComment(comment.id, 'This page is no longer connected.');
      if (comment.status === 'waiting') {
        await answerPrivately(comment, account, connection);
        const after = await store.getComment(comment.id);
        if (after?.status === 'public') await answerPublicly(after, connection);
      } else await answerPublicly(comment, connection);
    },

    // Meta only announces Instagram comments to reviewed apps, so until then they are looked up.
    async lookUp() {
      for (const connection of await store.commentConnections('instagram')) {
        try {
          const comments = await meta.recentComments(connection);
          await store.addComments(connection, comments);
          await store.setCommentProblem(connection.account_id, null);
        } catch (error) {
          log.error(`Instagram comments: ${error.message}`);
          await store.setCommentProblem(connection.account_id, `Instagram comments could not be read. ${error.message}`);
        }
      }
    },
  };
}
