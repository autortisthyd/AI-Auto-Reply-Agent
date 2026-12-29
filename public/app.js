const root = document.querySelector('#app');
const TABS = { dashboard: 'Dashboard', documents: 'Documents', test: 'Test chat', inbox: 'Inbox', history: 'History', settings: 'Settings' };
const PLATFORM = { facebook: 'Facebook', instagram: 'Instagram', google: 'Google reviews' };
const EMPTY = { owner: false, accounts: [], accountId: null, tab: 'dashboard', chatId: null, flagged: false, inboxDay: null, tests: {}, saved: {}, chats: {}, days: {}, day: null, period: 'day', only: 'all', boards: {} };
const state = structuredClone(EMPTY);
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

// A small sign of where something came from.
const LOGO = {
  google: ['#4285f4', 'M12 2a10 10 0 1 0 9.8 12h.2v-3.8H12.2V14h5.3A5.8 5.8 0 1 1 16 7.8l2.8-2.8A10 10 0 0 0 12 2z'],
  facebook: ['#1877f2', 'M12 2a10 10 0 0 0-1.6 19.9v-7H7.9V12h2.5V9.8c0-2.5 1.5-3.9 3.8-3.9 1.1 0 2.2.2 2.2.2v2.5h-1.3c-1.2 0-1.6.8-1.6 1.6V12h2.8l-.5 2.9h-2.3v7A10 10 0 0 0 12 2z'],
  instagram: ['#d62976', 'M7.5 2h9A5.5 5.5 0 0 1 22 7.5v9a5.5 5.5 0 0 1-5.5 5.5h-9A5.5 5.5 0 0 1 2 16.5v-9A5.5 5.5 0 0 1 7.5 2zm0 2A3.5 3.5 0 0 0 4 7.5v9A3.5 3.5 0 0 0 7.5 20h9a3.5 3.5 0 0 0 3.5-3.5v-9A3.5 3.5 0 0 0 16.5 4zM12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10zm0 2a3 3 0 1 0 0 6 3 3 0 0 0 0-6zm5.2-3.4a1.2 1.2 0 1 1 0 2.4 1.2 1.2 0 0 1 0-2.4z'],
};
function logo(platform) {
  const [fill, d] = LOGO[platform];
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', class: 'logo', role: 'img', 'aria-label': PLATFORM[platform] })) svg.setAttribute(k, v);
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  for (const [k, v] of Object.entries({ d, fill, 'fill-rule': 'evenodd' })) path.setAttribute(k, v);
  svg.append(path);
  return svg;
}
const zoneOffset = () => -new Date().getTimezoneOffset();
// A date box. Emptying it goes back to showing everything.
function dayPicker(value, onpick) {
  return h('label', { className: 'pick' }, 'Date', h('input', { type: 'date', value: value ?? '', max: new Date().toLocaleDateString('en-CA'), onchange: (e) => onpick(e.target.value || null) }));
}
const stars = (n) => h('span', { className: 'stars', 'aria-label': `${n} of 5 stars` }, '★'.repeat(n) + '☆'.repeat(5 - n));
const countLine = (c) => `${c.reviews ? `${count(c.reviews, 'review')}, ` : ''}${count(c.comments, 'comment')}, ${count(c.messages, 'message')}, ${count(c.replies, 'reply', 'replies')}`;

let noticeTimer;
function notify(text, bad = false) {
  const notice = document.querySelector('#notice');
  notice.textContent = text;
  notice.className = `show${bad ? ' bad' : ''}`;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.className = ''; }, bad ? 7000 : 3000);
}

async function api(method, path, body, password) {
  const file = body instanceof Blob;
  let response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: { 'x-requested-with': 'portal', ...(password && { 'x-password': encodeURIComponent(password) }), ...(body && { 'content-type': file ? 'application/octet-stream' : 'application/json' }) },
      body: file ? body : body && JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the server. Check your connection.');
  }
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== '/login') { showLogin(); throw new Error('Please log in again.'); }
  // Changing a setting needs the password again.
  if (response.status === 428 && !password) return api(method, path, body, await passwordAgain());
  if (!response.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Please try again.'), { wrongPassword: response.status === 428 });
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
  return box;
}

// Asks for the password until it is right, and stops everything if the box is closed.
async function passwordAgain(why = 'Changes are saved only with the password you log in with.') {
  for (let problem = ''; ;) {
    const typed = await new Promise((resolve, reject) => {
      let given = null;
      const input = h('input', { type: 'password', required: true, autocomplete: 'new-password' });
      const box = dialog('Enter your password', h('div', { className: 'stack' }, h('p', { className: 'muted' }, why),
        field('Password', input), problem && h('p', { className: 'warning small', role: 'alert' }, problem)), 'Continue', async () => { given = input.value; });
      box.addEventListener('close', () => (given === null ? reject(new Error('Nothing was changed.')) : resolve(given)));
      input.focus();
    });
    try {
      await api('POST', '/password-check', undefined, typed);
      return typed;
    } catch (error) {
      if (!error.wrongPassword) throw error;
      problem = error.message;
    }
  }
}

function showLogin() {
  stopPolling();
  // Nothing from this login may be left for the next one, not even an answer still on its way.
  loads++;
  Object.assign(state, structuredClone(EMPTY));
  document.querySelectorAll('dialog').forEach((d) => d.close());
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  root.replaceChildren(h('div', { className: 'login' },
    h('form', { onsubmit: action(async () => { await api('POST', '/login', { password: password.value }); await start(); }) },
      h('h1', {}, 'Reply Desk'), field('Password', password), h('button', { className: 'primary' }, 'Log in'))));
  password.focus();
}

// Fetches everything for one business at once. It is kept, so tabs open straight away.
let loads = 0;
async function load(id = state.accountId) {
  const mine = ++loads;
  const data = await api('GET', `/overview${id ? `?account=${id}` : ''}`);
  if (mine !== loads) return false;
  const { owner, accounts, webhook } = data;
  Object.assign(state, { owner, accounts, webhook });
  if (data.account) state.saved[data.account.id] = data;
  if (id === state.accountId || !accounts.some((a) => a.id === state.accountId)) state.accountId = data.account?.id ?? null;
  return true;
}
async function start() {
  await load();
  render();
}

// A password box that can fill itself with a strong one. It is shown, so it can be written down.
function passwordField(label, help) {
  const input = h('input', { type: 'password', required: true, minLength: 7, maxLength: 200, autocomplete: 'new-password' });
  const make = h('button', { type: 'button', onclick: () => {
    const letters = 'abcdefghjkmnpqrstuvwxyz23456789';
    const pick = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => letters[n % letters.length]).join('');
    input.value = [pick(), pick()].join('-');
    input.type = 'text';
    notify('Write this password down before you save.');
  } }, 'Make a password for me');
  return { input, box: h('div', { className: 'stack' }, field(label, input, help), h('div', {}, make)) };
}

function addAccount() {
  const name = h('input', { required: true, maxLength: 100 });
  const { input: password, box } = passwordField('Password for this business', 'At least 7 characters. Logging in with it opens only this business.');
  dialog('Add a business', h('div', { className: 'stack' }, field('Business name', name), box), 'Add business', async () => {
    const account = await api('POST', '/accounts', { name: name.value, password: password.value });
    Object.assign(state, { accountId: account.id, tab: 'documents', chatId: null, day: null });
    await start();
  });
}

function setPassword(account) {
  const { input: password, box } = passwordField('New password', 'At least 7 characters. Anyone logged in with the old one is logged out.');
  dialog(`Password for ${account.name}`, box, 'Save', async () => {
    await api('PUT', here('/password'), { password: password.value });
    await start();
    notify('Password saved.');
  });
}

// Shows what is already known at once, then checks for news.
const open = (change) => () => {
  Object.assign(state, change);
  render();
  load().then((fresh) => {
    if (!fresh || document.querySelector('dialog')) return;
    if (!shownFor(state.accountId) || state.tab === 'documents') render();
  }).catch((e) => notify(e.message, true));
};
const shownFor = (id) => root.querySelector('main')?.dataset.account === String(id);

function sidebar() {
  return h('aside', { className: 'side' },
    h('div', { className: 'brand' }, h('img', { src: 'icon.svg', alt: '' }), 'Reply Desk'),
    h('nav', { 'aria-label': 'Businesses' }, state.accounts.map((a) =>
      h('button', { className: 'account', 'aria-current': a.id === state.accountId ? 'page' : null, onclick: open({ accountId: a.id, chatId: null, day: null }) },
        h('span', {}, a.name),
        h('span', {}, a.flagged ? `${a.flagged} need${a.flagged === 1 ? 's' : ''} you` : a.enabled ? 'Replying' : 'Off')))),
    state.owner && h('div', { className: 'foot' },
      h('button', { className: 'add', onclick: addAccount }, 'Add a business')),
    h('button', { className: 'out', onclick: action(async () => { await api('POST', '/logout'); showLogin(); }) }, 'Log out'));
}

function render() {
  stopPolling();
  delete root.dataset.edited;
  if (!state.accountId) {
    root.replaceChildren(h('div', { className: 'shell' }, sidebar(), h('main', {}, h('div', { className: 'panel' },
      h('h1', {}, 'Add your first business'),
      h('p', { className: 'muted' }, 'Then upload its documents and try the assistant before connecting Facebook or Instagram.'),
      h('div', {}, h('button', { className: 'primary', onclick: addAccount }, 'Add a business'))))));
    return;
  }
  const data = state.saved[state.accountId];
  if (!data) {
    root.replaceChildren(h('div', { className: 'shell' }, sidebar(), h('main', {}, h('p', { className: 'empty' }, 'Loading…'))));
    return;
  }
  const { account } = data;
  const view = { dashboard: dashboardView, documents: documentsView, test: testView, inbox: inboxView, history: historyView, settings: settingsView }[state.tab](account, data);
  const toggle = h('input', { type: 'checkbox', role: 'switch', checked: Boolean(account.enabled), onchange: async () => {
    try {
      await api('PUT', here(), { ...account, enabled: toggle.checked });
      notify(toggle.checked ? 'Automatic replies are on.' : 'Automatic replies are off.');
      await start();
    } catch (error) { toggle.checked = !toggle.checked; notify(error.message, true); }
  } });
  // One small switch for each place, below the main one.
  const small = (platform) => {
    const connected = platform === 'google' ? Boolean(data.google.title) : account.connections.some((c) => c.platform === platform);
    const on = account[`${platform}_from`] !== null;
    const input = h('input', { type: 'checkbox', role: 'switch', checked: connected && on, disabled: !connected, onchange: async () => {
      try {
        await api('PUT', here(`/platforms/${platform}`), { on: input.checked });
        notify(`${platform === 'google' ? 'Google review' : PLATFORM[platform]} replies are ${input.checked ? 'on' : 'off'}.`);
        await start();
      } catch (error) { input.checked = !input.checked; notify(error.message, true); }
    } });
    return h('label', { className: 'switch small' }, input, PLATFORM[platform], !connected && h('span', { className: 'muted' }, '(not connected)'));
  };
  const places = h('div', { className: account.enabled ? 'places' : 'places off', role: 'group', 'aria-label': 'Where the assistant replies' },
    small('facebook'), small('instagram'), small('google'),
    !account.enabled && h('span', { className: 'muted small' }, 'The main switch is off, so nothing is answered.'));
  root.replaceChildren(h('div', { className: 'shell' }, sidebar(), h('main', { 'data-account': account.id }, [
    h('div', { className: 'head' }, h('h1', {}, account.name),
      h('div', { className: 'row' }, h('label', { className: 'switch' }, toggle, account.enabled ? 'Automatic replies on' : 'Automatic replies off'),
        h('button', { onclick: () => connections(account, data) }, 'Connections', (account.connections.some((c) => c.error) || account.google_problem) && h('span', { className: 'tag bad' }, 'Problem')))),
    places,
    h('div', { className: 'tabs', role: 'tablist' }, Object.entries(TABS).map(([key, label]) =>
      h('button', { role: 'tab', 'aria-selected': String(key === state.tab), onclick: open({ tab: key }) }, label))),
    ['dashboard', 'documents'].includes(state.tab) && setupGuide(account, data), view].filter(Boolean))));
  if (state.tab === 'inbox') pollInbox();
  root.querySelector('.chat')?.scrollTo(0, 1e6);
}

// Leads a new business through setup, one step at a time. It goes away once everything is done.
const ABOUT = 'About ';
function setupGuide(account, { documents, ai }) {
  const steps = [
    ['Business details', 'Your numbers, location and what you do.', account.phone || account.whatsapp, 'Fill in details', () => askDetails(account)],
    ['Documents', 'Add price lists, products and services, so the assistant can answer from them.', documents.some((d) => !d.name.startsWith(ABOUT)), 'Add documents', () => {
      open({ tab: 'documents' })();
      root.querySelector('.teach textarea').focus();
    }],
    ['AI key', 'The assistant needs it to write replies.', ai.label, 'Add key', () => addAiKey(account)],
    ['Facebook or Instagram', 'Connect the page where customers write to you.', account.connections.length, 'Connect', () => connections(account, state.saved[account.id])],
  ];
  const next = steps.findIndex(([, , done]) => !done);
  if (next < 0) return null;
  return h('section', { className: 'panel setup' },
    h('div', {}, h('h2', {}, `Set up ${account.name}`), h('p', { className: 'muted small' }, `${steps.filter(([, , done]) => done).length} of ${steps.length} done. After that, ask a few questions in Test chat.`)),
    h('ol', {}, steps.map(([title, text, done, label, go], i) => h('li', { className: done ? 'done' : '' },
      h('div', {}, h('strong', {}, title), h('div', { className: 'muted small' }, done ? 'Done' : text)),
      !done && h('button', { className: i === next ? 'primary' : '', onclick: go }, label)))));
}

function askDetails(account) {
  const box = (type, value, placeholder) => h('input', { type, value, placeholder });
  const phone = box('tel', account.phone, '+91 98765 43210');
  const whatsapp = box('tel', account.whatsapp, '+91 98765 43210');
  const map = box('url', account.map_url, 'https://maps.app.goo.gl/...');
  const website = box('url', account.website, 'https://');
  const assistantName = h('input', { maxLength: 40, value: account.assistant_name, placeholder: 'Preethi' });
  const [work, address, hours] = [h('textarea', { rows: 3, maxLength: 2000 }), h('input', { maxLength: 300 }), h('input', { maxLength: 200, placeholder: 'Monday to Saturday, 9:30 am to 7:30 pm' })];
  phone.required = true;
  dialog(`About ${account.name}`, h('div', { className: 'stack' },
    field('What does this business do?', work, 'Services, products and anything you do not do.'),
    field('Address', address), field('Opening hours', hours),
    field('Phone number', phone), field('WhatsApp number', whatsapp), field('Google Maps link', map), field('Website', website),
    field('Assistant\'s name', assistantName, 'Customers see this name in replies.')), 'Save', async () => {
    const password = await passwordAgain();
    await api('PUT', here(), { ...account, enabled: Boolean(account.enabled), phone: phone.value, whatsapp: whatsapp.value,
      map_url: map.value, website: website.value, assistant_name: assistantName.value }, password);
    const about = [['What we do', work], ['Address', address], ['Opening hours', hours]].filter(([, x]) => x.value.trim()).map(([label, x]) => `${label}: ${x.value.trim()}`);
    if (about.length) await api('POST', here('/documents/text'), { text: [`${ABOUT}${account.name}`, ...about].join('\n') }, password);
    await start();
    notify('Saved.');
  });
}

// Documents
const PART_SIZE = 4 * 1024 * 1024;
async function sendFile(file, keep, password) {
  if (file.size > 5 * PART_SIZE) throw new Error(`${file.name} is larger than 20 MB.`);
  const upload = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
  const parts = Math.max(1, Math.ceil(file.size / PART_SIZE));
  for (let part = 0; part < parts; part++) {
    const query = new URLSearchParams({ upload, name: file.name, part, parts, ...(keep && { keep: '1' }) });
    await api('POST', here(`/documents/file?${query}`), file.slice(part * PART_SIZE, (part + 1) * PART_SIZE), password);
  }
}

// Asks which of two things to do. Closing the box means neither.
function choose(title, text, first, second) {
  return new Promise((resolve) => {
    let picked = null;
    const pick = (value) => () => { picked = value; box.close(); };
    const box = h('dialog', { onclose: () => { box.remove(); resolve(picked); } }, h('div', { className: 'stack' }, h('h2', {}, title), h('p', {}, text),
      h('div', { className: 'row' }, h('button', { className: 'primary', onclick: pick('first') }, first), h('button', { onclick: pick('second') }, second),
        h('button', { onclick: pick(null) }, 'Skip this file'))));
    document.body.append(box);
    box.showModal();
  });
}

const drafts = {};
const KIND = { file: 'File', link: 'Web page', note: 'Typed by you' };
function documentsView(account, { documents }) {
  const picker = h('input', { type: 'file', multiple: true, hidden: true, accept: '.pdf,.docx,.xlsx,.csv,.txt,.md', onchange: () => upload([...picker.files]) });
  const add = h('button', { type: 'button', onclick: () => picker.click() }, 'Add files');
  async function upload(files) {
    if (!files.length) return;
    let password;
    try { password = await passwordAgain(); } catch (error) { picker.value = ''; notify(error.message, true); return; }
    add.disabled = true;
    add.textContent = 'Reading files…';
    const problems = [];
    let count = 0;
    for (const file of files) {
      const known = state.saved[account.id].documents.some((d) => d.name === file.name);
      const answer = known ? await choose(`You already have ${file.name}`, 'Keep both, or replace the old one with this one?', 'Keep both', 'Replace the old one') : 'second';
      if (!answer) continue;
      try { await sendFile(file, answer === 'first', password); count++; } catch (error) { problems.push(error.message); }
    }
    await start();
    if (problems.length) notify(problems.join(' '), true);
    else if (count) notify(count === 1 ? 'Document added.' : `${count} documents added.`);
  }
  const text = h('textarea', { rows: 5, maxLength: 1500000, value: drafts[account.id] ?? '', 'aria-label': 'Teach the assistant',
    placeholder: 'Type or paste anything: prices, offers, rules for replies, or a link to a web page', oninput: () => { drafts[account.id] = text.value; } });
  const drop = h('form', { className: 'panel teach',
    ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); },
    ondragleave: () => drop.classList.remove('over'),
    ondrop: (e) => { drop.classList.remove('over'); if (e.dataTransfer.files.length) { e.preventDefault(); upload([...e.dataTransfer.files]); } },
    onsubmit: action(async () => {
      if (!text.value.trim()) throw new Error('Type something first, or add a file.');
      const { added, problems } = await api('POST', here('/documents/text'), { text: text.value });
      drafts[account.id] = '';
      await start();
      if (problems.length) notify(problems.join(' '), true);
      else notify(added.length === 1 ? 'Saved. The assistant knows it now.' : `Saved ${added.length} things. The assistant knows them now.`);
    }) },
  h('h2', {}, 'Teach the assistant'), text, picker,
  h('div', { className: 'row' }, h('button', { className: 'primary' }, 'Save'), add,
    h('span', { className: 'muted small' }, 'You can also drop files here. PDF, Word, Excel, CSV or text, up to 20 MB each. Put each link on its own line.')));

  return h('div', { className: 'stack' }, drop,
    h('section', { className: 'panel' },
      h('h2', {}, 'What the assistant knows'),
      documents.length
        ? h('ul', { className: 'list' }, documents.map((d) => h('li', {},
          h('div', {}, h('button', { className: 'link', onclick: action(() => viewDocument(d.id)) }, d.name),
            h('div', { className: 'muted small' }, `${KIND[d.kind]}, updated ${time(d.updated_at)}`)),
          h('button', { className: 'link danger', 'aria-label': `Delete ${d.name}`, onclick: () => dialog(`Delete ${d.name}?`,
            h('p', {}, 'The assistant will stop using it straight away. This cannot be undone.'), 'Delete', async () => {
              await api('DELETE', here(`/documents/${d.id}`));
              await start();
            }, true) }, 'Delete'))))
        : h('p', { className: 'muted' }, 'Nothing yet. Until you add documents, every product question goes to your team.')));
}

async function viewDocument(id) {
  const d = await api('GET', here(`/documents/${id}`));
  const text = h('textarea', { rows: 16, value: d.text, maxLength: 1500000 });
  dialog(d.name, field('This is the text the assistant reads', text, 'You can correct it here.'), 'Save changes', async () => {
    await api('PUT', here(`/documents/${id}`), { text: text.value });
    await start();
    notify('Saved.');
  });
}

// Test chat
const OUTCOME = {
  missing: 'Not fully covered by your documents. In a real chat, this would be flagged for you.',
  handover: 'In a real chat, this would be flagged for you. The assistant keeps replying.',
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

function testView(account) {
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
function inboxView(account, { conversations }) {
  const list = h('div', { className: 'people' });
  const chat = h('section', { className: 'panel' });
  drawPeople(list, conversations.filter((c) => c.flag || !state.flagged));
  drawChat(chat, state.chats[state.chatId]);
  return h('div', { className: 'inbox' }, list, chat);
}

async function getPeople() {
  const day = state.inboxDay;
  const [people, counts] = await Promise.all([
    api('GET', here(`/conversations?offset=${zoneOffset()}${state.flagged ? '&flagged=1' : ''}${day ? `&day=${day}` : ''}`)),
    day && api('GET', here(`/counts/${day}?offset=${zoneOffset()}`)),
  ]);
  return Object.assign(people, { counts });
}
async function getChat() {
  const id = state.chatId;
  return id ? (state.chats[id] = await api('GET', here(`/conversations/${id}`))) : undefined;
}

function drawPeople(box, people) {
  const signature = JSON.stringify([people, people.counts, state.chatId, state.flagged, state.inboxDay]);
  if (box.dataset.signature === signature) return;
  box.dataset.signature = signature;
  const scroll = box.querySelector('.scroll')?.scrollTop ?? 0;
  box.replaceChildren(
    h('div', { className: 'row' }, h('label', { className: 'switch' },
      h('input', { type: 'checkbox', checked: state.flagged, onchange: (e) => open({ flagged: e.target.checked })() }), 'Only chats that need me')),
    h('div', { className: 'row' }, dayPicker(state.inboxDay, (day) => open({ inboxDay: day })()),
      state.inboxDay && h('button', { onclick: open({ inboxDay: null }) }, 'Show all'),
      state.inboxDay && people.counts && h('p', { className: 'small' }, countLine(people.counts))),
    h('div', { className: 'scroll' }, people.length ? people.map((c) =>
      h('button', { className: 'person', 'aria-current': c.id === state.chatId ? 'true' : null, onclick: open({ chatId: c.id }) },
        h('span', { className: 'who' }, logo(c.platform), h('strong', {}, c.customer_name || 'Customer')),
        h('span', { className: 'muted small' }, time(c.updated_at)),
        h('span', {}, c.preview ?? ''),
        c.flag && h('span', { className: 'flag' }, 'Needs you')))
      : h('p', { className: 'empty' }, state.inboxDay ? 'No chats on this day.' : state.flagged ? 'No chats need you right now.' : 'Customer messages will appear here once a page is connected.')));
  box.querySelector('.scroll').scrollTop = scroll;
}

function drawChat(box, c) {
  if (!state.chatId) { box.replaceChildren(h('p', { className: 'empty' }, 'Choose a chat to read it.')); return; }
  if (!c) { box.replaceChildren(h('p', { className: 'empty' }, 'Loading…')); return; }
  const signature = JSON.stringify(c);
  if (box.dataset.signature === signature) return;
  box.dataset.signature = signature;
  const old = box.querySelector('.send input');
  const oldChat = box.querySelector('.chat');
  const atEnd = !oldChat || oldChat.scrollHeight - oldChat.scrollTop - oldChat.clientHeight < 60;
  const input = h('input', { 'aria-label': 'Reply', placeholder: 'Write a reply', maxLength: 4000, autocomplete: 'off', value: old?.value ?? '' });
  const change = (path, body) => action(async () => { await api('POST', here(`/conversations/${c.id}${path}`), body); await Promise.all([getChat(), load()]); render(); });
  const chat = h('div', { className: 'chat' }, c.messages.map(bubble));
  const typing = document.activeElement === old && old;
  box.replaceChildren(
    h('div', { className: 'row between' },
      h('div', {}, h('h2', {}, c.customer_name || 'Customer'),
        h('p', { className: 'muted small' }, c.blocked_until > Date.now() ? `No automatic replies until ${new Date(c.blocked_until).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}` : c.mode === 'ai' ? 'The assistant is handling this chat' : c.paused_until ? 'Your team replied, so the assistant is waiting 3 minutes' : 'Your team is handling this chat')),
      h('div', { className: 'row' },
        h('button', { className: 'link danger', onclick: () => dialog(`Delete this chat with ${c.customer_name || 'this customer'}?`,
          h('p', {}, 'Every message in this chat is removed from the portal for good. The chat in Facebook or Instagram stays as it is.'), 'Delete chat', async () => {
            await api('DELETE', here(`/conversations/${c.id}`));
            state.chatId = null;
            render();
            notify('Chat deleted.');
          }, true) }, 'Delete chat'),
        c.blocked_until > Date.now() ? h('button', { onclick: change('/mode', { mode: 'ai' }) }, 'Allow replies again')
          : c.mode === 'ai' ? h('button', { onclick: change('/mode', { mode: 'human' }) }, 'Take over')
          : h('button', { onclick: change('/mode', { mode: 'ai' }) }, 'Hand back to assistant'))),
    ...(c.flag ? [h('div', { className: 'warning row between' }, h('span', {}, c.flag), h('button', { onclick: change('/resolve') }, 'Mark as done'))] : []),
    chat,
    h('form', { className: 'send', onsubmit: action(async () => {
      if (!input.value.trim()) return;
      try {
        await api('POST', here(`/conversations/${c.id}/reply`), { text: input.value });
        input.value = '';
      } finally { drawChat(box, await getChat()); }
    }) }, input, h('button', { className: 'primary' }, 'Send')),
    h('p', { className: 'muted small' }, c.mode === 'ai' ? 'If you reply, the assistant leaves this chat to you for 3 minutes.'
      : 'After you hand back, the assistant answers from the customer\'s next message.'));
  if (typing) input.focus();
  chat.scrollTop = atEnd ? 1e6 : oldChat.scrollTop;
}

function pollInbox() {
  let stopped = false;
  const list = root.querySelector('.people');
  const chat = root.querySelector('.inbox .panel');
  const refresh = async () => {
    if (document.hidden || stopped) return;
    try {
      const [people, c] = await Promise.all([getPeople(), getChat()]);
      if (stopped) return;
      drawPeople(list, people);
      drawChat(chat, c);
    } catch { /* tried again in a few seconds */ }
  };
  const timer = setInterval(refresh, 4000);
  refresh();
  stopPolling = () => { stopped = true; clearInterval(timer); };
}

// History: what was said on each day
const dayName = (day) => new Date(`${day}T00:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// How the assistant is doing: totals first, then every reply with a green or red tag that opens to show the chat.
const PERIOD = { day: 'Today', week: 'Last 7 days', month: 'Last 30 days' };
const ONLY = { all: 'All', complicated: 'Complicated', good: 'Good' };
async function downloadContacts() {
  const { name, file } = await api('POST', here(`/contacts/download?offset=${zoneOffset()}`));
  const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(file), (c) => c.charCodeAt(0))], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  notify(`${name} was downloaded.`);
}
function dashboardView(account) {
  const box = h('div', { className: 'stack' });
  const picked = new Set();
  const named = () => PERIOD[state.period];
  const key = () => `${account.id} ${state.period} ${state.only}`;
  const show = (change) => () => { Object.assign(state, change); picked.clear(); draw(); read(new Event('open')); };
  const draw = () => {
    const known = state.boards[key()];
    const totals = known?.totals ?? state.totals?.[account.id];
    const rows = known?.replies ?? [];
    const id = (r) => `${r.source} ${r.id}`;
    const cards = h('div', { className: 'totals' }, Object.entries(PERIOD).map(([period, label]) => {
      const t = totals?.[period];
      return h('button', { className: 'total', 'aria-pressed': String(state.period === period), onclick: show({ period }) },
        h('span', { className: 'muted' }, label), h('strong', {}, t ? String(t.replies) : '…'), h('span', { className: 'small' }, t?.replies === 1 ? 'reply' : 'replies'),
        t && h('span', { className: 'row' }, h('span', { className: 'tag good' }, `${t.replies - t.complicated} good`),
          h('span', { className: t.complicated ? 'tag bad' : 'tag' }, `${t.complicated} complicated`)));
    }));
    const remove = h('button', { className: 'danger', onclick: () => dialog(`Delete ${count(picked.size, 'entry', 'entries')} from the Dashboard?`,
      h('p', {}, 'They no longer show or count here, and this cannot be undone. The chats stay in the Inbox, and nothing is removed from Facebook, Instagram or Google.'), 'Delete', async () => {
        const entries = rows.filter((r) => picked.has(id(r))).map((r) => ({ id: r.id, source: r.source }));
        await api('POST', `/accounts/${account.id}/dashboard/delete`, { entries });
        picked.clear();
        state.boards = {};
        await read(new Event('open'));
        notify('Deleted from the Dashboard.');
      }, true) });
    const boxes = rows.map((r) => h('input', { type: 'checkbox', 'aria-label': `Select ${r.customer_name || 'Customer'}`, checked: picked.has(id(r)),
      onchange: (e) => { if (e.target.checked) picked.add(id(r)); else picked.delete(id(r)); chosen(); } }));
    const every = h('input', { type: 'checkbox', onchange: () => { rows.forEach((r) => (every.checked ? picked.add(id(r)) : picked.delete(id(r)))); boxes.forEach((b) => { b.checked = every.checked; }); chosen(); } });
    const chosen = () => {
      remove.disabled = !picked.size;
      remove.textContent = picked.size ? `Delete selected (${picked.size})` : 'Delete selected';
      every.checked = rows.length > 0 && rows.every((r) => picked.has(id(r)));
    };
    chosen();
    const person = (r) => {
      const input = h('input', { type: 'checkbox', role: 'switch', checked: Boolean(r.complicated), onchange: async () => {
        try {
          await api('POST', `/accounts/${account.id}/dashboard/person`, { id: r.id, source: r.source, needs: input.checked });
          state.boards = {};
          notify(input.checked ? 'Marked as complicated. Your team should handle it.' : 'Marked as handled.');
          await Promise.all([read(new Event('open')), load()]);
        } catch (error) { input.checked = !input.checked; notify(error.message, true); }
      } });
      return h('label', { className: 'switch small' }, input, 'Needs a person', h('span', { className: 'muted' }, r.complicated ? 'Turn off once your team has handled it.' : 'Turn on if your team should look at it.'));
    };
    const list = !known ? h('p', { className: 'empty' }, 'Loading…')
      : !rows.length ? h('p', { className: 'empty' }, state.only === 'complicated' ? 'Nothing complicated. All good.' : 'No replies here.')
        : h('div', {},
          h('div', { className: 'row between chosen' }, h('label', { className: 'row' }, every, 'Select all'), remove),
          rows.map((r, i) => h('div', { className: 'reply' }, boxes[i], h('details', {},
            h('summary', {}, logo(r.platform), h('span', { className: r.complicated ? 'tag bad' : 'tag good' }, r.complicated ? 'Complicated' : r.problem ? 'Handled' : 'Good'),
              h('strong', {}, r.customer_name || 'Customer'), r.stars && stars(r.stars), h('span', { className: 'line' }, r.question || r.text),
              h('span', { className: 'when' }, `${{ comment: 'Comment', review: 'Review', message: 'Message' }[r.kind]}, ${time(r.created_at)}`)),
            h('div', { className: 'talk' }, person(r), r.problem && h('p', { className: 'warning small' }, r.problem),
              r.question && bubble({ author: 'customer', text: r.question, created_at: r.created_at, status: 'done', sources: [], buttons: [] }),
              bubble({ author: 'ai', text: r.text, created_at: r.created_at, status: 'done', sources: [], buttons: [] }),
              r.conversation_id && h('div', {}, h('button', { onclick: open({ tab: 'inbox', chatId: r.conversation_id, inboxDay: null }) }, 'Open in Inbox')))))),
          rows.length === 200 && h('p', { className: 'muted small' }, 'Showing the newest 200.'));
    box.replaceChildren(cards, h('section', { className: 'panel' },
      h('div', { className: 'row between' },
        h('div', {}, h('h2', {}, `Replies, ${named() ? named().toLowerCase() : dayName(state.period)}`),
          known?.counts && h('p', { className: 'muted small' }, `Received and sent: ${countLine(known.counts)}`),
          h('p', { className: 'muted small' }, 'Complicated means a person from your team should handle it.')),
        h('div', { className: 'row' }, dayPicker(named() ? null : state.period, (day) => show({ period: day ?? 'day' })()),
          Object.entries(ONLY).map(([only, label]) => h('button', { 'aria-pressed': String(state.only === only), onclick: show({ only }) }, label)))), list),
    h('section', { className: 'panel' },
      h('div', { className: 'row between' }, h('div', {}, h('h2', {}, 'Names and mobile numbers'), h('p', { className: 'muted small' }, 'Everyone who shared a mobile number in a chat, newest first. Deleting a chat removes its number here too.')),
        known?.contacts.length > 0 && h('button', { onclick: action(downloadContacts) }, 'Download Excel')),
      !known ? h('p', { className: 'empty' }, 'Loading…') : !known.contacts.length ? h('p', { className: 'empty' }, 'No numbers yet.')
        : h('div', { className: 'contacts' }, h('table', {},
          h('thead', {}, h('tr', {}, ['Name', 'Mobile number', 'Service', 'From', 'Shared', ''].map((title) => h('th', { scope: 'col' }, title)))),
          h('tbody', {}, known.contacts.map((c) => h('tr', {},
            h('td', {}, c.name || 'Name not given'), h('td', {}, h('a', { href: `tel:${c.mobile}` }, c.mobile.replace(/^(\+91)(\d{5})/, '$1 $2 '))),
            h('td', {}, c.service || ''), h('td', {}, logo(c.platform)), h('td', {}, time(c.mobile_at)),
            h('td', {}, h('button', { onclick: open({ tab: 'inbox', chatId: c.id, inboxDay: null }) }, 'Open chat')))))))));
  };
  const read = action(async () => {
    const wanted = key();
    const board = await api('GET', `/accounts/${account.id}/dashboard?period=${state.period}&only=${state.only}&offset=${zoneOffset()}`);
    state.boards[wanted] = board;
    (state.totals ??= {})[account.id] = board.totals;
    if (wanted === key()) draw();
  });
  draw();
  read(new Event('open'));
  return box;
}

function historyView(account) {
  const list = h('div', { className: 'people' });
  const chats = h('section', { className: 'panel' });
  const zone = `?offset=${-new Date().getTimezoneOffset()}`;
  const known = state.days[account.id] ??= { chats: {} };
  const draw = () => {
    const { days } = known;
    if (!days) { list.replaceChildren(h('p', { className: 'empty' }, 'Loading…')); return; }
    const day = days.some((d) => d.day === state.day) ? state.day : days[0]?.day;
    list.replaceChildren(h('div', { className: 'scroll' }, days.length ? days.map((d) =>
      h('button', { className: 'person', 'aria-current': d.day === day ? 'true' : null, onclick: () => { state.day = d.day; draw(); read(new Event('open')); } },
        h('strong', {}, dayName(d.day)),
        h('span', { className: 'muted small' }, `${count(d.customers, 'customer')}, ${count(d.received, 'message')}`),
        h('span', { className: 'small' }, `${count(d.assistant, 'reply', 'replies')} by the assistant${d.team ? `, ${d.team} by your team` : ''}`)))
      : h('p', { className: 'empty' }, 'Each day\'s chats will appear here.')));
    const messages = known.chats[day];
    if (!day) { chats.replaceChildren(h('p', { className: 'empty' }, 'No chats yet.')); return; }
    if (!messages) { chats.replaceChildren(h('p', { className: 'empty' }, 'Loading…')); return; }
    const people = Map.groupBy(messages, (m) => m.conversation_id);
    chats.replaceChildren(h('h2', {}, dayName(day)), ...[...people].map(([id, all]) => h('details', { className: 'day', open: people.size === 1 },
      h('summary', {}, logo(all[0].platform), h('strong', {}, all[0].customer_name || 'Customer'), ` ${count(all.length, 'message')}`),
      h('div', { className: 'talk' }, all.map(bubble)),
      h('div', {}, h('button', { onclick: open({ tab: 'inbox', chatId: id }) }, 'Open in Inbox')))));
  };
  const read = action(async () => {
    known.days = await api('GET', `/accounts/${account.id}/history${zone}`);
    const day = known.days.some((d) => d.day === state.day) ? state.day : known.days[0]?.day;
    if (day) known.chats[day] = await api('GET', `/accounts/${account.id}/history/${day}${zone}`);
    draw();
  });
  draw();
  read(new Event('open'));
  return h('div', { className: 'inbox' }, list, chats);
}

// Settings
// Replies under posts, with the latest ones so the owner can see they work.
function commentsPanel(account) {
  const on = account.comments_since !== null;
  const latest = h('div', {});
  if (on) api('GET', here('/comments')).then((comments) => latest.replaceChildren(comments.length
    ? h('details', {}, h('summary', {}, `Latest comments (${comments.length})`), h('ul', { className: 'list' }, comments.map((c) => h('li', {}, h('div', {},
      h('strong', {}, c.customer_name || 'Customer'), h('span', { className: 'muted small' }, ` ${PLATFORM[c.platform]}, ${time(c.created_at)}`),
      h('div', {}, c.text || 'Deleted'),
      c.public_text && h('div', { className: 'small' }, `Reply: ${c.public_text}`),
      c.private_text && Boolean(c.messaged) && h('div', { className: 'small' }, `DM: ${c.private_text}`),
      c.problem && h('div', { className: 'warning small' }, c.problem),
      c.status !== 'done' && h('div', { className: 'muted small' }, 'Replying…'))))))
    : h('p', { className: 'muted small' }, 'New comments will appear here.')), () => {});
  const change = action(async () => {
    const { problems } = await api('PUT', here('/comments'), { on: !on });
    await start();
    if (!problems.length) { notify(on ? 'Comment replies are off.' : 'Comment replies are on.'); return; }
    dialog('Meta needs one more permission', h('div', {}, h('p', {}, 'Comment replies are on, but Meta did not accept this yet:'),
      ...problems.map((p) => h('p', { className: 'warning small' }, p))), 'OK', async () => {});
  });
  return h('section', { className: 'panel' },
    h('div', { className: 'row between' },
      h('div', {}, h('h2', {}, 'Comment replies'), h('p', { className: 'muted small' }, on
        ? 'On. Every new comment on your posts and videos gets a short reply, and the details go in a DM.'
        : 'Off. When on, every new comment on your posts and videos gets a short reply, and the details go in a DM.')),
      h('button', { className: on ? '' : 'primary', onclick: change }, on ? 'Turn off' : 'Turn on')),
    on && account.comments_problem && h('p', { className: 'warning small' }, account.comments_problem),
    latest);
}

// The AI key, the pages and the app secrets, opened from the button at the top right.
function connections(account, { ai, google, sheet }) {
  const { webhook, owner } = state;
  // Each button closes this list first, so it never shows something old afterwards.
  const then = (go) => () => { box.close(); go(); };
  const connection = (platform) => {
    const c = account.connections.find((x) => x.platform === platform);
    return h('li', {},
      h('div', {}, h('div', { className: 'who' }, logo(platform), h('strong', {}, PLATFORM[platform])),
        h('div', { className: 'muted small' }, c ? `Connected to ${c.name}` : 'Not connected'),
        c?.error && h('div', { className: 'warning small' }, c.error)),
      c ? h('button', { type: 'button', className: 'danger', onclick: then(() => dialog(`Disconnect ${c.name}?`,
        h('p', {}, 'The assistant will stop replying there. Past chats stay in the inbox.'), 'Disconnect', async () => {
          await api('DELETE', here(`/connections/${platform}`));
          await start();
        }, true)) }, 'Disconnect')
        : h('button', { type: 'button', onclick: then(() => connect(platform)) }, 'Connect'));
  };
  const copy = (label, value) => h('div', { className: 'row' }, h('span', { className: 'small' }, label), h('code', {}, value),
    h('button', { type: 'button', onclick: action(async () => { await navigator.clipboard.writeText(value); notify('Copied.'); }) }, 'Copy'));

  const secrets = owner && [webhook.metaSecretSet && 'Facebook', webhook.instagramSecretSet && 'Instagram'].filter(Boolean);
  const box = dialog('Connections', h('div', { className: 'stack' },
    h('ul', { className: 'list' },
      h('li', {}, h('div', {}, h('strong', {}, 'AI key'), h('div', { className: 'muted small' }, ai.label
        ? `Connected to ${ai.label} (${ai.model}). It is saved, so you never need to add it again.`
        : 'The assistant needs this to write replies. You add it only once.')),
      h('button', { type: 'button', className: ai.label ? '' : 'primary', onclick: then(() => addAiKey(account)) }, ai.label ? 'Change key' : 'Add key')),
      connection('facebook'), connection('instagram'),
      h('li', {}, h('div', {}, h('div', { className: 'who' }, logo('google'), h('strong', {}, 'Google reviews')),
        h('div', { className: 'muted small' }, google.title ? `Connected to ${google.title}` : google.signedIn ? 'Signed in. Choose your profile.'
          : google.ready ? 'Not connected' : owner ? 'Add your Google app details first.' : 'The owner has to set this up first.'),
        account.google_problem && h('div', { className: 'warning small' }, account.google_problem)),
      google.signedIn ? h('div', { className: 'row' }, !google.title && h('button', { type: 'button', className: 'primary', onclick: then(() => chooseProfile(account)) }, 'Choose'),
        h('button', { type: 'button', className: 'danger', onclick: then(() => dialog('Disconnect Google?', h('p', {}, 'New reviews will not be answered. Replies already on Google stay there.'), 'Disconnect', async () => {
          await api('DELETE', here('/google'));
          await start();
        }, true)) }, 'Disconnect'))
        : google.ready ? h('button', { type: 'button', onclick: then(action(async () => { location.href = (await api('POST', here('/google/start'))).url; })) }, 'Connect')
          : owner && h('button', { type: 'button', onclick: then(() => addGoogleApp(google)) }, 'Add')),
      h('li', {}, h('div', {}, h('strong', {}, 'Google Sheet'), h('div', { className: 'muted small' }, sheet.connected
        ? 'Connected. New names and mobile numbers are added within a few minutes.' : 'Adds new names and mobile numbers to your sheet by itself.'),
      sheet.problem && h('div', { className: 'warning small' }, sheet.problem)),
      sheet.connected ? h('button', { type: 'button', className: 'danger', onclick: then(() => dialog('Disconnect the Google Sheet?', h('p', {}, 'New numbers will no longer be added. Rows already in the sheet stay there.'), 'Disconnect', async () => {
        await api('DELETE', here('/sheet'));
        await start();
      }, true)) }, 'Disconnect') : h('button', { type: 'button', onclick: then(connectSheet) }, 'Connect')),
      owner && h('li', {}, h('div', {}, h('strong', {}, 'Facebook and Instagram secret keys'), h('div', { className: 'muted small' }, secrets.length
        ? `Saved: ${secrets.join(' and ')}.` : 'Messages cannot arrive until you add your Meta app secrets.')),
      h('button', { type: 'button', onclick: then(addMetaSecrets) }, secrets.length ? 'Change' : 'Add'))),
    owner && h('details', {}, h('summary', {}, 'Webhook details for your Meta app'),
      h('div', { className: 'stack' }, copy('Callback URL', webhook.callbackUrl), copy('Verify token', webhook.verifyToken)))));
}

async function connectSheet() {
  try {
    const password = await passwordAgain();
    const { script } = await api('POST', here('/sheet/script'), undefined, password);
    const url = h('input', { type: 'url', required: true, autocomplete: 'off', placeholder: 'https://script.google.com/macros/s/.../exec' });
    dialog('Connect a Google Sheet', h('div', { className: 'stack' }, h('ol', { className: 'steps' },
      h('li', {}, 'Copy this code. ', h('button', { type: 'button', onclick: action(async () => { await navigator.clipboard.writeText(script); notify('Copied.'); }) }, 'Copy code')),
      h('li', {}, 'In your Google Sheet, open Extensions, then Apps Script. Replace everything there with the code and save.'),
      h('li', {}, 'Press Deploy, New deployment, and choose Web app. Set "Execute as" to Me and "Who has access" to Anyone. Deploy and allow access.'),
      h('li', {}, 'Copy the web app address and paste it here.')), field('Web app address', url)), 'Connect', async () => {
      await api('PUT', here('/sheet'), { url: url.value.trim() }, password);
      await start();
      notify('Connected. New names and numbers will be added to your sheet.');
    });
  } catch (error) { notify(error.message, true); }
}

function addGoogleApp({ redirect }) {
  const clientId = h('input', { required: true, autocomplete: 'off' });
  const clientSecret = h('input', { type: 'password', required: true, autocomplete: 'off' });
  dialog('Add your Google app details', h('div', { className: 'stack' },
    h('p', { className: 'muted small' }, 'From your Google Cloud project: APIs and services, then Credentials. The redirect address there must be exactly this one:'), h('code', {}, redirect),
    field('Client ID', clientId), field('Client secret', clientSecret, 'It is stored encrypted and never shown again.')), 'Save', async () => {
    await api('PUT', '/google-app', { clientId: clientId.value, clientSecret: clientSecret.value });
    await start();
    notify('Saved. Now connect Google.');
  });
}

async function chooseProfile(account) {
  try {
    const profiles = await api('GET', here('/google/locations'));
    if (!profiles.length) { notify('This Google login has no business profile. Connect with the one that manages it.', true); return; }
    const choice = h('select', {}, profiles.map((p) => h('option', { value: p.name }, p.address ? `${p.title}, ${p.address}` : p.title)));
    dialog(`Google profile of ${account.name}`, field('Which profile is it?', choice), 'Use this profile', async () => {
      const { title } = await api('PUT', here('/google/location'), { name: choice.value });
      await start();
      notify(`Connected to ${title}. Turn on Google reviews when you are ready.`);
    });
  } catch (error) { notify(error.message, true); }
}

// Coming back from Google's sign-in page.
async function backFromGoogle() {
  const came = new URLSearchParams(location.search).get('google');
  if (!came) return;
  history.replaceState(null, '', '/');
  if (!/^\d+$/.test(came)) { notify('Google was not connected. Open Connections and try again.', true); return; }
  await load(Number(came));
  state.accountId = Number(came);
  render();
  await chooseProfile(state.saved[came].account);
}

function settingsView(account) {
  const { owner } = state;
  const name = h('input', { required: true, maxLength: 100, value: account.name });
  const assistantName = h('input', { maxLength: 40, value: account.assistant_name, placeholder: 'Preethi' });
  const tone = h('input', { required: true, maxLength: 200, value: account.tone });
  const instructions = h('textarea', { maxLength: 4000, value: account.instructions, placeholder: 'For bulk orders, ask for their phone number and city.' });

  const phone = h('input', { type: 'tel', value: account.phone, placeholder: '+91 98765 43210' });
  const whatsapp = h('input', { type: 'tel', value: account.whatsapp, placeholder: '+91 98765 43210' });
  const map = h('input', { type: 'url', value: account.map_url, placeholder: 'https://maps.app.goo.gl/...' });
  const website = h('input', { type: 'url', value: account.website, placeholder: 'https://' });
  const booking = h('input', { maxLength: 200, value: account.booking_text });

  return h('div', { className: 'stack' },
    commentsPanel(account),
    owner && h('section', { className: 'panel' },
      h('div', { className: 'row between' },
        h('div', {}, h('h2', {}, 'Password for this business'), h('p', { className: 'muted small' }, account.has_password
          ? `Logging in with it opens only ${account.name}.`
          : `Not set yet. With its own password, a login opens only ${account.name}.`)),
        h('button', { className: account.has_password ? '' : 'primary', onclick: () => setPassword(account) }, account.has_password ? 'Change password' : 'Set password'))),
    h('form', { className: 'panel', onsubmit: action(async () => {
      await api('PUT', here(), { name: name.value, tone: tone.value, instructions: instructions.value, enabled: Boolean(account.enabled),
        phone: phone.value, whatsapp: whatsapp.value, map_url: map.value, website: website.value, assistant_name: assistantName.value, booking_text: booking.value });
      await start();
      notify('Saved.');
    }) },
    h('h2', {}, 'How the assistant writes'), field('Business name', name),
    field('Assistant\'s name', assistantName, 'Customers see this name in replies.'), field('Tone', tone),
    field('Extra guidance', instructions, 'Rules for every reply. Put prices and product facts in Documents.'),
    h('h2', {}, 'Contact buttons'), h('p', { className: 'muted' }, 'Customers can tap these when they ask for your number, WhatsApp or location.'),
    field('WhatsApp number', whatsapp), field('Phone number', phone), field('Google Maps link', map), field('Website', website),
    field('Book appointment message', booking, 'The Book appointment button opens WhatsApp with this already typed.'),
    h('div', {}, h('button', { className: 'primary' }, 'Save'))),
    owner && h('section', { className: 'panel' }, h('h2', {}, 'Delete this business'),
      h('p', { className: 'muted' }, 'Removes its documents, connections and chats for good.'),
      h('div', {}, h('button', { className: 'danger', onclick: action(async () => {
        const password = await passwordAgain(`Deleting ${account.name} needs the password you log in with.`);
        dialog('Are you sure?', h('p', {}, `${account.name} will be deleted with all its documents, connections and chats. This cannot be undone.`), `Yes, delete ${account.name}`, async () => {
          await api('DELETE', here(), undefined, password);
          Object.assign(state, { accountId: null, chatId: null, tab: 'dashboard' });
          await start();
          notify(`${account.name} was deleted.`);
        }, true);
      }) }, 'Delete business'))));
}

function addMetaSecrets() {
  const box = () => h('input', { type: 'password', autocomplete: 'off' });
  const [metaAppSecret, instagramAppSecret] = [box(), box()];
  dialog('Add your Meta app secrets', h('div', { className: 'stack' },
    field('Facebook app secret', metaAppSecret, 'In your Meta app: App settings, then Basic.'),
    field('Instagram app secret', instagramAppSecret, 'Only needed if your Meta app shows a separate one. Leave a box empty to keep what is saved.')), 'Save', async () => {
    await api('PUT', '/meta-secrets', { metaAppSecret: metaAppSecret.value, instagramAppSecret: instagramAppSecret.value });
    await start();
    notify('Saved.');
  });
}

function addAiKey(account) {
  const everyone = h('select', {}, h('option', { value: '' }, `Only ${account.name}`), h('option', { value: 'yes' }, 'Every business without its own key'));
  const service = h('select', {}, h('option', { value: 'gemini' }, 'Google Gemini (has a free option)'), h('option', { value: 'claude' }, 'Claude (paid)'));
  const key = h('input', { type: 'password', required: true, autocomplete: 'off' });
  dialog('Add your AI key', h('div', { className: 'stack' }, field('AI service', service),
    field('Key', key, 'Paste it here. It is checked, then stored encrypted.'),
    state.owner && field('Use it for', everyone)), 'Check and save', async () => {
    const result = await api('PUT', here('/ai'), { service: service.value, key: key.value, everyone: everyone.value === 'yes' });
    await start();
    notify(`Connected to ${result.label}.`);
  });
}

function connect(platform) {
  const token = h('input', { type: 'password', required: true, autocomplete: 'off' });
  dialog(`Connect ${PLATFORM[platform]}`, field(platform === 'facebook' ? 'Facebook access token' : 'Instagram access token', token,
    'From your Meta app. The setup guide shows where to find it. It is stored encrypted.'), 'Connect', async () => {
    const result = await api('POST', here('/connections'), { platform, token: token.value });
    await start();
    notify(result.problem ?? `Connected to ${result.name}.`);
  });
}

// Shows changes made on another device: when this page is opened again, and once a minute while it is in view.
async function catchUp() {
  if (document.hidden || !state.accountId || document.querySelector('dialog') || !root.querySelector('main')) return;
  const before = JSON.stringify(state.saved[state.accountId]) + JSON.stringify(state.accounts);
  const typing = () => root.contains(document.activeElement) && document.activeElement.matches('input:not([type=checkbox]), textarea');
  try {
    if (!await load()) return;
    const same = before === JSON.stringify(state.saved[state.accountId]) + JSON.stringify(state.accounts);
    const unsaved = state.tab === 'settings' && root.dataset.edited;
    if (!same && !typing() && !unsaved && !document.querySelector('dialog') && state.tab !== 'inbox') render();
  } catch { /* tried again later */ }
}
document.addEventListener('visibilitychange', catchUp);
setInterval(catchUp, 60_000);
root.addEventListener('input', () => { root.dataset.edited = 'yes'; });

// On a first visit the login page is already showing, so only real problems need a message.
start().then(backFromGoogle).catch((error) => { if (!root.children.length) { showLogin(); notify(error.message, true); } });
