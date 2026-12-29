const SCOPE = 'https://www.googleapis.com/auth/business.manage';
const TOKEN = 'https://oauth2.googleapis.com/token';
const LOCATIONS = 'https://mybusinessbusinessinformation.googleapis.com/v1/accounts/-/locations';
const REVIEWS = 'https://businessprofilereviews.googleapis.com/v1alpha';

export class GoogleError extends Error {
  constructor(message, { retry = false, status = 502 } = {}) {
    super(message);
    Object.assign(this, { retry, status });
  }
}

// Google Business Profile: signing in, choosing the profile, reading reviews and answering them.
// One Google app serves every business; each business has its own sign-in and profile.
export function createGoogle({ store, baseUrl, fetch: request = fetch, now = Date.now }) {
  const redirect = `${baseUrl}/google/callback`;
  const passes = new Map(); // Short-lived access tokens, by refresh token.
  const client = async () => JSON.parse(await store.getSecret('google') ?? 'null');
  const saved = async (accountId) => JSON.parse(await store.getSecret(`google:${accountId}`) ?? 'null');

  async function call(url, options = {}) {
    let response;
    try {
      response = await request(url, { ...options, signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new GoogleError('Google could not be reached.', { retry: true });
    }
    const data = await response.json().catch(() => ({}));
    if (response.ok) return data;
    const detail = data.error_description ?? data.error?.message ?? `error ${response.status}`;
    if (data.error === 'invalid_grant') throw new GoogleError('The Google sign-in has ended. Connect Google again.', { status: 409 });
    if ([403, 429].includes(response.status)) {
      throw new GoogleError(`Google did not allow this. If Google has not approved your API request yet, wait for its email. ${detail}`,
        { status: 409, retry: response.status === 429 });
    }
    throw new GoogleError(`Google refused the request: ${detail}`, { retry: response.status >= 500 });
  }
  const form = (fields) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });

  async function authorised(refreshToken, url, options = {}) {
    let pass = passes.get(refreshToken);
    if (!pass || pass.until < now()) {
      const { clientId, clientSecret } = await client() ?? {};
      if (!clientId) throw new GoogleError('Add your Google app details first.', { status: 409 });
      const data = await call(TOKEN, form({ client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken }));
      pass = { token: data.access_token, until: now() + (data.expires_in - 120) * 1000 };
      passes.set(refreshToken, pass);
    }
    return call(url, { ...options, headers: { authorization: `Bearer ${pass.token}`, ...options.headers } });
  }
  const connected = async (accountId) => await saved(accountId) ?? (() => { throw new GoogleError('Google is not connected.', { status: 409 }); })();

  return {
    async status(accountId) {
      const [app, own] = [await client(), await saved(accountId)];
      return { ready: Boolean(app), signedIn: Boolean(own), title: own?.title ?? null, redirect };
    },
    async signInUrl(state) {
      const app = await client();
      if (!app) throw new GoogleError('Add your Google app details first.', { status: 409 });
      return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        client_id: app.clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent', state })}`;
    },
    async finishSignIn(accountId, code) {
      const { clientId, clientSecret } = await client();
      const data = await call(TOKEN, form({ client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, grant_type: 'authorization_code', code }));
      if (!data.refresh_token || !String(data.scope).includes(SCOPE)) throw new GoogleError('Google did not give access to reviews. Connect again and allow everything it asks.', { status: 409 });
      await store.setSecret(`google:${accountId}`, JSON.stringify({ refreshToken: data.refresh_token }));
    },
    async locations(accountId) {
      const { refreshToken } = await connected(accountId);
      const found = [];
      for (let page = ''; ;) {
        const query = new URLSearchParams({ readMask: 'name,title,storefrontAddress', pageSize: 100, ...(page && { pageToken: page }) });
        const data = await authorised(refreshToken, `${LOCATIONS}?${query}`);
        found.push(...(data.locations ?? []).map((l) => ({ name: l.name, title: l.title, address: (l.storefrontAddress?.addressLines ?? []).join(', ') })));
        page = data.nextPageToken;
        if (!page || found.length >= 500) return found;
      }
    },
    async chooseLocation(accountId, { name, title }) {
      await store.setSecret(`google:${accountId}`, JSON.stringify({ ...await connected(accountId), location: name, title }));
    },
    async disconnect(accountId) {
      const own = await saved(accountId);
      await store.deleteSecret(`google:${accountId}`);
      if (own) await call('https://oauth2.googleapis.com/revoke', form({ token: own.refreshToken })).catch(() => {});
    },
    // The newest reviews first.
    async reviews(accountId) {
      const { refreshToken, location } = await connected(accountId);
      if (!location) return [];
      const { reviews = [] } = await authorised(refreshToken, `${REVIEWS}/${location}/reviews?pageSize=50&orderBy=${encodeURIComponent('updateTime desc')}`);
      return reviews.map((r) => ({
        name: r.name, stars: Number(r.starRating) || 0, text: r.comment?.trim() ?? '', customerName: r.reviewer?.displayName ?? null,
        at: Date.parse(r.createTime) || 0, answered: Boolean(r.reviewReply), refused: r.reviewReply?.reviewReplyState === 'REJECTED',
      }));
    },
    // Google keeps one reply per review and replaces it, so sending it twice does no harm.
    async reply(accountId, review, text) {
      const { refreshToken } = await connected(accountId);
      await authorised(refreshToken, `${REVIEWS}/${review}/reply`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ comment: text }) });
    },
  };
}
