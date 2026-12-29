import crypto from 'node:crypto';

const HOST = 'https://graph.facebook.com';
const DAY = 24 * 60 * 60_000;
const FIELDS = { facebook: 'messages,message_echoes', instagram: 'messages' };
const COMMENT_FIELDS = { facebook: 'feed', instagram: 'comments' };

export class MetaError extends Error {
  // retry: true only when Meta clearly did not accept the request.
  constructor(message, { retry = false, uncertain = false, status = 502, code } = {}) {
    super(message);
    Object.assign(this, { retry, uncertain, status });
    if (code) this.code = code;
  }
}

export function validSignature(rawBody, header, secrets) {
  if (!header?.startsWith('sha256=')) return false;
  const given = Buffer.from(header.slice(7), 'hex');
  return secrets.filter(Boolean).some((secret) => {
    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

// Turns a webhook body into simple events: { platform, pageId, customerId, mid, text, at, echo }.
export function parseEvents(body) {
  const platform = { page: 'facebook', instagram: 'instagram' }[body?.object];
  if (!platform || !Array.isArray(body.entry)) return [];
  return body.entry.flatMap((entry) => (entry.messaging ?? []).flatMap((event) => {
    const { message } = event;
    if (!message?.mid || message.is_deleted || message.is_self) return [];
    const kinds = (message.attachments ?? []).map((a) => `[${a.type ?? 'attachment'}]`);
    const text = [message.text, ...kinds].filter(Boolean).join(' ').trim();
    if (!text) return [];
    const echo = Boolean(message.is_echo);
    return [{
      platform,
      pageId: String(entry.id),
      customerId: String(echo ? event.recipient.id : event.sender.id),
      mid: message.mid,
      text,
      at: Number(event.timestamp) || Date.now(),
      echo,
      ...(echo && { body: message.text ?? '' }),
    }];
  }));
}

// New comments under posts: { platform, pageId, commentId, postId, customerId, customerName, text, at }.
// Answers inside a thread are left out, so people talking to each other are not interrupted.
export function parseComments(body) {
  if (!Array.isArray(body?.entry)) return [];
  return body.entry.flatMap((entry) => (entry.changes ?? []).flatMap(({ field, value: v }) => {
    const common = { pageId: String(entry.id), customerId: v?.from?.id && String(v.from.id) };
    if (body.object === 'page' && field === 'feed' && v?.item === 'comment' && v.verb === 'add' && v.comment_id) {
      if (v.parent_id && v.parent_id !== v.post_id) return [];
      return [{ ...common, platform: 'facebook', commentId: String(v.comment_id), postId: v.post_id, customerName: v.from?.name,
        text: v.message?.trim() || '[picture]', at: v.created_time ? v.created_time * 1000 : Date.now() }];
    }
    if (body.object === 'instagram' && field === 'comments' && v?.id && !v.parent_id) {
      return [{ ...common, platform: 'instagram', commentId: String(v.id), postId: v.media?.id, customerName: v.from?.username,
        text: v.text?.trim() || '[picture]', at: entry.time ? (entry.time < 1e12 ? entry.time * 1000 : entry.time) : Date.now() }];
    }
    return [];
  }));
}

export const BUTTON_TEXT_LIMIT = 640;

export function splitMessage(platform, text, limit = 2000) {
  const fits = (s) => s.length <= limit && (platform !== 'instagram' || Buffer.byteLength(s) <= 1000);
  const pieces = [];
  let piece = '';
  for (const word of text.trim().split(/(?<=\s)/)) {
    if (fits((piece + word).trimEnd())) { piece += word; continue; }
    // A list is cut between its lines, unless that would leave a very short message.
    const line = piece.lastIndexOf('\n');
    const cut = line > piece.length / 2 ? line : piece.length;
    if (piece.trim()) pieces.push(piece.slice(0, cut).trim());
    piece = piece.slice(cut).trimStart();
    if (fits((piece + word).trimEnd())) { piece += word; continue; }
    if (piece.trim()) pieces.push(piece.trim());
    piece = '';
    // A single word longer than the limit is cut between characters.
    for (const { segment } of new Intl.Segmenter().segment(word)) {
      if (!fits(piece + segment)) { pieces.push(piece); piece = ''; }
      piece += segment;
    }
  }
  if (piece.trim()) pieces.push(piece.trim());
  return pieces;
}

export function createMeta({ version = 'v27.0', fetch = globalThis.fetch, baseUrl = '' } = {}) {
  async function call(path, token, { method = 'GET', query = {}, body } = {}) {
    const url = new URL(`${HOST}/${version}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new MetaError('Could not reach Meta.', { uncertain: true });
    }
    const data = await response.json().catch(() => ({}));
    if (response.ok && !data.error) return data;
    const detail = data.error?.message ?? `HTTP ${response.status}`;
    throw new MetaError(`Meta refused the request: ${detail}`, {
      retry: response.status === 429 || Boolean(data.error?.is_transient) || [4, 32, 613].includes(data.error?.code),
      uncertain: response.status >= 500 && !data.error,
      code: data.error?.code,
    });
  }

  // Reading a page's name needs a permission that answering messages does not. Without it, the app itself can
  // still ask Meta which page a token belongs to.
  async function pageOfToken(token, appSecret) {
    const app = await call('/app', token, { query: { fields: 'id' } });
    const { data } = await call('/debug_token', `${app.id}|${appSecret}`, { query: { input_token: token } });
    if (data?.type !== 'PAGE' || !data.profile_id) {
      throw new MetaError('This code does not belong to a Facebook page. Use the Generate button next to your page.', { status: 400 });
    }
    return { id: data.profile_id, name: `Facebook page ${data.profile_id}` };
  }

  // Meta's Graph API Explorer gives a person's token that ends within hours. It is turned into a page token without an end date.
  // Returns null when Meta does not say what kind of token this is, or when it is a lasting page token already.
  async function lastingPage(token, appSecret, currentPage) {
    let appId;
    let info;
    try {
      appId = (await call('/app', token, { query: { fields: 'id' } })).id;
      info = (await call('/debug_token', `${appId}|${appSecret}`, { query: { input_token: token } })).data;
    } catch { return null; }
    if (info?.type === 'PAGE' && info.expires_at && info.expires_at * 1000 < Date.now() + DAY) {
      throw new MetaError('This code stops working within a day. In Graph API Explorer, choose "User token" instead of the page, and copy that one.', { status: 400 });
    }
    if (info?.type !== 'USER' || !info.user_id) return null;
    const { access_token: lasting } = await call('/oauth/access_token', `${appId}|${appSecret}`, {
      query: { grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: token } });
    const { data: pages = [] } = await call(`/${info.user_id}/accounts`, lasting, { query: { fields: 'id,name,access_token', limit: 100 } });
    const page = pages.find((p) => p.id === currentPage) ?? (!currentPage && pages.length === 1 ? pages[0] : null);
    if (!page?.access_token) {
      throw new MetaError(currentPage && pages.length ? 'This code does not include the Facebook page connected here. Generate it again and tick that page. To connect another page, disconnect this one first.'
        : pages.length ? 'This code opens more than one Facebook page. Generate it again and tick only one page.' : 'This code does not include a Facebook page. Generate it again and tick your page.', { status: 400 });
    }
    return { id: page.id, name: page.name ?? page.id, token: page.access_token };
  }

  async function facebookPage(token, appSecret, currentPage) {
    const lasting = appSecret && await lastingPage(token, appSecret, currentPage);
    if (lasting) return lasting;
    try {
      const page = await call('/me', token, { query: { fields: 'id,name' } });
      if (page.id) return { id: page.id, name: page.name ?? page.id };
    } catch (error) {
      if (!appSecret || ![10, 100, 200].includes(error.code)) throw error;
      return pageOfToken(token, appSecret);
    }
    throw new MetaError('Meta did not return a page for this code.', { status: 400 });
  }

  // With Meta's unified login, /me is not the Instagram account, so the token's accounts are listed instead.
  async function instagramAccount(token) {
    const { data = [] } = await call('/me/assigned_instagram_accounts', token, { query: { fields: 'id,username' } });
    if (data.length !== 1) {
      throw new MetaError(data.length
        ? 'This code opens more than one Instagram account. Generate a code for one account only.'
        : 'This code does not open an Instagram account. Use the Generate token button next to your account.', { status: 400 });
    }
    return { id: data[0].id, name: data[0].username ?? data[0].id };
  }

  async function send(connection, recipient, text, buttons) {
    // Instagram has no call button, so there it opens our page with one. Meta accepts only https links.
    const callPage = baseUrl.startsWith('https://') && connection.account_id ? `${baseUrl}/call/${connection.account_id}` : '';
    const meta = buttons
      .map((b) => (b.phone && connection.platform !== 'facebook' ? { title: b.title, url: callPage } : b))
      .filter((b) => b.url || b.phone)
      .map((b) => (b.url ? { type: 'web_url', url: b.url, title: b.title } : { type: 'phone_number', payload: b.phone, title: b.title }));
    const message = meta.length
      ? { attachment: { type: 'template', payload: { template_type: 'button', text, buttons: meta } } }
      : { text };
    return call(`/${connection.external_id}/messages`, connection.token, {
      method: 'POST',
      body: {
        recipient,
        message,
        ...(connection.platform === 'facebook' && { messaging_type: 'RESPONSE' }),
      },
    });
  }

  return {
    // Checks a token, finds the page it belongs to and subscribes this app to its messages.
    async connect(platform, given, { appSecret, currentPage } = {}) {
      const { id, name, token = given } = platform === 'facebook' ? await facebookPage(given, appSecret, currentPage) : await instagramAccount(given);
      await call(`/${id}/subscribed_apps`, token, { method: 'POST', query: { subscribed_fields: FIELDS[platform] } });
      return { platform, externalId: String(id), name, token };
    },

    // Asks Meta to report new comments. Needs more permissions than messages, so it is separate from connecting.
    async watchComments(connection) {
      const fields = `${FIELDS[connection.platform]},${COMMENT_FIELDS[connection.platform]}`;
      await call(`/${connection.external_id}/subscribed_apps`, connection.token, { method: 'POST', query: { subscribed_fields: fields } });
    },

    async recentComments(connection) {
      const { data = [] } = await call(`/${connection.external_id}/media`, connection.token, {
        query: { fields: 'id,comments.limit(50){id,text,timestamp,username,from}', limit: 15 },
      });
      return data.flatMap((post) => (post.comments?.data ?? []).map((c) => ({
        commentId: String(c.id), postId: post.id, customerId: c.from?.id && String(c.from.id), customerName: c.username ?? c.from?.username,
        text: c.text?.trim() || '[picture]', at: Date.parse(c.timestamp) || Date.now(),
      })));
    },

    // What the post says, so "price?" can be understood. Replies work without it.
    async postText(connection, postId) {
      const field = connection.platform === 'facebook' ? 'message' : 'caption';
      return call(`/${postId}`, connection.token, { query: { fields: field } }).then((post) => post[field] ?? '', () => '');
    },

    async replyToComment(connection, commentId, message) {
      await call(`/${commentId}/${connection.platform === 'facebook' ? 'comments' : 'replies'}`, connection.token, { method: 'POST', body: { message } });
    },

    async sendPrivateReply(connection, commentId, text, buttons = []) {
      const data = await send(connection, { comment_id: commentId }, text, buttons);
      return { recipientId: data.recipient_id && String(data.recipient_id), mid: data.message_id };
    },

    async sendText(connection, customerId, text, buttons = []) {
      return (await send(connection, { id: customerId }, text, buttons)).message_id;
    },

    async showTyping(connection, customerId) {
      if (connection.platform !== 'facebook') return;
      await call(`/${connection.external_id}/messages`, connection.token, {
        method: 'POST', body: { recipient: { id: customerId }, sender_action: 'typing_on' },
      }).catch(() => {});
    },

    async customerName(connection, customerId) {
      const fields = connection.platform === 'facebook' ? 'first_name,last_name' : 'name,username';
      try {
        const p = await call(`/${customerId}`, connection.token, { query: { fields } });
        return [p.first_name, p.last_name].filter(Boolean).join(' ') || p.name || p.username || null;
      } catch {
        return null;
      }
    },
  };
}
