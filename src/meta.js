import crypto from 'node:crypto';

const HOST = 'https://graph.facebook.com';
const FIELDS = { facebook: 'messages,message_echoes', instagram: 'messages' };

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

  async function facebookPage(token, appSecret) {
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

  return {
    // Checks a token, finds the page it belongs to and subscribes this app to its messages.
    async connect(platform, token, { appSecret } = {}) {
      const { id, name } = platform === 'facebook' ? await facebookPage(token, appSecret) : await instagramAccount(token);
      await call(`/${id}/subscribed_apps`, token, { method: 'POST', query: { subscribed_fields: FIELDS[platform] } });
      return { platform, externalId: String(id), name, token };
    },

    async sendText(connection, customerId, text, buttons = []) {
      // Instagram has no call button, so there it opens our page with one. Meta accepts only https links.
      const callPage = baseUrl.startsWith('https://') && connection.account_id ? `${baseUrl}/call/${connection.account_id}` : '';
      const meta = buttons
        .map((b) => (b.phone && connection.platform !== 'facebook' ? { title: b.title, url: callPage } : b))
        .filter((b) => b.url || b.phone)
        .map((b) => (b.url ? { type: 'web_url', url: b.url, title: b.title } : { type: 'phone_number', payload: b.phone, title: b.title }));
      const message = meta.length
        ? { attachment: { type: 'template', payload: { template_type: 'button', text, buttons: meta } } }
        : { text };
      const data = await call(`/${connection.external_id}/messages`, connection.token, {
        method: 'POST',
        body: {
          recipient: { id: customerId },
          message,
          ...(connection.platform === 'facebook' && { messaging_type: 'RESPONSE' }),
        },
      });
      return data.message_id;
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
