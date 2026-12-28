import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';

const TIMEOUT = 25_000;
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

// kind: 'key' (rejected key), 'limit' (free or paid limit reached), 'busy' (service overloaded), 'other'.
class AiError extends Error {
  constructor(message, kind = 'other') {
    super(message);
    this.kind = kind;
  }
}

// Each service is a function ask(schema, system, messages) that returns an object matching the schema.
// system: [{ text, cache? }]   messages: [{ role: 'user' | 'assistant', content }]

export function createClaude({ key, model, client = new Anthropic({ apiKey: key, timeout: TIMEOUT, maxRetries: 1 }) }) {
  // Haiku models do not support the refusal fallback.
  const fallback = model.includes('haiku') ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
  return async function ask(schema, system, messages) {
    let response;
    try {
      response = await client.beta.messages.parse({
        model,
        max_tokens: 4000,
        ...fallback,
        output_config: { effort: 'low', format: betaZodOutputFormat(schema) },
        system: system.map(({ text, cache }) => ({ type: 'text', text, ...(cache && { cache_control: { type: 'ephemeral' } }) })),
        messages,
      });
    } catch (error) {
      if (error instanceof Anthropic.AuthenticationError) throw new AiError('Claude rejected the key.', 'key');
      if (error instanceof Anthropic.RateLimitError) throw new AiError('Claude\'s usage limit was reached.', 'limit');
      throw new AiError(`Claude: ${error.message}`);
    }
    if (response.stop_reason !== 'end_turn' || !response.parsed_output) {
      throw new AiError(`Claude returned no usable reply (${response.stop_reason})`);
    }
    return response.parsed_output;
  };
}

export function createGemini({ key, model, backups = [], fetch = globalThis.fetch, patience = 3_000, rest = 60_000 }) {
  const busyUntil = new Map();

  // Google's servers are sometimes overloaded, mostly on the free option. If a model fails, or is slow to
  // answer, the next one is asked as well and the first good reply wins. A busy model is rested for a minute.
  return function ask(...args) {
    const all = [model, ...backups];
    const rested = all.filter((name) => (busyUntil.get(name) ?? 0) <= Date.now());
    const order = [...rested, ...all.filter((name) => !rested.includes(name))];
    return new Promise((resolve, reject) => {
      let next = 0;
      let running = 0;
      let finished = false;
      let firstError;
      let timer;
      const finish = (settle, value) => { finished = true; clearTimeout(timer); settle(value); };
      const start = () => {
        clearTimeout(timer);
        if (finished || next >= order.length) return;
        const name = order[next++];
        running++;
        timer = setTimeout(start, patience);
        askModel(name, ...args).then((reply) => finished || finish(resolve, reply), (error) => {
          running--;
          firstError ??= error;
          if (['busy', 'limit'].includes(error.kind)) busyUntil.set(name, Date.now() + rest);
          if (finished) return;
          if (error.kind === 'key') finish(reject, error);
          else if (next < order.length) start();
          else if (!running) finish(reject, firstError);
        });
      };
      start();
    });
  };

  async function askModel(name, schema, system, messages) {
    const { $schema, ...jsonSchema } = z.toJSONSchema(schema);
    const contents = [];
    for (const { role, content } of messages) {
      const turn = role === 'assistant' ? 'model' : 'user';
      if (contents.at(-1)?.role === turn) contents.at(-1).parts.push({ text: content });
      else contents.push({ role: turn, parts: [{ text: content }] });
    }
    let response;
    try {
      response = await fetch(`${GEMINI_URL}/${encodeURIComponent(name)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: system.map(({ text }) => ({ text })) },
          contents,
          generationConfig: {
            responseMimeType: 'application/json',
            responseJsonSchema: jsonSchema,
            maxOutputTokens: 4000,
            thinkingConfig: { thinkingLevel: 'LOW' },
          },
        }),
        signal: AbortSignal.timeout(TIMEOUT),
      });
    } catch {
      throw new AiError('Could not reach Gemini.');
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = data.error?.message ?? `HTTP ${response.status}`;
      const badKey = [401, 403].includes(response.status) || (response.status === 400 && /api key/i.test(detail));
      throw new AiError(`Gemini: ${detail}`, badKey ? 'key' : response.status === 429 ? 'limit' : response.status >= 500 ? 'busy' : 'other');
    }
    const candidate = data.candidates?.[0];
    if (candidate?.finishReason !== 'STOP') {
      throw new AiError(`Gemini returned no usable reply (${candidate?.finishReason ?? data.promptFeedback?.blockReason ?? 'empty'})`);
    }
    const text = (candidate.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('');
    try {
      return schema.parse(JSON.parse(text));
    } catch {
      throw new AiError('Gemini returned a reply in the wrong format.');
    }
  }
}

const SERVICES = {
  gemini: { label: 'Google Gemini', model: 'gemini-3.5-flash-lite', create: (o) => createGemini({ ...o, backups: ['gemini-3.1-flash-lite', 'gemini-3.6-flash'] }) },
  claude: { label: 'Claude', model: 'claude-opus-5-6', create: createClaude },
};

// Uses the keys saved in the portal, so changing one needs no restart. A business without its own key uses
// the shared one, or one from the server's settings.
export function createAi({ store, env = {}, services = SERVICES }) {
  const models = { gemini: env.GEMINI_MODEL, claude: env.CLAUDE_MODEL };
  const modelFor = (service) => models[service] || services[service].model;
  const ready = new Map();

  async function current(accountId) {
    const saved = await store.run((s) => s.getSecret(`ai:${accountId}`) ?? s.getSecret('ai'));
    if (saved) return JSON.parse(saved);
    if (env.GEMINI_API_KEY) return { service: 'gemini', key: env.GEMINI_API_KEY };
    if (env.ANTHROPIC_API_KEY) return { service: 'claude', key: env.ANTHROPIC_API_KEY };
    return null;
  }

  return {
    async status(accountId) {
      const now = await current(accountId);
      return now && { service: now.service, label: services[now.service].label, model: modelFor(now.service) };
    },
    async ask(accountId, ...args) {
      const now = await current(accountId);
      if (!now) throw new AiError('No AI key has been added.', 'key');
      const id = `${now.service} ${now.key}`;
      if (!ready.has(id)) ready.set(id, services[now.service].create({ key: now.key, model: modelFor(now.service) }));
      return ready.get(id)(...args);
    },
    // Tries the key with a real request before saving it. Without an account it is saved for every business.
    async connect(service, key, accountId) {
      if (!Object.hasOwn(services, service)) throw Object.assign(new Error('Choose Gemini or Claude.'), { status: 400 });
      const ask = services[service].create({ key, model: modelFor(service) });
      await ask(z.object({ ok: z.boolean() }), [{ text: 'Set ok to true.' }], [{ role: 'user', content: 'Hello' }]);
      await store.setSecret(accountId ? `ai:${accountId}` : 'ai', JSON.stringify({ service, key }));
    },
  };
}
