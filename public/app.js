const root = document.querySelector('#app');
const TABS = { documents: 'Documents', test: 'Test chat', inbox: 'Inbox', settings: 'Settings' };
const PLATFORM = { facebook: 'Facebook', instagram: 'Instagram' };
const state = { accounts: [], accountId: null, tab: 'documents', chatId: null, flagged: false, tests: {} };
let stopPolling = () => {};

// Builds an element. Text is always added as text, so customer messages can never run as code.
function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else if (key in element && key !== 'list') element[key] = value;
    else if (value !== null && value !== undefined && value !== false) element.setAttribute(key, value === true ? '' : value);
  }
  element.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return element;
}

let noticeTimer;
function notify(text, bad = false) {
  const notice = document.querySelector('#notice');
  notice.textContent = text;
  notice.className = `show${bad ? ' bad' : ''}`;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.className = ''; }, bad ? 7000 : 3000);
}

async function api(method, path, body) {
  const file = body instanceof Blob;
  let response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: { 'x-requested-with': 'portal', ...(body && { 'content-type': file ? 'application/octet-stream' : 'application/json' }) },
      body: file ? body : body && JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the server. Check your connection.');
  }
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== '/login') { showLogin(); throw new Error('Please log in again.'); }
  if (!response.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
  return data;
}

// Runs an action from a button or form, blocking double clicks and showing any error.
const action = (work) => async (event) => {
  event.preventDefault();
  const button = event.submitter ?? (event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null);
  if (button) button.disabled = true;
  try { await work(event); } catch (error) { notify(error.message, true); } finally { if (button) button.disabled = false; }
};

const field = (label, input, help) => h('label', {}, label, help && h('span', { className: 'muted small' }, help), input);
const time = (ms) => new Date(ms).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const here = (path = '') => `/accounts/${state.accountId}${path}`;

function dialog(title, content, confirmLabel, onConfirm, danger = false) {
  const box = h('dialog', { onclose: () => box.remove() },
    h('form', { onsubmit: action(async () => { await onConfirm?.(); box.close(); }) },
      h('h2', {}, title), content,
      h('div', { className: 'row' },
        h('button', { type: 'button', onclick: () => box.close() }, onConfirm ? 'Cancel' : 'Close'),
        onConfirm && h('button', { className: danger ? 'danger' : 'primary' }, confirmLabel))));
  document.body.append(box);
  box.showModal();
}

function showLogin() {
  stopPolling();
  document.querySelectorAll('dialog').forEach((d) => d.close());
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  root.replaceChildren(h('div', { className: 'login' },
    h('form', { onsubmit: action(async () => { await api('POST', '/login', { password: password.value }); await start(); }) },
      h('h1', {}, 'Reply Desk'), field('Password', password), h('button', { className: 'primary' }, 'Log in'))));
  password.focus();
}

async function start() {
  state.accounts = await api('GET', '/accounts');
  if (!state.accounts.some((a) => a.id === state.accountId)) state.accountId = state.accounts[0]?.id ?? null;
  await render();
}

function addAccount() {
  const name = h('input', { required: true, maxLength: 100 });
  dialog('Add a business', field('Business name', name, 'It gets its own documents, pages and inbox.'), 'Add business', async () => {
    const account = await api('POST', '/accounts', { name: name.value });
    Object.assign(state, { accountId: account.id, tab: 'documents', chatId: null });
    await start();
  });
}

const open = (change) => () => { Object.assign(state, change); render().catch((e) => notify(e.message, true)); };

function sidebar() {
  return h('aside', { className: 'side' },
    h('div', { className: 'brand' }, h('img', { src: 'icon.svg', alt: '' }), 'Reply Desk'),
    h('nav', { 'aria-label': 'Businesses' }, state.accounts.map((a) =>
      h('button', { className: 'account', 'aria-current': a.id === state.accountId ? 'page' : null, onclick: open({ accountId: a.id, chatId: null }) },
        h('span', {}, a.name),
        h('span', {}, a.flagged ? `${a.flagged} need${a.flagged === 1 ? 's' : ''} you` : a.enabled ? 'Replying' : 'Off')))),
    h('div', { className: 'foot' },
      h('button', { className: 'add', onclick: addAccount }, 'Add a business')),
    h('button', { className: 'out', onclick: action(async () => { await api('POST', '/logout'); showLogin(); }) }, 'Log out'));
}

let renderCount = 0;
async function render() {
  stopPolling();
  const current = ++renderCount;
  if (!state.accountId) {
    root.replaceChildren(h('div', { className: 'shell' }, sidebar(), h('main', {}, h('div', { className: 'panel' },
      h('h1', {}, 'Add your first business'),
      h('p', { className: 'muted' }, 'Then upload its documents and try the assistant before connecting Facebook or Instagram.'),
      h('div', {}, h('button', { className: 'primary', onclick: addAccount }, 'Add a business'))))));
    return;
  }
  const account = await api('GET', here());
  const view = await { documents: documentsView, test: testView, inbox: inboxView, settings: settingsView }[state.tab](account);
  if (current !== renderCount) return;
  const toggle = h('input', { type: 'checkbox', role: 'switch', checked: Boolean(account.enabled), onchange: async () => {
    try {
      await api('PUT', here(), { ...account, enabled: toggle.checked });
      notify(toggle.checked ? 'Automatic replies are on.' : 'Automatic replies are off.');
      await start();
    } catch (error) { toggle.checked = !toggle.checked; notify(error.message, true); }
  } });
  root.replaceChildren(h('div', { className: 'shell' }, sidebar(), h('main', {},
    h('div', { className: 'head' }, h('h1', {}, account.name),
      h('label', { className: 'switch' }, toggle, account.enabled ? 'Automatic replies on' : 'Automatic replies off')),
    h('div', { className: 'tabs', role: 'tablist' }, Object.entries(TABS).map(([key, label]) =>
      h('button', { role: 'tab', 'aria-selected': String(key === state.tab), onclick: open({ tab: key }) }, label))),
    view)));
  if (state.tab === 'inbox') pollInbox();
  root.querySelector('.chat')?.scrollTo(0, 1e6);
}

// Documents
const PART_SIZE = 4 * 1024 * 1024;
async function sendFile(file) {
  if (file.size > 5 * PART_SIZE) throw new Error(`${file.name} is larger than 20 MB.`);
  const upload = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
  const parts = Math.max(1, Math.ceil(file.size / PART_SIZE));
  for (let part = 0; part < parts; part++) {
    const query = new URLSearchParams({ upload, name: file.name, part, parts });
    await api('POST', here(`/documents/file?${query}`), file.slice(part * PART_SIZE, (part + 1) * PART_SIZE));
  }
}

async function documentsView() {
  const documents = await api('GET', here('/documents'));
  const picker = h('input', { type: 'file', multiple: true, hidden: true, accept: '.pdf,.docx,.xlsx,.csv,.txt,.md', onchange: () => upload(picker.files) });
  const button = h('button', { className: 'primary', onclick: () => picker.click() }, 'Choose files');
  async function upload(files) {
    button.disabled = true;
    button.textContent = 'Reading files…';
    const problems = [];
    for (const file of files) {
      try { await sendFile(file); } catch (error) { problems.push(error.message); }
    }
    await start();
    if (problems.length) notify(problems.join(' '), true);
    else notify(files.length === 1 ? 'Document added.' : `${files.length} documents added.`);
  }
  const drop = h('div', { className: 'drop',
    ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); },
    ondragleave: () => drop.classList.remove('over'),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files.length) upload(e.dataTransfer.files); } },
  h('p', {}, 'Drop price lists, warranty terms and specifications here'), button, picker,
  h('p', { className: 'muted small' }, 'PDF, Word, Excel, CSV or text, up to 20 MB each. A file with the same name replaces the old one.'));

  return h('div', { className: 'stack' }, drop,
    h('section', { className: 'panel' },
      h('div', { className: 'row between' }, h('h2', {}, 'What the assistant knows'), h('button', { onclick: () => typeFacts() }, 'Type information')),
      documents.length
        ? h('ul', { className: 'list' }, documents.map((d) => h('li', {},
          h('div', {}, h('button', { className: 'link', onclick: action(() => viewDocument(d.id)) }, d.name),
            h('div', { className: 'muted small' }, `Updated ${time(d.updated_at)}`)),
          h('button', { className: 'link danger', 'aria-label': `Delete ${d.name}`, onclick: () => dialog(`Delete ${d.name}?`,
            h('p', {}, 'The assistant will stop using it straight away. This cannot be undone.'), 'Delete', async () => {
              await api('DELETE', here(`/documents/${d.id}`));
              await start();
            }, true) }, 'Delete'))))
        : h('p', { className: 'muted' }, 'Nothing yet. Until you add documents, every product question goes to your team.')));
}

async function viewDocument(id) {
  const d = await api('GET', here(`/documents/${id}`));
  const text = h('textarea', { rows: 16, value: d.text, maxLength: 500000 });
  dialog(d.name, field('This is the text the assistant reads', text, 'You can correct it here.'), 'Save changes', async () => {
    await api('POST', here('/documents/text'), { name: d.name, text: text.value });
    await start();
    notify('Saved.');
  });
}

function typeFacts() {
  const name = h('input', { required: true, maxLength: 200, placeholder: 'Delivery and opening hours' });
  const text = h('textarea', { required: true, rows: 9, maxLength: 500000 });
  dialog('Type information', h('div', { className: 'stack' }, field('Title', name), field('Information', text)), 'Save', async () => {
    await api('POST', here('/documents/text'), { name: name.value, text: text.value });
    await start();
    notify('Saved.');
  });
}

// Test chat
const OUTCOME = {
  missing: 'Not fully covered by your documents. In a real chat, this would be flagged for you.',
  handover: 'In a real chat, the assistant would now stop and leave this to you.',
};

// Turns web addresses and phone numbers inside a message into links.
function linked(text) {
  return text.split(/(https?:\/\/[^\s<>]+[^\s<>.,!?)]|\+\d[\d\s-]{7,16}\d)/g).map((part, i) => {
    if (i % 2 === 0) return part;
    const url = part.startsWith('http');
    return h('a', { href: url ? part : `tel:${part.replace(/[\s-]/g, '')}`, ...(url && { target: '_blank', rel: 'noopener noreferrer' }) }, part);
  });
}

function bubble(m) {
  const who = { customer: '', ai: 'Assistant', human: 'Your team' }[m.author];
  return h('div', { className: `message ${m.author === 'customer' ? '' : 'out'} ${m.status === 'failed' ? 'failed' : ''}` },
    h('div', { className: 'bubble' }, linked(m.text)),
    m.buttons?.length > 0 && h('div', { className: 'row buttons' }, m.buttons.map((b) =>
      h('a', { href: b.url ?? `tel:${b.phone}`, ...(b.url && { target: '_blank', rel: 'noopener noreferrer' }) }, b.title))),
    h('div', { className: 'muted small' }, [who, m.created_at && time(m.created_at), m.status === 'failed' && 'Not sent', m.status === 'sending' && 'Sending'].filter(Boolean).join(', ')),
    m.outcome && OUTCOME[m.outcome] && h('div', { className: 'warning small' }, OUTCOME[m.outcome], m.reason ? ` ${m.reason}` : ''),
    m.sources?.length > 0 && h('details', {}, h('summary', {}, 'Where this came from'),
      m.sources.map((s) => h('p', {}, h('strong', {}, s.name), `: ${s.quote}`))));
}

async function testView(account) {
  const history = state.tests[account.id] ??= [];
  const chat = h('div', { className: 'chat' });
  const input = h('input', { 'aria-label': 'Message', placeholder: 'Ask as a customer would, in any language', maxLength: 2000, autocomplete: 'off' });
  const draw = (waiting) => {
    chat.replaceChildren(...(history.length ? history.map(bubble) : [h('p', { className: 'empty' }, `Ask about a price, warranty or specification to see how ${account.name} would reply.`)]),
      ...(waiting ? [h('p', { className: 'muted small' }, 'Writing a reply…')] : []));
    chat.scrollTo(0, 1e6);
  };
  draw();
  return h('section', { className: 'panel' },
    h('div', { className: 'row between' }, h('p', { className: 'muted' }, 'Only you see this. Nothing is sent to customers.'),
      h('button', { onclick: () => { history.length = 0; draw(); } }, 'Start again')),
    chat,
    h('form', { className: 'send', onsubmit: action(async () => {
      const text = input.value.trim();
      if (!text) return;
      history.push({ author: 'customer', text });
      input.value = '';
      draw(true);
      try {
        history.push({ author: 'ai', ...(await api('POST', `/accounts/${account.id}/test-chat`, { history: history.map((m) => ({ author: m.author, text: m.text })) })) });
      } catch (error) {
        history.pop();
        input.value = text;
        throw error;
      } finally { draw(); }
    }) }, input, h('button', { className: 'primary' }, 'Send')));
}

// Inbox
async function inboxView() {
  const list = h('div', { className: 'people' });
  const chat = h('section', { className: 'panel' });
  await drawPeople(list);
  await drawChat(chat);
  return h('div', { className: 'inbox' }, list, chat);
}

async function drawPeople(box) {
  const people = await api('GET', here(`/conversations${state.flagged ? '?flagged=1' : ''}`));
  const signature = JSON.stringify([people, state.chatId, state.flagged]);
  if (box.dataset.signature === signature) return;
  box.dataset.signature = signature;
  const scroll = box.querySelector('.scroll')?.scrollTop ?? 0;
  box.replaceChildren(
    h('div', { className: 'row' }, h('label', { className: 'switch' },
      h('input', { type: 'checkbox', checked: state.flagged, onchange: (e) => open({ flagged: e.target.checked })() }), 'Only chats that need me')),
    h('div', { className: 'scroll' }, people.length ? people.map((c) =>
      h('button', { className: 'person', 'aria-current': c.id === state.chatId ? 'true' : null, onclick: open({ chatId: c.id }) },
        h('strong', {}, c.customer_name || 'Customer'),
        h('span', { className: 'muted small' }, `${PLATFORM[c.platform]}, ${time(c.updated_at)}`),
        h('span', {}, c.preview ?? ''),
        c.flag && h('span', { className: 'flag' }, 'Needs you')))
      : h('p', { className: 'empty' }, state.flagged ? 'No chats need you right now.' : 'Customer messages will appear here once a page is connected.')));
  box.querySelector('.scroll').scrollTop = scroll;
}

async function drawChat(box) {
  if (!state.chatId) { box.replaceChildren(h('p', { className: 'empty' }, 'Choose a chat to read it.')); return; }
  const c = await api('GET', here(`/conversations/${state.chatId}`));
  const signature = JSON.stringify(c);
  if (box.dataset.signature === signature) return;
  box.dataset.signature = signature;
  const old = box.querySelector('.send input');
  const oldChat = box.querySelector('.chat');
  const atEnd = !oldChat || oldChat.scrollHeight - oldChat.scrollTop - oldChat.clientHeight < 60;
  const input = h('input', { 'aria-label': 'Reply', placeholder: 'Write a reply', maxLength: 4000, autocomplete: 'off', value: old?.value ?? '' });
  const change = (path, body) => action(async () => { await api('POST', here(`/conversations/${c.id}${path}`), body); await start(); });
  const chat = h('div', { className: 'chat' }, c.messages.map(bubble));
  const typing = document.activeElement === old && old;
  box.replaceChildren(
    h('div', { className: 'row between' },
      h('div', {}, h('h2', {}, c.customer_name || 'Customer'),
        h('p', { className: 'muted small' }, c.mode === 'ai' ? 'The assistant is handling this chat' : 'Your team is handling this chat')),
      c.mode === 'ai' ? h('button', { onclick: change('/mode', { mode: 'human' }) }, 'Take over')
        : h('button', { onclick: change('/mode', { mode: 'ai' }) }, 'Hand back to assistant')),
    ...(c.flag ? [h('div', { className: 'warning row between' }, h('span', {}, c.flag), h('button', { onclick: change('/resolve') }, 'Mark as done'))] : []),
    chat,
    h('form', { className: 'send', onsubmit: action(async () => {
      if (!input.value.trim()) return;
      try {
        await api('POST', here(`/conversations/${c.id}/reply`), { text: input.value });
        input.value = '';
      } finally { await drawChat(box); }
    }) }, input, h('button', { className: 'primary' }, 'Send')),
    h('p', { className: 'muted small' }, c.mode === 'ai' ? 'Sending a reply also takes over the chat.'
      : 'After you hand back, the assistant answers from the customer\'s next message.'));
  if (typing) input.focus();
  chat.scrollTop = atEnd ? 1e6 : oldChat.scrollTop;
}

function pollInbox() {
  let stopped = false;
  const list = root.querySelector('.people');
  const chat = root.querySelector('.inbox .panel');
  const timer = setInterval(async () => {
    if (document.hidden || stopped) return;
    try { await drawPeople(list); await drawChat(chat); } catch { /* tried again in a few seconds */ }
  }, 4000);
  stopPolling = () => { stopped = true; clearInterval(timer); };
}

// Settings
async function settingsView(account) {
  const [webhook, ai] = await Promise.all([api('GET', '/webhook-details'), api('GET', '/ai')]);
  const name = h('input', { required: true, maxLength: 100, value: account.name });
  const tone = h('input', { required: true, maxLength: 200, value: account.tone });
  const instructions = h('textarea', { maxLength: 4000, value: account.instructions, placeholder: 'For bulk orders, ask for their phone number and city.' });

  const phone = h('input', { type: 'tel', value: account.phone, placeholder: '+91 98765 43210' });
  const whatsapp = h('input', { type: 'tel', value: account.whatsapp, placeholder: '+91 98765 43210' });
  const map = h('input', { type: 'url', value: account.map_url, placeholder: 'https://maps.app.goo.gl/...' });
  const website = h('input', { type: 'url', value: account.website, placeholder: 'https://' });

  const connection = (platform) => {
    const c = account.connections.find((x) => x.platform === platform);
    return h('li', {},
      h('div', {}, h('strong', {}, PLATFORM[platform]),
        h('div', { className: 'muted small' }, c ? `Connected to ${c.name}` : 'Not connected'),
        c?.error && h('div', { className: 'warning small' }, c.error)),
      c ? h('button', { className: 'danger', onclick: () => dialog(`Disconnect ${c.name}?`,
        h('p', {}, 'The assistant will stop replying there. Past chats stay in the inbox.'), 'Disconnect', async () => {
          await api('DELETE', here(`/connections/${platform}`));
          await start();
        }, true) }, 'Disconnect')
        : h('button', { onclick: () => connect(platform) }, 'Connect'));
  };
  const copy = (label, value) => h('div', { className: 'row' }, h('span', { className: 'small' }, label), h('code', {}, value),
    h('button', { onclick: action(async () => { await navigator.clipboard.writeText(value); notify('Copied.'); }) }, 'Copy'));

  return h('div', { className: 'stack' },
    h('section', { className: 'panel' },
      h('div', { className: 'row between' },
        h('div', {}, h('h2', {}, 'AI key'), h('p', { className: 'muted small' }, ai.label
          ? `Connected to ${ai.label} (${ai.model}). Used by all your businesses.`
          : 'The assistant needs this to write replies. One key works for all your businesses.')),
        h('button', { className: ai.label ? '' : 'primary', onclick: addAiKey }, ai.label ? 'Change key' : 'Add key'))),
    h('form', { className: 'panel', onsubmit: action(async () => {
      await api('PUT', here(), { name: name.value, tone: tone.value, instructions: instructions.value, enabled: Boolean(account.enabled),
        phone: phone.value, whatsapp: whatsapp.value, map_url: map.value, website: website.value });
      await start();
      notify('Saved.');
    }) },
    h('h2', {}, 'How the assistant writes'), field('Business name', name), field('Tone', tone),
    field('Extra guidance', instructions, 'Put prices and product facts in Documents, not here.'),
    h('h2', {}, 'Contact buttons'), h('p', { className: 'muted' }, 'Customers can tap these when they ask for your number, WhatsApp or location.'),
    field('WhatsApp number', whatsapp), field('Phone number', phone), field('Google Maps link', map), field('Website', website),
    h('div', {}, h('button', { className: 'primary' }, 'Save'))),
    h('section', { className: 'panel' }, h('h2', {}, 'Facebook and Instagram'),
      h('ul', { className: 'list' }, connection('facebook'), connection('instagram')),
      h('div', { className: 'row between' }, h('p', { className: 'muted small' }, webhook.metaSecretSet || webhook.instagramSecretSet
        ? `App secrets saved: ${[webhook.metaSecretSet && 'Facebook', webhook.instagramSecretSet && 'Instagram'].filter(Boolean).join(' and ')}.`
        : 'Messages cannot arrive until you add your Meta app secrets.'),
      h('button', { onclick: addMetaSecrets }, webhook.metaSecretSet || webhook.instagramSecretSet ? 'Change app secrets' : 'Add app secrets')),
      h('details', {}, h('summary', {}, 'Webhook details for your Meta app'),
        h('div', { className: 'stack' }, copy('Callback URL', webhook.callbackUrl), copy('Verify token', webhook.verifyToken)))),
    h('section', { className: 'panel' }, h('h2', {}, 'Delete this business'),
      h('p', { className: 'muted' }, 'Removes its documents, connections and chats for good.'),
      h('div', {}, h('button', { className: 'danger', onclick: () => {
        const typed = h('input', { required: true, autocomplete: 'off' });
        dialog(`Delete ${account.name}?`, field(`Type ${account.name} to confirm`, typed, 'This cannot be undone.'), 'Delete', async () => {
          if (typed.value.trim() !== account.name) throw new Error('The name does not match.');
          await api('DELETE', here());
          Object.assign(state, { accountId: null, chatId: null, tab: 'documents' });
          await start();
        }, true);
      } }, 'Delete business'))));
}

function addMetaSecrets() {
  const box = () => h('input', { type: 'password', autocomplete: 'off' });
  const [metaAppSecret, instagramAppSecret] = [box(), box()];
  dialog('Add your Meta app secrets', h('div', { className: 'stack' },
    field('Facebook app secret', metaAppSecret, 'In your Meta app: App settings, then Basic.'),
    field('Instagram app secret', instagramAppSecret, 'In your Meta app: the Instagram setup page. Leave a box empty to keep what is saved.')), 'Save', async () => {
    await api('PUT', '/meta-secrets', { metaAppSecret: metaAppSecret.value, instagramAppSecret: instagramAppSecret.value });
    await start();
    notify('Saved.');
  });
}

function addAiKey() {
  const service = h('select', {}, h('option', { value: 'gemini' }, 'Google Gemini (has a free option)'), h('option', { value: 'claude' }, 'Claude (paid)'));
  const key = h('input', { type: 'password', required: true, autocomplete: 'off' });
  dialog('Add your AI key', h('div', { className: 'stack' }, field('AI service', service),
    field('Key', key, 'Paste it here. It is checked, then stored encrypted.')), 'Check and save', async () => {
    const result = await api('PUT', '/ai', { service: service.value, key: key.value });
    await start();
    notify(`Connected to ${result.label}.`);
  });
}

function connect(platform) {
  const token = h('input', { type: 'password', required: true, autocomplete: 'off' });
  dialog(`Connect ${PLATFORM[platform]}`, field(platform === 'facebook' ? 'Page access token' : 'Instagram access token', token,
    'From your Meta app. The setup guide shows where to find it. It is stored encrypted.'), 'Connect', async () => {
    const result = await api('POST', here('/connections'), { platform, token: token.value });
    await start();
    notify(`Connected to ${result.name}.`);
  });
}

// On a first visit the login page is already showing, so only real problems need a message.
start().catch((error) => { if (!root.children.length) { showLogin(); notify(error.message, true); } });
