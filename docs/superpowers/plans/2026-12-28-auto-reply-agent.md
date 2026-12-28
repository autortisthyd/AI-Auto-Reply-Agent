# Auto-reply agent: implementation plan

**Goal:** A multi-account portal whose AI agent answers Facebook and Instagram messages from each account's own documents.

**Architecture:** One Express process and one SQLite file. The webhook stores a message and marks its conversation due; a background worker asks Claude for a reply and sends it through Meta. Every business record carries `account_id`.

**Tech stack:** Node 22.13+ (built-in `node:sqlite`, `node:test`), Express 5, `@anthropic-ai/sdk`, zod, multer, unpdf, mammoth, exceljs. Plain HTML/CSS/JS portal, no build step.

**Spec:** `docs/superpowers/specs/2026-12-28-auto-reply-agent-design.md`

**Execution:** natively in this session, test-first per module. No git commits unless the owner asks.

## Constraints from Meta and Claude docs (checked 2026-12-28)

- Acknowledge webhooks within 5 seconds; expect duplicates and out-of-order delivery.
- `X-Hub-Signature-256` = HMAC-SHA256 of the raw body. Accept the Meta or the Instagram app secret.
- Free-form replies only within 24 hours of the customer's last message.
- Instagram text: 1000 bytes maximum. Messenger: split at 2000 characters.
- Instagram long-lived tokens last 60 days and can be refreshed after 24 hours.
- Bots should reply within 30 seconds and should say they are automated.
- Claude: structured output through the Messages API, low effort, refusal fallback on.

## Review focus

1. Same webhook delivered twice: one stored message, one reply.
2. Customer sends three quick messages: one combined reply.
3. Owner takes over while the AI is writing: the AI reply is not sent.
4. Meta or Claude fails: limited retries, then the chat is flagged; never a double send.
5. Scanned PDF with no text: a clear upload error, not an empty document.

## Tasks

- [x] **1. Storage and secrets.** `src/db.js` `openDb(path)`; `src/secrets.js` `encrypt/decrypt/hashPassword/verifyPassword`; `src/store.js` `createStore(db, key)`, all functions scoped by account. Tests: account isolation, a page connects to one account only, duplicate message ignored, token not readable in the file.
- [x] **2. Documents.** `src/documents.js` `extractText(name, buffer)`, `chunkText(text)`; `src/knowledge.js` picks all documents when small, otherwise the best-matching parts. Tests: txt, csv, xlsx, docx, pdf, empty and unsupported files.
- [x] **3. Reply agent.** `src/agent.js` `createAgent({client, model})` with `reply({account, documents, history, introduce})` returning `{text, outcome, reason, sources}`. A reply containing figures without a quote found in the documents becomes "a team member will follow up". Tests use a fake client.
- [x] **4. Meta client.** `src/meta.js` signature check, event parsing, text splitting, send, connect, token refresh. Tests against a fake `fetch`.
- [x] **5. Worker.** `src/worker.js` handles due conversations, takeover, retries, the 24-hour window and an hourly reply cap. Tests cover the review focus.
- [x] **6. Server.** `src/server.js` login, account, document, test chat, inbox and settings routes plus `/webhooks/meta`. Tests over real HTTP.
- [x] **7. Portal.** `public/`. Checked in a browser on desktop and phone widths.
- [x] **8. Setup and deployment.** `scripts/setup.js` writes `.env` with hidden prompts; `deploy/` systemd and Caddy files; `docs/SETUP.md`.
