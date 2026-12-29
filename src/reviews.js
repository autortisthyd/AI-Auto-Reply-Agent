const MAX_ATTEMPTS = 5;
const PATIENCE = 24 * 60 * 60_000; // A review can wait for a busy AI or Google much longer than a chat.
export const UNHAPPY = 3; // This many stars or fewer needs an apology and a person.

export function createReviewReplies({ store, agent, google, log = console, now = Date.now }) {
  return {
    async handle(review) {
      try {
        let text = review.reply_text;
        if (!text) {
          const account = await store.getAccount(review.account_id);
          text = await agent.reviewReply({ account, review: { stars: review.stars, text: review.text, name: review.customer_name } });
          // Switched off or deleted while the reply was being written.
          if (!await store.setReviewReply(review.id, text)) return;
        }
        await google.reply(review.account_id, review.review_id, text);
        await store.finishReview(review.id, review.stars <= UNHAPPY ? `A ${review.stars}-star review. Please contact this customer and sort it out.` : null);
      } catch (error) {
        log.error(`Review ${review.id}: ${error.message}`);
        const waiting = error.retry || ['limit', 'busy'].includes(error.kind);
        if (waiting ? now() - review.received_at < PATIENCE : review.attempts < MAX_ATTEMPTS) {
          return store.retryReview(review.id, now() + (waiting ? 5 * 60_000 : 30_000 * review.attempts));
        }
        await store.finishReview(review.id, `The reply was not posted. ${error.message}`);
      }
    },
    async lookUp() {
      await store.forgetOldReviews();
      for (const accountId of await store.reviewAccounts()) {
        try {
          await store.addReviews(accountId, await google.reviews(accountId));
          await store.setGoogleProblem(accountId, null);
        } catch (error) {
          log.error(`Google reviews: ${error.message}`);
          await store.setGoogleProblem(accountId, error.message);
        }
      }
    },
  };
}
