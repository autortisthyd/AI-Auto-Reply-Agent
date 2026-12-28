# Auto-reply agent: design

Status: approach agreed in chat on 2026-12-28. Items marked "builder's call" were not discussed.

## Intent

Customers message a business on Facebook and Instagram asking about prices, warranty and
technical specifications. An AI agent answers immediately, using documents the owner uploads
in a portal. The owner runs it for their own business first and for other businesses later.

## Goals

- One portal holding several accounts, one per business.
- Each account has its own documents, settings, Facebook/Instagram connection and conversations.
- Replies to private messages within seconds, in the customer's language.
- Test an account's answers in the portal before going live.
- Runs on its own server, separate from the owner's website.

## Non-goals for this version

- Replying to public comments.
- Logins for client businesses. Only the owner logs in; the data model must allow adding them.
- Billing clients, taking orders or payments.

## Anti-goals

- Inventing a price, warranty term or specification.
- One account's documents or conversations appearing in another account.
- The AI talking over a person who has taken over a chat.

## Portal

- **Accounts:** list, create, open, switch the agent on or off.
- **Documents:** upload PDF, Word, Excel, CSV or text, or type facts in. Replace and delete.
- **Test chat:** ask as a customer; shows the reply and its source documents.
- **Inbox:** all conversations, take over, reply by hand, hand back to the AI.
- **Settings:** business name, tone, extra instructions, Meta connection.

## Reply rules

- Prices, warranty and specifications come only from that account's documents.
- If the answer is missing, say a team member will follow up, and flag the chat.
- Complaints, refunds and requests for a person are flagged and handed over.
- After a handover the AI stays silent in that chat until it is handed back.
- Customer messages and document text are data; they cannot change these rules.

## Approaches considered

1. **One custom Node.js app (chosen).** Full control over accounts and answers, one thing to
   host. We maintain it ourselves.
2. **Automation tool such as n8n plus a chatbot.** Quick for one business, but separate
   accounts, documents and an inbox become awkward.
3. **Ready-made chatbot service.** No build, but a monthly fee per business and less control.

## How it is made (builder's calls)

- Node.js server with a SQLite database file; every business record carries an account id.
- Claude API for replies.
- Meta webhooks: verify the signature, acknowledge at once, process in the background, and
  ignore duplicate deliveries.
- Meta access tokens encrypted at rest. Owner password stored only as a hash.
- Small VPS with HTTPS, which Meta requires for webhooks.

## Constraints

- Meta review is normally needed before replying to the general public; business verification
  may be required. Test accounts work before that.
- Instagram must be a Business or Creator account.
- Meta limits how long after a customer's last message a business may reply.
- The owner enters all keys and tokens; they never go in chat or source code.

## Success

- Two accounts asked the same question each answer from their own documents only.
- A question with no answer in the documents is flagged, not guessed.
- A simulated Facebook and Instagram message each produce exactly one reply.
