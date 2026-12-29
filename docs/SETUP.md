# Setup guide

Enter keys and tokens only in the setup command and the portal. Never paste them in chat or email.

## 1. Try it on your computer

1. In the project folder run `npm install`, then `npm run setup`. Choose a portal password and press Enter to skip the Meta secrets.
2. Get an AI key: free from [Google AI Studio](https://aistudio.google.com/apikey), or paid from the [Claude Console](https://platform.claude.com).
3. Run `npm start` and open http://localhost:3000.
4. Add your business. Under **Connections** at the top right, choose **Add key** and paste the AI key.
5. Upload the business's documents and ask questions in **Test chat**. Try prices, warranty, a product you do not sell, and a complaint.

## 2. Put it online

Choose one of the two.

### Netlify

`netlify.toml` holds all the build settings, so leave the build boxes in Netlify empty.

1. In Netlify, open the project, then **Project configuration > Environment variables**. Add:
   - `PORTAL_PASSWORD`: your portal password, at least 12 characters.
   - `ENCRYPTION_KEY`: 64 random characters (0-9 and a-f). `npm run netlify-settings` writes one to `NETLIFY-SETTINGS.txt`. Keep a private copy: without it, saved keys and tokens cannot be read.
2. Connect the GitHub repository. Every push to `main` puts the new version online.
3. Open the address, log in, and add your business, documents and AI key there. Nothing is copied from your computer.

`PORTAL_PASSWORD` is the owner's password: it shows every business. Each business can also have its own password, set in its **Settings** or when it is added. That password opens only that business, with its documents and AI key already there.

How it works there: Netlify runs the portal only when a request arrives. The database is one file in Netlify Blobs, and document texts are separate files. A small job runs every ten minutes to finish replies that were cut off and keep one database copy for each of the last seven days.

Each update uses Netlify credits. If a free account runs out of credits, Netlify pauses the project and customers get no replies.

### Your own server

You need a small Ubuntu VPS and a domain or subdomain pointing to it, for example `agent.yourdomain.com`.

1. Install Node.js 22.13 or newer and Caddy.
2. Create the user and folder: `sudo useradd --system --create-home --home-dir /opt/reply-desk replydesk`.
3. Copy the project there, without `node_modules`, `data` or `.env`. Make `replydesk` its owner.
4. As `replydesk`, in that folder, run `mkdir -p data`, `npm ci --omit=dev` and `npm run setup`. Enter the full `https://` address when asked.
5. Copy `deploy/reply-desk.service` to `/etc/systemd/system/`, then run `sudo systemctl enable --now reply-desk`.
6. Put your address in `deploy/Caddyfile`, copy it to `/etc/caddy/Caddyfile`, then run `sudo systemctl reload caddy`.
7. Open the address and log in.
8. Turn on automatic backups with your hosting company, and keep a private copy of `.env`.

After changing settings with `npm run setup`, run `sudo systemctl restart reply-desk`.

## 3. Create the Meta app

One Meta app serves every business in the portal. Meta moves its menus around, so names may differ slightly.

1. At [developers.facebook.com](https://developers.facebook.com/apps), create a **Business** app and add **Messenger** and **Instagram** (API setup with Unified login).
2. Copy the app secret from **App settings > Basic**. In the portal, open **Connections > Facebook and Instagram secret keys** and paste it as the Facebook app secret.
3. In the portal, open **Connections > Webhook details**. Enter that callback URL and verify token in the webhook section of both Messenger and Instagram.
4. Subscribe Messenger to `messages` and `message_echoes`, and Instagram to `messages`. For comment replies, also subscribe the Page to `feed` and Instagram to `comments`.

## 4. Connect a business

- **Facebook:** in Meta's [Graph API Explorer](https://developers.facebook.com/tools/explorer/), choose your app and **User token**, add `pages_show_list`, `pages_messaging` and `pages_manage_metadata`, and choose **Generate access token**. Tick only this business's Page. The portal turns it into a Page token without an end date, which needs the Facebook app secret to be saved first.
- **Instagram:** use a Business or Creator account. On the **API setup with Unified login** page, add the account as an Instagram Tester, accept the invite in Instagram, then generate its token. In the Instagram app, allow access to messages under the connected tools setting.

For comment replies, the Facebook token also needs `pages_read_engagement`, `pages_read_user_content` and `pages_manage_engagement`, and the Instagram one needs `instagram_manage_comments`. Then switch on **Settings > Comment replies**.

Paste each token in the portal under that business's **Connections**. Then switch on **Automatic replies**.

- **Google reviews:** Google must approve you first. The business profile has to be verified and active for 60 days, with a website on it.
  1. Create a project at [console.cloud.google.com](https://console.cloud.google.com) and note its project number. Send Google's [access form](https://support.google.com/business/contact/api_default), choosing **Application for Basic API Access**, from an email that owns or manages the profile. Google answers within 14 days.
  2. Once approved, enable **Business Profile Reviews API** and **My Business Business Information API** in that project.
  3. Set up the sign-in screen and set it to **In production**. While it says **Testing**, Google ends the connection every 7 days.
  4. Under **Credentials**, create an OAuth client of type **Web application**. Its redirect address is shown in the portal under **Connections > Google reviews**.
  5. Paste the client ID and secret there, choose **Connect**, sign in and choose the profile. Then switch on **Google reviews** at the top.

  Reviews are looked up every five minutes. Only those written after the switch was turned on are answered, and copies are removed after 30 days, as Google requires.

- **Abusive messages:** the customer gets one polite warning with your WhatsApp number, then no automatic replies for 24 hours. The chat is marked for your team, and **Allow replies again** in the Inbox ends it early. Complaints are not treated as abuse.

## 5. Go live

The portal has public pages for Meta's app details: `/privacy`, `/terms` and `/data-deletion`. The app icon is `docs/meta/app-icon-1024.png`. When a customer asks for their data to be deleted, open their chat in **Inbox** and choose **Delete chat** within 7 days, then tell them it is done.

1. While the app is unpublished, Facebook only delivers messages from people with a role on the app. Add a second account as a tester and send it real questions. Meta's documentation says Instagram needs a published app before messages arrive.
2. Request Advanced Access through App Review for `pages_messaging`, `pages_manage_metadata`, `instagram_basic` and `instagram_manage_messages`. Meta asks for a screen recording, a privacy policy address and possibly business verification.
3. Publish the app once approved.

## How it behaves

- It replies about one second after a customer stops typing, plus the time the AI takes.
- Entries deleted on the **Dashboard** disappear only from there and from its totals. The chats stay in the inbox.
- Every change in **Settings**, **Connections** or **Documents**, and deleting a chat, asks for the password again. Deleting a business asks once more after that. The switches at the top do not.
- The main switch turns every reply on or off. The small ones below it do the same for Facebook or Instagram alone, for messages and comments. Whatever arrives while a switch is off stays in the inbox and is not answered later.
- If the documents do not cover a question, it says your team will follow up and marks the chat **Needs you**.
- Complaints, refunds and requests for a person are marked **Needs you**. The assistant keeps replying.
- When you reply, from the portal or from the Facebook or Instagram app, the assistant leaves that chat to you for 3 minutes. Then it answers anything still waiting. **Take over** stops it until you hand the chat back.
- If the AI service fails, the customer gets a short message that your team will reply, and the chat is marked **Needs you**.
- After 10 automatic replies in a chat within an hour (or 60 in a day), the customer is told that your team will reply, and the chat is marked **Needs you**. Automatic replies start again after 24 hours, or earlier with **Allow replies again**. For comments, one person gets 10 answers a day.
- After five questions in a row that have nothing to do with the business, the customer gets the WhatsApp, map and website buttons instead of another answer.
- Interested customers are asked for their name and mobile number. When someone shares a number, it is listed on the **Dashboard** under **Names and mobile numbers** with the service they want, which you can download for Excel, and the chat is marked **Needs you** so your team can call.
- **Connections**, **Google Sheet** copies new names and mobile numbers to a sheet within about five minutes. Keep the sheet shared only with your team. Deleting a chat does not remove its row there.
- Changing the owner's password logs everyone out.
- Meta allows normal replies only within 24 hours of the customer's last message.
- With **Comment replies** on, each new comment gets one private message about what was asked and one short public reply in varied words. If Meta refuses the private message, the public reply asks them to message you instead. Replies inside comment threads are left alone.
- Meta announces Instagram comments only to apps with Advanced Access. Until then they are looked up every five minutes on the 15 newest posts.
- It cannot open photos or voice notes.

## AI service and costs

- **Gemini free option:** the default model is `gemini-3.5-flash-lite`. Google sets a daily limit, shown in AI Studio. Google may use free-tier content to improve its products and people may review it, and it asks you not to send personal information. Use it for testing, and move to a paid key before real customers write in.
- **Claude:** paid by use. The default model is `claude-opus-5-6`, which requires Anthropic to retain API data for 30 days.

To use another model, set `GEMINI_MODEL` or `CLAUDE_MODEL` in `.env`, restart, and repeat your questions in Test chat.
