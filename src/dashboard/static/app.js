// Unburdened dashboard. Vanilla JS, no build step. Every piece of text that comes from the
// server or from mail is put on the page with textContent, never as HTML.
'use strict';

const content = document.getElementById('content');
const toasts = document.getElementById('toasts');
const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');

// ---------------------------------------------------------------- helpers

let uid = 0;
const nid = (prefix) => `${prefix}-${++uid}`;

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'indeterminate') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

async function api(method, path, body) {
  const init = { method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw Object.assign(new Error('Could not reach the server. Check the connection and try again.'), { status: 0, data: {} });
  }
  if (res.status === 401 && path !== '/api/login') {
    window.location.href = '/login';
    throw Object.assign(new Error('Signed out.'), { status: 401, data: {} });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status}).`), { status: res.status, data });
  return data;
}

function toast(message, kind) {
  const el = h('div', { class: `toast${kind === 'bad' ? ' bad' : ''}`, text: message });
  toasts.append(el);
  setTimeout(() => el.remove(), kind === 'bad' ? 9000 : 5000);
}

async function busy(button, fn) {
  if (button.getAttribute('aria-busy') === 'true') return undefined;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    return await fn();
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}

const dialog = document.getElementById('confirm');
function confirmDialog(title, text, okLabel) {
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-text').textContent = text;
  const ok = document.getElementById('confirm-ok');
  const cancel = document.getElementById('confirm-cancel');
  ok.textContent = okLabel || 'OK';
  const opener = document.activeElement;
  return new Promise((resolve) => {
    const done = (value) => {
      ok.removeEventListener('click', onOk);
      cancel.removeEventListener('click', onCancel);
      dialog.removeEventListener('cancel', onCancel);
      if (dialog.open) dialog.close();
      if (opener && opener.focus) opener.focus();
      resolve(value);
    };
    const onOk = () => done(true);
    const onCancel = (e) => {
      if (e) e.preventDefault();
      done(false);
    };
    ok.addEventListener('click', onOk);
    cancel.addEventListener('click', onCancel);
    dialog.addEventListener('cancel', onCancel);
    dialog.showModal();
    cancel.focus();
  });
}

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const relFmt = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function when(value) {
  if (value === null || value === undefined || value === '') return null;
  const d = typeof value === 'number' ? new Date(value) : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const diff = (d.getTime() - Date.now()) / 1000;
  let text;
  const abs = Math.abs(diff);
  if (abs < 45) text = relFmt.format(Math.round(diff), 'second');
  else if (abs < 2700) text = relFmt.format(Math.round(diff / 60), 'minute');
  else if (abs < 72000) text = relFmt.format(Math.round(diff / 3600), 'hour');
  else text = dateFmt.format(d);
  return h('time', { datetime: d.toISOString(), title: dateFmt.format(d), text });
}

function pill(kind, text) {
  return h('span', { class: `pill ${kind || ''}`, text });
}

function stateWords(state) {
  return {
    running: ['ok', 'Running'],
    off: ['', 'Off'],
    waiting: ['warn', 'Waiting'],
    error: ['bad', 'Stopped'],
  }[state] || ['', state || 'Unknown'];
}

function field(opts) {
  const id = opts.id || nid('f');
  const hintId = opts.hint ? `${id}-hint` : null;
  const errId = `${id}-err`;
  const input = opts.input;
  input.id = id;
  const describedBy = [hintId, errId].filter(Boolean).join(' ');
  input.setAttribute('aria-describedby', describedBy);
  const err = h('p', { class: 'error-text', id: errId, hidden: true });
  const wrap = h(
    'div',
    { class: `field${opts.class ? ` ${opts.class}` : ''}` },
    h('label', { for: id, text: opts.label }),
    input,
    opts.hint ? h('p', { class: 'hint', id: hintId, text: opts.hint }) : null,
    err,
  );
  wrap.setError = (message) => {
    err.textContent = message || '';
    err.hidden = !message;
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  };
  wrap.input = input;
  return wrap;
}

function textInput(props) {
  return h('input', { type: 'text', spellcheck: 'false', autocapitalize: 'off', ...props });
}

function switchControl(label, checked, onChange, description) {
  const id = nid('sw');
  const input = h('input', { type: 'checkbox', id, checked: !!checked, role: 'switch', onchange: (e) => onChange(e.target.checked) });
  if (description) input.setAttribute('aria-describedby', `${id}-d`);
  return h(
    'div',
    { class: 'toggle-row' },
    h('div', { class: 'text' }, h('label', { for: id, class: 'label', text: label }), description ? h('p', { id: `${id}-d`, text: description }) : null),
    h('span', { class: 'switch' }, input, h('span', { class: 'track', 'aria-hidden': 'true' })),
  );
}

function choiceGroup(legend, options, selected, onChange) {
  const set = new Set(selected);
  const fs = h('fieldset', { class: 'choice-group' }, h('legend', { text: legend }));
  if (options.length === 0) fs.append(h('p', { class: 'hint', text: 'None yet.' }));
  for (const opt of options) {
    fs.append(
      h(
        'label',
        { class: 'choice' },
        h('input', {
          type: 'checkbox',
          checked: set.has(opt.value),
          onchange: (e) => {
            if (e.target.checked) set.add(opt.value);
            else set.delete(opt.value);
            onChange([...set]);
          },
        }),
        h('span', { text: opt.label }),
      ),
    );
  }
  return fs;
}

function slug(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 40);
}

function banner(kind, title, lines) {
  const list = Array.isArray(lines) && lines.length > 0 ? h('ul', null, lines.map((l) => h('li', { text: l }))) : null;
  return h('div', { class: `banner ${kind || ''}`, role: kind === 'bad' ? 'alert' : null }, h('div', null, h('strong', { text: title }), typeof lines === 'string' ? h('p', { text: lines }) : list));
}

function pageHead(title, text, ...extra) {
  return h('div', { class: 'page-head' }, h('div', null, h('h1', { tabindex: '-1', text: title }), text ? h('p', { text }) : null), ...extra);
}

// ---------------------------------------------------------------- routing + unsaved changes

let dirty = false;
let currentHash = '';
let pageTimer = null;
let renderToken = 0;
const markDirty = () => {
  dirty = true;
};

window.addEventListener('beforeunload', (e) => {
  if (dirty) {
    e.preventDefault();
    e.returnValue = '';
  }
});

const PAGES = {
  inbox: { title: 'Inbox', render: pageInbox },
  calendar: { title: 'Calendar', render: pageCalendar },
  'mail-settings': { title: 'Inbox settings', render: pageMailSettings },
  status: { title: 'Status', render: pageStatus },
  connections: { title: 'Connections', render: pageConnections },
  sorting: { title: 'Sorting', render: pageSorting },
  features: { title: 'AI features', render: pageFeatures },
  workflows: { title: 'Workflows', render: pageWorkflows },
  preview: { title: 'Preview', render: pagePreview },
  activity: { title: 'Activity', render: pageActivity },
};

function parseHash() {
  const raw = window.location.hash.replace(/^#\/?/, '');
  const [name, query] = raw.split('?');
  return { name: PAGES[name] ? name : 'status', params: new URLSearchParams(query || '') };
}

// The page on screen, when it can change its view in place (the inbox) or needs cleaning up.
let currentPage = null;

async function route(first) {
  if (!first && dirty && window.location.hash !== currentHash) {
    if (!window.confirm('You have unsaved changes. Leave this page and lose them?')) {
      history.replaceState(null, '', currentHash || '#/status');
      return;
    }
  }
  const next = parseHash();
  if (!first && currentPage && currentPage.name === next.name && currentPage.ctl && typeof currentPage.ctl.update === 'function') {
    currentHash = window.location.hash;
    currentPage.ctl.update(next.params);
    return;
  }
  if (currentPage && currentPage.ctl && typeof currentPage.ctl.cleanup === 'function') currentPage.ctl.cleanup();
  currentPage = null;
  dirty = false;
  currentHash = window.location.hash || '#/status';
  if (pageTimer) clearInterval(pageTimer);
  pageTimer = null;
  const { name, params } = parseHash();
  const page = PAGES[name];
  document.title = `${page.title} · Unburdened`;
  for (const a of document.querySelectorAll('.nav a')) {
    if (a.dataset.page === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  const token = ++renderToken;
  const root = h('div', { class: 'page' });
  if (name !== 'inbox') searchInput.value = '';
  content.replaceChildren(h('div', { class: 'page' }, h('div', { class: 'skeleton block', 'aria-hidden': 'true' }), h('p', { class: 'muted', text: 'Loading…' })));
  let ctl = null;
  try {
    ctl = (await page.render(root, params)) || null;
  } catch (err) {
    if (err.status === 401) return;
    root.replaceChildren(pageHead(page.title), banner('bad', 'This page could not be loaded.', err.message), h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', text: 'Try again', onclick: () => route(true) })));
  }
  if (token !== renderToken) {
    if (ctl && typeof ctl.cleanup === 'function') ctl.cleanup();
    return;
  }
  currentPage = { name, ctl };
  content.replaceChildren(root);
  if (!first) {
    const heading = content.querySelector('h1');
    if (heading) heading.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

window.addEventListener('hashchange', () => route(false));
// Which input moved focus last: the heading focus after navigation shows a ring only for Tab.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') document.documentElement.dataset.input = 'tab';
}, true);
document.addEventListener('pointerdown', () => {
  document.documentElement.dataset.input = 'pointer';
}, true);
document.getElementById('signout').addEventListener('click', async (e) => {
  if (dirty && !window.confirm('You have unsaved changes. Sign out anyway?')) return;
  dirty = false;
  await busy(e.currentTarget, async () => {
    await api('POST', '/api/logout', {}).catch(() => undefined);
    window.location.href = '/login';
  });
});

async function refreshWorkerPill(status) {
  try {
    const s = status || (await api('GET', '/api/status'));
    const [kind, text] = s.setupMode ? ['warn', 'Setup needed'] : stateWords(s.worker.state);
    for (const el of document.querySelectorAll('[data-worker-state]')) {
      el.className = `worker-state ${kind}`;
      el.textContent = s.setupMode ? text : `Worker: ${text}`;
    }
    return s;
  } catch {
    return null;
  }
}
setInterval(() => {
  if (!document.hidden) refreshWorkerPill();
}, 30000);

// ---------------------------------------------------------------- app shell: drawer, search, compose, palette

const drawer = document.getElementById('drawer');
const menuBtn = document.getElementById('menu-btn');
menuBtn.addEventListener('click', () => {
  drawer.showModal();
  menuBtn.setAttribute('aria-expanded', 'true');
  const here = drawer.querySelector('a[aria-current="page"]');
  if (here) here.focus();
});
drawer.addEventListener('close', () => menuBtn.setAttribute('aria-expanded', 'false'));
// A click on the backdrop (outside the panel) or on any link closes the drawer.
drawer.addEventListener('click', (e) => {
  const r = drawer.getBoundingClientRect();
  const outside = e.target === drawer && (e.clientX > r.right || e.clientX < r.left);
  if (outside || e.target.closest('a')) drawer.close();
});

/** Search and compose work from every page: the inbox does it in place, other pages open it. */
const searchInput = document.getElementById('ib-q');
function searchMail(q) {
  if (currentPage && currentPage.ctl && currentPage.ctl.search) currentPage.ctl.search(q);
  else window.location.hash = q ? `#/inbox?q=${encodeURIComponent(q)}` : '#/inbox';
}
function composeMail() {
  if (currentPage && currentPage.ctl && currentPage.ctl.compose) currentPage.ctl.compose();
  else window.location.hash = '#/inbox?compose=new';
}
document.getElementById('search').addEventListener('submit', (e) => {
  e.preventDefault();
  searchMail(searchInput.value.trim());
});
document.getElementById('compose-btn').addEventListener('click', composeMail);

/** Palette rows every page has: pages, theme, sign out. */
function shellCommands() {
  const go = (hash) => () => (window.location.hash = hash);
  const keys = { inbox: 'g i', calendar: 'g c' };
  const items = Object.entries(PAGES).map(([name, p]) => ({ title: `Open ${p.title}`, hint: 'Page', keys: keys[name], run: go(`#/${name}`) }));
  const theme = window.ubTheme;
  if (theme) {
    const other = theme.current() === 'dark' ? 'light' : 'dark';
    items.push({ title: `Switch to ${other} theme`, hint: 'Theme', run: () => theme.set(other) });
    if (theme.chosen()) items.push({ title: 'Use the system theme', hint: 'Theme', run: () => theme.set(null) });
  }
  items.push({ title: 'Sign out', hint: 'Account', run: () => document.getElementById('signout').click() });
  return items;
}
// Ctrl/Cmd+K and "g i" / "g c" on the pages that have no keys of their own for them.
let goPending = 0;
document.addEventListener('keydown', async (e) => {
  if (e.defaultPrevented || e.isComposing || e.altKey || document.querySelector('dialog[open]')) return;
  const page = currentPage ? currentPage.name : '';
  if ((isMac ? e.metaKey : e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'k' && page !== 'inbox') {
    e.preventDefault();
    const { openPicker } = await import('/assets/picker.js');
    openPicker({ h, isMac, title: 'Command', placeholder: 'Type a command or page…', items: [{ title: 'New message', hint: 'Write', run: composeMail }, { title: 'Search mail', hint: 'Mail', run: () => searchInput.focus() }, ...shellCommands()] });
    return;
  }
  if (page === 'inbox' || page === 'calendar' || e.ctrlKey || e.metaKey) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  const key = e.key.toLowerCase();
  const to = Date.now() < goPending ? { i: '#/inbox', c: '#/calendar' }[key] : null;
  goPending = key === 'g' ? Date.now() + 1200 : 0;
  if (to) window.location.hash = to;
});

/** What a page may use of the shell: a slot in the top bar and one in the drawer, and search. */
const shell = { bar: document.getElementById('topbar-slot'), drawer: document.getElementById('drawer-slot'), searchInput, commands: shellCommands };

// ---------------------------------------------------------------- Inbox (ES modules, loaded on demand)

const inboxHelpers = () => ({ h, api, toast, busy, confirmDialog, when, banner, pageHead, field, textInput, switchControl, shell });

async function pageInbox(root, params) {
  const mod = await import('/assets/inbox.js');
  return mod.mountInbox(root, params, inboxHelpers());
}

async function pageCalendar(root, params) {
  const mod = await import('/assets/calendar.js');
  return mod.mountCalendar(root, params, inboxHelpers());
}

// ---------------------------------------------------------------- Workflows (ES module, loaded on demand)

async function pageWorkflows(root) {
  const mod = await import('/assets/workflows.js');
  const setDirty = (v) => {
    dirty = !!v;
  };
  return mod.mountWorkflows(root, { ...inboxHelpers(), choiceGroup, pill, setDirty });
}

async function pageMailSettings(root, params) {
  root.classList.add('settings');
  const mod = await import('/assets/inbox-settings.js');
  await mod.mountMailSettings(root, params, inboxHelpers());
}

// ---------------------------------------------------------------- Status

async function pageStatus(root) {
  root.classList.add('settings');
  const s = await api('GET', '/api/status');
  refreshWorkerPill(s);
  root.append(pageHead('Status', 'What Unburdened is doing right now.'));
  if (s.setupMode && !s.configExists) {
    root.append(
      h(
        'div',
        { class: 'banner' },
        h('div', { class: 'stack' }, h('strong', { text: 'Welcome. Let’s connect your mailbox.' }), h('p', { text: 'Tell Unburdened where your mail server and your AI model are. Nothing touches your mail until you switch the worker on.' }), h('div', null, h('a', { class: 'btn primary', href: '#/connections', text: 'Start on Connections' }))),
      ),
    );
  } else if (s.setupMode) {
    root.append(banner('bad', 'The config file has problems, so the worker and agent are waiting.', s.configErrors));
  }

  const [wKind, wText] = stateWords(s.worker.state);
  const q = s.worker.queue;
  const workerCard = h(
    'section',
    { class: 'group', 'aria-labelledby': 'st-worker' },
    h('div', { class: 'group-head' }, h('h2', { id: 'st-worker', text: 'Worker' }), pill(wKind, wText)),
    s.worker.reason ? h('p', { class: 'hint', text: s.worker.reason }) : null,
    h(
      'dl',
      { class: 'kv' },
      h('dt', { text: 'Last sync' }),
      h('dd', null, when(s.worker.lastSyncAt) || 'Not yet'),
      h('dt', { text: 'Queue' }),
      h('dd', { class: 'num', text: `${q.queued} waiting, ${q.running} in progress, ${q.failed} gave up` }),
      h('dt', { text: 'Last error' }),
      h('dd', null, s.worker.lastError ? [h('span', { text: s.worker.lastError.message }), ' ', h('span', { class: 'muted small' }, '(', when(s.worker.lastError.at), ')')] : 'None'),
    ),
    !s.worker.enabled && !s.setupMode ? h('p', { class: 'small' }, 'Switch the worker on under ', h('a', { href: '#/features', text: 'AI features' }), '.') : null,
  );

  const connCard = (title, id, check, endpoint, emptyText) => {
    const result = h('p', { class: 'small', role: 'status', 'aria-live': 'polite' });
    const kind = check ? (check.ok ? 'ok' : 'bad') : '';
    const text = check ? (check.ok ? 'Connected' : 'Problem') : 'Not checked yet';
    const btn = h('button', { class: 'btn small', type: 'button', text: 'Check now' });
    btn.addEventListener('click', () =>
      busy(btn, async () => {
        try {
          const r = await api('POST', endpoint, {});
          result.textContent = r.message;
          toast(r.ok ? `${title}: connected.` : `${title}: ${r.message}`, r.ok ? '' : 'bad');
          setTimeout(() => route(true), 400);
        } catch (err) {
          result.textContent = err.message;
        }
      }),
    );
    return h(
      'section',
      { class: 'group', 'aria-labelledby': id },
      h('div', { class: 'group-head' }, h('h2', { id, text: title }), pill(kind, text)),
      h(
        'div',
        { class: 'set-row' },
        h('div', { class: 'set-text' }, check ? h('p', { class: 'small' }, h('span', { text: check.message }), ' ', h('span', { class: 'muted' }, '(', when(check.at), ')')) : h('p', { class: 'hint', text: emptyText }), result),
        h('div', { class: 'set-control' }, btn),
      ),
    );
  };

  root.append(
    workerCard,
    connCard('Mail server', 'st-mail', s.mail, '/api/connections/test-mail', 'Checked when the worker connects, or with the button.'),
    connCard('AI model', 'st-ai', s.ai, '/api/connections/test-ai', 'Checked with the button; the worker reports AI errors here too.'),
  );
  root.append(agentCard(s));
  root.append(h('p', { class: 'muted small' }, 'Version ', h('span', { class: 'num', translate: 'no', text: s.version })));
  pageTimer = setInterval(() => {
    if (!document.hidden && !dirty && !root.querySelector('.secret-box')) route(true);
  }, 20000);
}

function mcpAddress(agent) {
  if (agent.mcpPort === null || agent.mcpPort === undefined) return null;
  const host = agent.loopbackOnly ? '127.0.0.1' : window.location.hostname.includes(':') ? `[${window.location.hostname}]` : window.location.hostname;
  return `http://${host}:${agent.mcpPort}${agent.mcpPath}`;
}

function agentCard(s) {
  const a = s.agent;
  const [kind, text] = stateWords(a.state);
  const url = mcpAddress(a);
  const tokenArea = h('div', { class: 'stack' });
  const tokenText = a.token.fromEnv
    ? `Set in the container environment (${a.token.names.join(', ')}). Change it there.`
    : a.token.saved
      ? 'A token is saved. It was shown once when it was created.'
      : 'No token yet. Create one to connect Claude.';
  const btn = h('button', { class: `btn ${a.token.saved ? '' : 'primary'}`, type: 'button', text: a.token.saved ? 'Replace token…' : 'Create token', disabled: a.token.fromEnv });
  btn.addEventListener('click', async () => {
    if (a.token.saved && !(await confirmDialog('Replace the agent token?', 'The old token stops working right away. Claude must be connected again with the new one.', 'Replace token'))) return;
    await busy(btn, async () => {
      try {
        const r = await api('POST', '/api/agent-token', {});
        const code = h('code', { translate: 'no', text: r.token });
        const copy = h('button', { class: 'btn small', type: 'button', text: 'Copy' });
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(r.token);
            toast('Token copied.');
          } catch {
            toast('Copy failed: select the token and copy it by hand.', 'bad');
          }
        });
        const example = url ? `claude mcp add --transport http unburdened ${url} --header "Authorization: Bearer ${r.token}"` : null;
        tokenArea.replaceChildren(
          h('div', { class: 'secret-box', role: 'status' }, code, copy),
          h('p', { class: 'small' }, h('strong', { text: 'Copy it now.' }), ' It will not be shown again. Anyone with it can use the agent on your mailbox.'),
          example ? h('p', { class: 'small' }, 'Claude Code: ', h('code', { translate: 'no', text: example })) : null,
        );
        toast('New agent token created.');
      } catch (err) {
        toast(err.message, 'bad');
      }
    });
  });
  return h(
    'section',
    { class: 'group', 'aria-labelledby': 'st-agent' },
    h('div', { class: 'group-head' }, h('div', null, h('h2', { id: 'st-agent', text: 'Connect Claude (MCP)' }), h('p', { text: 'Claude talks to your mailbox through the agent’s MCP server, using the agent token.' })), pill(kind, text)),
    a.reason ? h('p', { class: 'hint', text: a.reason }) : null,
    h(
      'dl',
      { class: 'kv' },
      h('dt', { text: 'MCP address' }),
      h('dd', null, url ? h('code', { translate: 'no', text: url }) : 'Not running yet'),
      h('dt', { text: 'Token' }),
      h('dd', { text: tokenText }),
    ),
    url
      ? h(
          'p',
          { class: 'hint' },
          a.loopbackOnly
            ? 'This address only works on the server itself. In Docker the agent listens on all addresses (port 8788).'
            : 'This is plain HTTP. If the server is reachable from the internet, put this port behind HTTPS (your reverse proxy) and use that address instead.',
        )
      : null,
    h('div', { class: 'row' }, btn),
    tokenArea,
  );
}

// ---------------------------------------------------------------- Connections

function secretField(opts) {
  const state = opts.state;
  const input = h('input', { type: 'password', name: opts.name, autocomplete: 'new-password', spellcheck: 'false', autocapitalize: 'off', oninput: markDirty, placeholder: opts.placeholder });
  const f = field({ label: opts.label, input, hint: opts.hint });
  if (state.fromEnv) {
    input.disabled = true;
    input.hidden = true;
    f.insertBefore(h('div', { class: 'row' }, pill('ok', 'Set by the container'), h('span', { class: 'hint', translate: 'no', text: state.name })), input);
    f.value = () => '';
    return f;
  }
  if (state.saved) {
    input.hidden = true;
    const status = h('div', { class: 'row' }, pill('ok', 'Saved'));
    const replace = h('button', { class: 'btn small', type: 'button', text: 'Replace' });
    const keep = h('button', { class: 'btn small ghost', type: 'button', text: 'Keep the saved one', hidden: true });
    replace.addEventListener('click', () => {
      input.hidden = false;
      replace.hidden = true;
      keep.hidden = false;
      input.focus();
    });
    keep.addEventListener('click', () => {
      input.value = '';
      input.hidden = true;
      replace.hidden = false;
      keep.hidden = true;
      replace.focus();
    });
    status.append(replace, keep);
    f.insertBefore(status, input);
  }
  f.value = () => (input.hidden ? '' : input.value);
  return f;
}

async function pageConnections(root) {
  root.classList.add('settings');
  const c = await api('GET', '/api/connections');
  root.append(pageHead('Connections', 'Where your mail and your AI model are. Passwords and keys are stored encrypted on the server and are never shown again.'));
  if (c.usesImap) {
    root.append(banner('warn', 'This config uses an IMAP server.', 'The dashboard edits JMAP connections only. Edit the config file to change an IMAP connection.'));
    return;
  }
  const errorBox = h('div', { tabindex: '-1' });
  const tz = c.configExists ? c.timezone : Intl.DateTimeFormat().resolvedOptions().timeZone || c.timezone;
  const f = {
    mailUrl: field({ label: 'Mail server address (JMAP)', input: h('input', { type: 'url', name: 'mailUrl', value: c.mailUrl, autocomplete: 'off', spellcheck: 'false', placeholder: 'https://mail.example.com…', oninput: markDirty }), hint: 'The base address of your JMAP server, for example your Stalwart server.' }),
    username: field({ label: 'Mailbox username', input: textInput({ name: 'username', value: c.username, autocomplete: 'off', placeholder: 'you@example.com…', oninput: markDirty, disabled: c.usernameFromEnv }), hint: c.usernameFromEnv ? 'Set by the container environment.' : 'Usually your email address.' }),
    password: secretField({ label: c.mailBearer ? 'Access token' : 'App password', name: 'password', state: c.password, hint: 'Use an app password made for Unburdened, not your main password.' }),
    aiBaseUrl: field({ label: 'AI server address', input: h('input', { type: 'url', name: 'aiBaseUrl', value: c.aiBaseUrl, autocomplete: 'off', spellcheck: 'false', placeholder: 'http://localhost:11434/v1…', oninput: markDirty }), hint: 'Any OpenAI-compatible chat completions endpoint (Ollama, a gateway, a hosted API).' }),
    aiModel: field({ label: 'Model', input: textInput({ name: 'aiModel', value: c.aiModel, autocomplete: 'off', placeholder: 'llama3.2…', oninput: markDirty }) }),
    aiApiKey: secretField({ label: 'API key', name: 'aiApiKey', state: c.aiKey }),
    ownerEmail: field({ label: 'Your email address', input: h('input', { type: 'email', name: 'ownerEmail', value: c.ownerEmail, autocomplete: 'email', spellcheck: 'false', placeholder: 'you@example.com…', oninput: markDirty }), hint: 'Used as the From address of reply drafts and for your daily briefing.' }),
    timezone: field({ label: 'Time zone', input: textInput({ name: 'timezone', value: tz, list: 'tz-list', autocomplete: 'off', oninput: markDirty }), hint: 'For reminders, follow-ups and the daily briefing, e.g. Europe/London.' }),
  };
  const noKey = h('input', { type: 'checkbox', name: 'aiNoKey', checked: c.aiKey.notNeeded, onchange: (e) => {
    markDirty();
    f.aiApiKey.hidden = e.target.checked;
  } });
  f.aiApiKey.hidden = c.aiKey.notNeeded;
  const tzList = h('datalist', { id: 'tz-list' });
  try {
    for (const zone of Intl.supportedValuesOf('timeZone')) tzList.append(h('option', { value: zone }));
  } catch {
    /* older browsers: free text */
  }

  const values = () => ({
    mailUrl: f.mailUrl.input.value.trim(),
    username: f.username.input.disabled ? '' : f.username.input.value.trim(),
    password: f.password.value(),
    aiBaseUrl: f.aiBaseUrl.input.value.trim(),
    aiModel: f.aiModel.input.value.trim(),
    aiApiKey: noKey.checked ? '' : f.aiApiKey.value().trim(),
    aiNoKey: noKey.checked,
    ownerEmail: f.ownerEmail.input.value.trim(),
    timezone: f.timezone.input.value.trim(),
  });

  const testButton = (label, endpoint, pick) => {
    const out = h('p', { class: 'small', role: 'status', 'aria-live': 'polite' });
    const btn = h('button', { class: 'btn', type: 'button', text: label });
    btn.addEventListener('click', () =>
      busy(btn, async () => {
        out.textContent = '';
        try {
          const r = await api('POST', endpoint, pick(values()));
          out.replaceChildren(pill(r.ok ? 'ok' : 'bad', r.ok ? 'OK' : 'Failed'), ' ', h('span', { text: r.message }));
        } catch (err) {
          out.replaceChildren(pill('bad', 'Failed'), ' ', h('span', { text: err.message }));
        }
      }),
    );
    return h('div', { class: 'stack' }, h('div', { class: 'row' }, btn), out);
  };

  const save = h('button', { class: 'btn primary', type: 'submit', text: 'Save connections' });
  const form = h(
    'form',
    { class: 'stack', novalidate: true },
    errorBox,
    h(
      'section',
      { class: 'group', 'aria-labelledby': 'cx-mail' },
      h('div', { class: 'group-head' }, h('h2', { id: 'cx-mail', text: 'Mail server' })),
      h('div', { class: 'form-grid' }, f.mailUrl, f.username, f.password),
      c.bulwark && c.bulwark.fromEnv && c.bulwark.enabled
        ? h('p', { class: 'hint', text: `Bulwark tag sync is on (${c.bulwark.url}), set by the container environment.` })
        : null,
      testButton('Test mail connection', '/api/connections/test-mail', (v) => ({ mailUrl: v.mailUrl, username: v.username, password: v.password })),
    ),
    h(
      'section',
      { class: 'group', 'aria-labelledby': 'cx-ai' },
      h('div', { class: 'group-head' }, h('h2', { id: 'cx-ai', text: 'AI model' })),
      c.aiFake ? banner('warn', 'This config uses the fake test model.', 'The AI fields are kept as they are while the test model is configured.') : null,
      h('div', { class: 'form-grid' }, f.aiBaseUrl, f.aiModel, f.aiApiKey),
      h('label', { class: 'check' }, noKey, 'This AI server needs no key'),
      testButton('Test AI', '/api/connections/test-ai', (v) => ({ aiBaseUrl: v.aiBaseUrl, aiModel: v.aiModel, aiApiKey: v.aiApiKey, aiNoKey: v.aiNoKey })),
    ),
    h('section', { class: 'group', 'aria-labelledby': 'cx-you' }, h('div', { class: 'group-head' }, h('h2', { id: 'cx-you', text: 'You' })), h('div', { class: 'form-grid' }, f.ownerEmail, f.timezone), tzList),
    h('div', { class: 'savebar' }, h('p', { class: 'small muted', text: 'Saving restarts the worker and agent with the new settings.' }), save),
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(save, async () => {
      for (const x of Object.values(f)) x.setError('');
      errorBox.replaceChildren();
      try {
        const r = await api('POST', '/api/connections', values());
        dirty = false;
        toast('Connections saved.');
        for (const w of r.warnings || []) toast(w);
        await route(true);
      } catch (err) {
        const fe = (err.data && err.data.fieldErrors) || {};
        const general = (err.data && err.data.errors) || [];
        let first = null;
        for (const [k, msg] of Object.entries(fe)) {
          if (f[k]) {
            f[k].setError(msg);
            first = first || f[k].input;
          } else general.push(msg);
        }
        if (general.length > 0 || !first) errorBox.replaceChildren(banner('bad', err.message, general));
        if (first && !first.hidden) first.focus();
        else errorBox.focus();
      }
    });
  });
  root.append(form);
}

// ---------------------------------------------------------------- Sorting

const FIELDS = [
  ['from', 'From'],
  ['to', 'To'],
  ['subject', 'Subject'],
  ['listId', 'List-ID'],
];
const OPS = [
  ['contains', 'contains'],
  ['equals', 'is exactly'],
  ['regex', 'matches pattern'],
];

function matcherToCond(field, m) {
  if (typeof m === 'string') return { field, op: 'contains', value: m };
  if (m && typeof m.contains === 'string') return { field, op: 'contains', value: m.contains };
  if (m && typeof m.equals === 'string') return { field, op: 'equals', value: m.equals };
  if (m && typeof m.regex === 'string') return { field, op: 'regex', value: m.regex, flags: m.flags };
  return { field, op: 'contains', value: '' };
}

function condToMatcher(c) {
  if (c.op === 'equals') return { equals: c.value };
  if (c.op === 'regex') return { regex: c.value, flags: c.flags || 'i' };
  return { contains: c.value };
}

function flattenLabels(categories, crossCutting) {
  const out = [];
  const walk = (nodes, prefix, names) => {
    for (const n of nodes || []) {
      if (!n || !n.id) continue;
      const id = prefix ? `${prefix}/${n.id}` : n.id;
      const name = n.name || n.id;
      out.push({ value: id, label: [...names, name].join(' › ') });
      walk(n.children, id, [...names, name]);
    }
  };
  walk(categories, '', []);
  for (const t of crossCutting || []) if (t && t.id) out.push({ value: t.id, label: t.name || t.id });
  return out;
}

async function pageSorting(root) {
  root.classList.add('settings');
  const s = await api('GET', '/api/settings');
  const sec = s.sections;
  const labelsRaw = sec.labels || {};
  const model = {
    categories: structuredClone(labelsRaw.categories || []),
    crossCutting: structuredClone(labelsRaw.crossCutting || []),
    rules: structuredClone(sec.rules || []),
    filingRules: structuredClone((sec.filing && sec.filing.rules) || []),
    archiveRules: structuredClone((sec.autoArchive && sec.autoArchive.rules) || []),
  };
  const fresh = new WeakSet();
  const idTouched = new WeakSet();
  const conds = new WeakMap();
  for (const r of model.rules) conds.set(r, FIELDS.filter(([k]) => r.match && r.match[k] !== undefined).map(([k]) => matcherToCond(k, r.match[k])));

  root.append(pageHead('Sorting', 'Labels the AI can put on mail, simple rules, and which folders mail goes to.'));
  if (!s.configExists) root.append(banner('warn', 'Connect your mail server and AI first.', 'You can look around, but saving needs a working connection. Go to Connections.'));
  else if (!s.valid) root.append(banner('bad', 'The config file has problems. Fix them here or in the file.', s.errors));
  const errorSummary = h('div', { tabindex: '-1' });
  root.append(errorSummary);
  const body = h('div', { class: 'stack' });
  root.append(body);
  const rowIndex = [];

  const draw = (focusSelector) => {
    rowIndex.length = 0;
    body.replaceChildren(quickCard(), labelsCard(), rulesCard(), filingCard(), archiveCard(), saveBar());
    if (focusSelector) {
      const el = body.querySelector(focusSelector);
      if (el) el.focus();
    }
  };
  const register = (keys, row) => {
    const err = h('ul', { class: 'error-text', hidden: true });
    row.append(err);
    rowIndex.push({ keys, row, err });
  };

  // ---- quick rule ----
  function quickCard() {
    const fieldSel = h('select', { 'aria-label': 'Email field' }, FIELDS.map(([k, l]) => h('option', { value: k, text: l })));
    const value = textInput({ placeholder: 'github.com…', 'aria-label': 'contains' });
    const action = h('select', { 'aria-label': 'What to do' }, h('option', { value: 'move', text: 'Move to folder' }), h('option', { value: 'copy', text: 'Copy to folder (stays in Inbox)' }), h('option', { value: 'tag', text: 'Only add a label' }));
    const name = textInput({ placeholder: 'GitHub…', 'aria-label': 'Folder or label name' });
    const err = h('p', { class: 'error-text', role: 'alert' });
    const add = h('button', { class: 'btn primary', type: 'button', text: 'Add rule' });
    add.addEventListener('click', () => {
      err.textContent = '';
      const v = value.value.trim();
      const n = name.value.trim();
      if (!v) {
        err.textContent = 'Enter what the field should contain.';
        value.focus();
        return;
      }
      if (!n) {
        err.textContent = 'Enter a name for the folder or label.';
        name.focus();
        return;
      }
      const base = slug(n) || 'rule';
      const used = new Set(flattenLabels(model.categories, model.crossCutting).map((o) => o.value));
      let labelId = base;
      for (let i = 2; used.has(labelId); i++) labelId = `${base}-${i}`;
      const ruleIds = new Set(model.rules.map((r) => r.id));
      let ruleId = `${fieldSel.value === 'listId' ? 'list' : fieldSel.value}-${base}`;
      for (let i = 2; ruleIds.has(ruleId); i++) ruleId = `${fieldSel.value}-${base}-${i}`;
      const label = { id: labelId, name: n, description: `Email where ${fieldSel.selectedOptions[0].textContent} contains “${v}”.` };
      model.categories.push(label);
      fresh.add(label);
      const rule = { id: ruleId, labels: [labelId], match: {} };
      conds.set(rule, [{ field: fieldSel.value, op: 'contains', value: v }]);
      model.rules.push(rule);
      fresh.add(rule);
      if (action.value !== 'tag') {
        const fr = { id: ruleId, approved: false, folder: n.replace(/\s*\/\s*/g, '/'), action: action.value, labels: [], rules: [ruleId] };
        model.filingRules.push(fr);
        fresh.add(fr);
      }
      markDirty();
      draw();
      toast('Rule added below. Check it, then save.');
    });
    return h(
      'section',
      { class: 'group', 'aria-labelledby': 'so-quick' },
      h('div', { class: 'group-head' }, h('div', null, h('h2', { id: 'so-quick', text: 'Quick rule' }), h('p', { text: 'For example: anything from github.com goes to a GitHub folder. This adds a label, a rule and a folder rule below.' }))),
      h('div', { class: 'quick' }, h('div', { class: 'field' }, h('span', { class: 'label', text: 'When' }), fieldSel), h('div', { class: 'field' }, h('span', { class: 'label', text: 'contains' }), value), h('div', { class: 'field' }, h('span', { class: 'label', text: 'then' }), action), h('div', { class: 'field' }, h('span', { class: 'label', text: 'named' }), name), add),
      err,
    );
  }

  // ---- labels ----
  function labelRow(node, list, key, depth, parentId) {
    const fullId = parentId ? `${parentId}/${node.id || ''}` : node.id || '';
    const name = field({ label: 'Name', input: textInput({ value: node.name || '', placeholder: 'Receipts…' }) });
    const id = field({ label: 'ID', input: textInput({ value: node.id || '', placeholder: 'receipts…', class: 'mono' }), hint: 'Lowercase letters, digits and hyphens.' });
    const desc = field({ label: 'What it means', input: h('textarea', { rows: 2, placeholder: 'Receipts, invoices and order confirmations…', text: node.description || '' }), hint: 'One plain sentence. The AI reads it to decide.' });
    name.input.addEventListener('input', (e) => {
      node.name = e.target.value.trim() || undefined;
      if (fresh.has(node) && !idTouched.has(node)) {
        node.id = slug(e.target.value);
        id.input.value = node.id;
      }
      markDirty();
    });
    id.input.addEventListener('input', (e) => {
      node.id = e.target.value.trim();
      idTouched.add(node);
      markDirty();
    });
    desc.input.addEventListener('input', (e) => {
      node.description = e.target.value.trim() || undefined;
      markDirty();
    });
    const children = h('div', { class: 'children' });
    const row = h(
      'div',
      { class: `editor-row${fresh.has(node) ? ' is-new' : ''}` },
      h(
        'div',
        { class: 'row-head' },
        h('h3', { text: node.name || node.id || 'New label' }),
        h(
          'div',
          { class: 'row' },
          depth < 3
            ? h('button', {
                class: 'btn small',
                type: 'button',
                text: 'Add sub-label',
                onclick: () => {
                  node.children = node.children || [];
                  const child = { id: '', name: '', description: '' };
                  node.children.push(child);
                  fresh.add(child);
                  markDirty();
                  draw(`[data-label-new="1"] input`);
                },
              })
            : null,
          h('button', {
            class: 'btn small danger',
            type: 'button',
            text: 'Remove',
            'aria-label': `Remove label ${node.name || node.id || ''}`,
            onclick: () => {
              list.splice(list.indexOf(node), 1);
              markDirty();
              draw();
            },
          }),
        ),
      ),
      h('div', { class: 'form-grid' }, name, id),
      desc,
    );
    if (fresh.has(node) && !node.id) row.dataset.labelNew = '1';
    register([key, `label "${fullId}"`, `duplicate label id "${fullId}"`], row);
    (node.children || []).forEach((c, i) => children.append(labelRow(c, node.children, `${key}.children[${i}]`, depth + 1, fullId)));
    if ((node.children || []).length > 0) row.append(children);
    return row;
  }

  function labelsCard() {
    const cats = h('div', { class: 'editor-list' });
    model.categories.forEach((n, i) => cats.append(labelRow(n, model.categories, `labels.categories[${i}]`, 0, '')));
    const tags = h('div', { class: 'editor-list' });
    model.crossCutting.forEach((n, i) => {
      const row = labelRow(n, model.crossCutting, `labels.crossCutting[${i}]`, 3, '');
      tags.append(row);
    });
    const addCat = h('button', {
      class: 'btn',
      type: 'button',
      text: 'Add label',
      onclick: () => {
        const n = { id: '', name: '', description: '' };
        model.categories.push(n);
        fresh.add(n);
        markDirty();
        draw('[data-label-new="1"] input');
      },
    });
    const addTag = h('button', {
      class: 'btn',
      type: 'button',
      text: 'Add tag',
      onclick: () => {
        const n = { id: '', name: '', description: '' };
        model.crossCutting.push(n);
        fresh.add(n);
        markDirty();
        draw('[data-label-new="1"] input');
      },
    });
    return h(
      'section',
      { class: 'group', 'aria-labelledby': 'so-labels' },
      h('div', { class: 'group-head' }, h('div', null, h('h2', { id: 'so-labels', text: 'Labels' }), h('p', { text: 'The kinds of mail you get. Each label shows up as a tag in your mail app.' }))),
      model.categories.length ? cats : h('p', { class: 'hint', text: 'No labels yet. Add at least one.' }),
      h('div', { class: 'row' }, addCat),
      h('hr', { class: 'divider' }),
      h('div', null, h('h3', { text: 'Tags that can go on any email' }), h('p', { class: 'hint', text: 'For example “Needs Reply”. Reminders and reply drafts use these.' })),
      model.crossCutting.length ? tags : h('p', { class: 'hint', text: 'No tags.' }),
      h('div', { class: 'row' }, addTag),
    );
  }

  // ---- rules ----
  function rulesCard() {
    const list = h('div', { class: 'editor-list' });
    const labelOptions = flattenLabels(model.categories, model.crossCutting);
    model.rules.forEach((rule, i) => {
      const cs = conds.get(rule) || [];
      conds.set(rule, cs);
      const id = field({ label: 'Rule ID', input: textInput({ value: rule.id || '', class: 'mono', placeholder: 'from-github…' }) });
      id.input.addEventListener('input', (e) => {
        rule.id = e.target.value.trim();
        markDirty();
      });
      const condList = h('div', { class: 'cond-list' });
      cs.forEach((c, ci) => {
        const fs = h('select', { 'aria-label': `Condition ${ci + 1}: field`, onchange: (e) => {
          c.field = e.target.value;
          markDirty();
        } }, FIELDS.map(([k, l]) => h('option', { value: k, text: l, selected: c.field === k })));
        const os = h('select', { 'aria-label': `Condition ${ci + 1}: how`, onchange: (e) => {
          c.op = e.target.value;
          markDirty();
        } }, OPS.map(([k, l]) => h('option', { value: k, text: l, selected: c.op === k })));
        const v = textInput({ value: c.value, 'aria-label': `Condition ${ci + 1}: text`, placeholder: 'github.com…', oninput: (e) => {
          c.value = e.target.value;
          markDirty();
        } });
        const rm = h('button', { class: 'btn small ghost icon-btn', type: 'button', 'aria-label': `Remove condition ${ci + 1}`, text: '✕', onclick: () => {
          cs.splice(ci, 1);
          markDirty();
          draw();
        } });
        condList.append(h('div', { class: 'cond' }, fs, os, v, rm));
      });
      const addCond = h('button', { class: 'btn small', type: 'button', text: 'Add condition', onclick: () => {
        const usedFields = new Set(cs.map((c) => c.field));
        const next = FIELDS.find(([k]) => !usedFields.has(k));
        cs.push({ field: next ? next[0] : 'from', op: 'contains', value: '' });
        markDirty();
        draw();
      } });
      const note = field({ label: 'Note (optional)', input: textInput({ value: rule.note || '' }) });
      note.input.addEventListener('input', (e) => {
        rule.note = e.target.value.trim() || undefined;
        markDirty();
      });
      const row = h(
        'div',
        { class: `editor-row${fresh.has(rule) ? ' is-new' : ''}` },
        h('div', { class: 'row-head' }, h('h3', { text: rule.id || 'New rule' }), h('button', { class: 'btn small danger', type: 'button', text: 'Remove', 'aria-label': `Remove rule ${rule.id || ''}`, onclick: () => {
          model.rules.splice(model.rules.indexOf(rule), 1);
          markDirty();
          draw();
        } })),
        id,
        h('div', { class: 'stack' }, h('span', { class: 'label', text: 'When every condition matches' }), condList, h('div', { class: 'row' }, addCond)),
        rule.match && rule.match.header ? h('p', { class: 'hint', text: 'This rule also checks mail headers. That part is kept as it is; edit it in the config file.' }) : null,
        choiceGroup('Add these labels', labelOptions, rule.labels || [], (v) => {
          rule.labels = v;
          markDirty();
        }),
        note,
      );
      register([`rules[${i}]`, `rules["${rule.id}"]`], row);
      list.append(row);
    });
    const add = h('button', { class: 'btn', type: 'button', text: 'Add rule', onclick: () => {
      const r = { id: '', labels: [], match: {} };
      conds.set(r, [{ field: 'from', op: 'contains', value: '' }]);
      model.rules.push(r);
      fresh.add(r);
      markDirty();
      draw();
    } });
    return h(
      'section',
      { class: 'group', 'aria-labelledby': 'so-rules' },
      h('div', { class: 'group-head' }, h('div', null, h('h2', { id: 'so-rules', text: 'Rules' }), h('p', { text: 'Rules run before the AI and always win. Matching ignores upper and lower case.' }))),
      model.rules.length ? list : h('p', { class: 'hint', text: 'No rules. The AI decides from the label descriptions alone.' }),
      h('div', { class: 'row' }, add),
    );
  }

  // ---- filing + archive ----
  function triggerGroups(r) {
    return [
      choiceGroup('When the email has one of these labels', flattenLabels(model.categories, model.crossCutting), r.labels || [], (v) => {
        r.labels = v;
        markDirty();
      }),
      choiceGroup('or matches one of these rules', model.rules.filter((x) => x.id).map((x) => ({ value: x.id, label: x.id })), r.rules || [], (v) => {
        r.rules = v;
        markDirty();
      }),
    ];
  }

  function approvedSwitch(r, what) {
    return switchControl('Switched on', r.approved === true, (v) => {
      r.approved = v;
      markDirty();
    }, `Off: only writes in the log what it would ${what}. Check the Preview first, then switch it on.`);
  }

  function filingCard() {
    const list = h('div', { class: 'editor-list' });
    model.filingRules.forEach((r, i) => {
      const id = field({ label: 'Rule ID', input: textInput({ value: r.id || '', class: 'mono', placeholder: 'github…' }) });
      id.input.addEventListener('input', (e) => {
        r.id = e.target.value.trim();
        markDirty();
      });
      const folder = field({ label: 'Folder', input: textInput({ value: Array.isArray(r.folder) ? r.folder.join('/') : r.folder || '', placeholder: 'GitHub…' }), hint: 'Created if it does not exist. Use / for a sub-folder: Projects/GitHub.' });
      folder.input.addEventListener('input', (e) => {
        r.folder = e.target.value.trim();
        markDirty();
      });
      const name = nid('act');
      const actions = h(
        'fieldset',
        { class: 'choice-group' },
        h('legend', { text: 'What happens' }),
        [['move', 'Move: leaves the Inbox'], ['copy', 'Copy: stays in the Inbox too (split view)']].map(([v, l]) =>
          h('label', { class: 'choice' }, h('input', { type: 'radio', name, value: v, checked: (r.action || 'move') === v, onchange: () => {
            r.action = v;
            markDirty();
          } }), h('span', { text: l })),
        ),
      );
      const note = field({ label: 'Note (optional)', input: textInput({ value: r.note || '' }) });
      note.input.addEventListener('input', (e) => {
        r.note = e.target.value.trim() || undefined;
        markDirty();
      });
      const row = h(
        'div',
        { class: `editor-row${fresh.has(r) ? ' is-new' : ''}` },
        h('div', { class: 'row-head' }, h('h3', null, r.id || 'New folder rule', ' ', r.approved ? pill('ok', 'On') : pill('', 'Off: log only')), h('button', { class: 'btn small danger', type: 'button', text: 'Remove', 'aria-label': `Remove folder rule ${r.id || ''}`, onclick: () => {
          model.filingRules.splice(model.filingRules.indexOf(r), 1);
          markDirty();
          draw();
        } })),
        h('div', { class: 'form-grid' }, id, folder),
        actions,
        ...triggerGroups(r),
        approvedSwitch(r, 'file'),
        note,
      );
      register([`filing.rules[${i}]`, `filing.rules["${r.id}"]`], row);
      list.append(row);
    });
    const add = h('button', { class: 'btn', type: 'button', text: 'Add folder rule', onclick: () => {
      const r = { id: '', approved: false, folder: '', action: 'move', labels: [], rules: [] };
      model.filingRules.push(r);
      fresh.add(r);
      markDirty();
      draw();
    } });
    return h(
      'section',
      { class: 'group', 'aria-labelledby': 'so-filing' },
      h('div', { class: 'group-head' }, h('div', null, h('h2', { id: 'so-filing', text: 'Folders' }), h('p', { text: 'Put mail into folders. Mail is never deleted, important mail is never moved out of the Inbox, and every filing can be undone.' }))),
      model.filingRules.length ? list : h('p', { class: 'hint', text: 'No folder rules.' }),
      h('div', { class: 'row' }, add),
    );
  }

  function archiveCard() {
    const list = h('div', { class: 'editor-list' });
    model.archiveRules.forEach((r, i) => {
      const id = field({ label: 'Rule ID', input: textInput({ value: r.id || '', class: 'mono', placeholder: 'old-newsletters…' }) });
      id.input.addEventListener('input', (e) => {
        r.id = e.target.value.trim();
        markDirty();
      });
      const note = field({ label: 'Note (optional)', input: textInput({ value: r.note || '' }) });
      note.input.addEventListener('input', (e) => {
        r.note = e.target.value.trim() || undefined;
        markDirty();
      });
      const row = h(
        'div',
        { class: `editor-row${fresh.has(r) ? ' is-new' : ''}` },
        h('div', { class: 'row-head' }, h('h3', null, r.id || 'New archive rule', ' ', r.approved ? pill('ok', 'On') : pill('', 'Off: log only')), h('button', { class: 'btn small danger', type: 'button', text: 'Remove', 'aria-label': `Remove archive rule ${r.id || ''}`, onclick: () => {
          model.archiveRules.splice(model.archiveRules.indexOf(r), 1);
          markDirty();
          draw();
        } })),
        id,
        ...triggerGroups(r),
        approvedSwitch(r, 'archive'),
        note,
      );
      register([`autoArchive.rules[${i}]`, `autoArchive.rules["${r.id}"]`], row);
      list.append(row);
    });
    const add = h('button', { class: 'btn', type: 'button', text: 'Add archive rule', onclick: () => {
      const r = { id: '', approved: false, labels: [], rules: [] };
      model.archiveRules.push(r);
      fresh.add(r);
      markDirty();
      draw();
    } });
    return h(
      'section',
      { class: 'group', 'aria-labelledby': 'so-archive' },
      h('div', { class: 'group-head' }, h('div', null, h('h2', { id: 'so-archive', text: 'Auto-archive' }), h('p', { text: 'Take mail out of the Inbox into Archive. Never deletes, skips important mail, and stops for an email you moved back.' }))),
      model.archiveRules.length ? list : h('p', { class: 'hint', text: 'No archive rules.' }),
      h('div', { class: 'row' }, add),
    );
  }

  function buildSections() {
    const problems = [];
    const rules = model.rules.map((r) => {
      const cs = (conds.get(r) || []).filter((c) => c.value.trim() !== '');
      const seen = new Set();
      const match = {};
      for (const c of cs) {
        if (seen.has(c.field)) problems.push(`Rule "${r.id || 'new'}": each field can be used once.`);
        seen.add(c.field);
        match[c.field] = condToMatcher({ ...c, value: c.value.trim() });
      }
      if (r.match && r.match.header) match.header = r.match.header;
      if (r.match && r.match.body) match.body = r.match.body;
      const out = { ...r, match };
      return out;
    });
    const sections = { labels: { categories: model.categories, crossCutting: model.crossCutting }, rules };
    if (sec.filing || model.filingRules.length > 0) sections.filing = { rules: model.filingRules };
    if (sec.autoArchive || model.archiveRules.length > 0) sections.autoArchive = { rules: model.archiveRules };
    return { sections, problems };
  }

  function showErrors(errors) {
    for (const entry of rowIndex) {
      entry.err.replaceChildren();
      entry.err.hidden = true;
      entry.row.removeAttribute('data-invalid');
    }
    const unplaced = [];
    for (const e of errors) {
      let best = null;
      for (const entry of rowIndex) {
        for (const k of entry.keys) {
          if (k && e.startsWith(k) && (!best || k.length > best.len)) best = { entry, len: k.length };
        }
      }
      if (best) {
        best.entry.err.append(h('li', { text: e }));
        best.entry.err.hidden = false;
        best.entry.row.dataset.invalid = 'true';
      } else unplaced.push(e);
    }
    errorSummary.replaceChildren(banner('bad', `Not saved: ${errors.length} problem${errors.length === 1 ? '' : 's'} to fix.`, errors));
    errorSummary.focus();
    return unplaced;
  }

  function saveBar() {
    const save = h('button', { class: 'btn primary', type: 'button', text: 'Save sorting' });
    save.addEventListener('click', () =>
      busy(save, async () => {
        errorSummary.replaceChildren();
        const { sections, problems } = buildSections();
        if (problems.length > 0) return showErrors(problems);
        try {
          await api('POST', '/api/settings', { sections });
          dirty = false;
          toast('Sorting saved. The worker uses it from now on.');
          await route(true);
        } catch (err) {
          const list = (err.data && err.data.errors) || [];
          if (list.length) showErrors(list);
          else errorSummary.replaceChildren(banner('bad', err.message));
          if (!list.length) errorSummary.focus();
        }
      }),
    );
    return h('div', { class: 'savebar' }, h('p', { class: 'small muted', text: 'Changes apply to new mail. Use Preview to see what they would do.' }), save);
  }

  draw();
}

// ---------------------------------------------------------------- AI features

async function pageFeatures(root) {
  root.classList.add('settings');
  const s = await api('GET', '/api/settings');
  const sec = s.sections;
  const on = (k, def) => (sec[k] ? sec[k].enabled !== false : def);
  const labelOptions = flattenLabels((sec.labels || {}).categories, (sec.labels || {}).crossCutting);
  const owner = s.ownerEmail || '';
  const st = {
    worker: { enabled: !!(sec.worker && sec.worker.enabled) },
    summaries: { enabled: on('summaries', false), maxChars: (sec.summaries && sec.summaries.maxChars) || 140 },
    reminders: { enabled: on('reminders', false), hours: (sec.reminders && sec.reminders.hours) || 48, label: (sec.reminders && sec.reminders.label) || '' },
    autoDrafts: {
      enabled: on('autoDrafts', false),
      from: (sec.autoDrafts && sec.autoDrafts.from) || owner,
      senders: ((sec.autoDrafts && sec.autoDrafts.senders) || []).join('\n'),
      labels: (sec.autoDrafts && sec.autoDrafts.labels) || [],
      label: (sec.autoDrafts && sec.autoDrafts.label) || '',
    },
    priority: { enabled: on('priority', false), mailbox: !!(sec.priority && sec.priority.mailbox) },
    briefing: { enabled: on('briefing', false), time: (sec.briefing && sec.briefing.time) || '08:00', to: (sec.briefing && sec.briefing.to) || owner, from: (sec.briefing && sec.briefing.from) || owner },
    followUps: { enabled: on('followUps', false), businessDays: (sec.followUps && sec.followUps.businessDays) || 3 },
    filing: { enabled: on('filing', false) },
    autoArchive: { enabled: on('autoArchive', false) },
  };
  const fields = {};
  const num = (obj, key, props) => {
    const input = h('input', { type: 'number', inputmode: 'numeric', value: String(obj[key]), ...props, oninput: (e) => {
      obj[key] = e.target.value === '' ? '' : Number(e.target.value);
      markDirty();
    } });
    return input;
  };
  const txt = (obj, key, props) =>
    h('input', { type: 'text', value: obj[key], spellcheck: 'false', autocapitalize: 'off', ...props, oninput: (e) => {
      obj[key] = e.target.value.trim();
      markDirty();
    } });
  const labelSelect = (obj, key, label) => {
    const sel = h('select', { onchange: (e) => {
      obj[key] = e.target.value;
      markDirty();
    } }, h('option', { value: '', text: 'Needs Reply (default)', selected: !obj[key] }), labelOptions.map((o) => h('option', { value: o.value, text: o.label, selected: obj[key] === o.value })));
    return field({ label, input: sel });
  };
  const toggle = (obj, title, desc) =>
    switchControl(title, obj.enabled, (v) => {
      obj.enabled = v;
      markDirty();
    }, desc);
  const card = (id, title, ...kids) => h('section', { class: 'group', 'aria-labelledby': id }, h('div', { class: 'group-head' }, h('h2', { id, text: title })), ...kids);

  root.append(pageHead('AI features', 'Choose what Unburdened does on its own. Nothing is ever sent or deleted for you.'));
  if (!s.configExists) root.append(banner('warn', 'Connect your mail server and AI first.', 'Saving needs a working connection. Go to Connections.'));
  const errorBox = h('div', { tabindex: '-1' });
  root.append(errorBox);

  fields.workerToggle = toggle(st.worker, 'Run the background worker', 'Watches your Inbox and applies everything below to new mail. Off: nothing happens on its own.');
  root.append(card('ft-worker', 'Worker', fields.workerToggle));

  fields.maxChars = field({ label: 'Longest summary (characters)', input: num(st.summaries, 'maxChars', { min: 40, max: 500 }) });
  fields.hours = field({ label: 'Remind me after (hours without a reply)', input: num(st.reminders, 'hours', { min: 1, max: 1440 }) });
  fields.draftFrom = field({ label: 'Drafts are written from', input: txt(st.autoDrafts, 'from', { type: 'email', autocomplete: 'email', placeholder: 'you@example.com…' }) });
  const senders = h('textarea', { rows: 3, placeholder: 'boss@example.com\n@example.com…', text: st.autoDrafts.senders, oninput: (e) => {
    st.autoDrafts.senders = e.target.value;
    markDirty();
  } });
  fields.senders = field({ label: 'Only for these senders (optional)', input: senders, hint: 'One address or @domain per line. Empty: every sender.' });
  root.append(
    card(
      'ft-mail',
      'Reading and replying',
      toggle(st.summaries, 'One-line summaries', 'The AI writes one plain line about each new email. Shown on the Activity page.'),
      h('div', { class: 'form-grid' }, fields.maxChars),
      toggle(st.reminders, 'Reply reminders', 'When an email needing your reply gets no answer, it comes back to the top of your Inbox.'),
      h('div', { class: 'form-grid' }, fields.hours, labelSelect(st.reminders, 'label', 'Which label means “needs reply”')),
      toggle(st.autoDrafts, 'Reply drafts', 'The AI writes a draft reply and saves it in Drafts. It is never sent.'),
      h('div', { class: 'form-grid' }, fields.draftFrom, labelSelect(st.autoDrafts, 'label', 'Draft replies for mail labelled')),
      fields.senders,
      choiceGroup('Only when the email also has one of these labels (optional)', labelOptions, st.autoDrafts.labels, (v) => {
        st.autoDrafts.labels = v;
        markDirty();
      }),
    ),
  );

  fields.days = field({ label: 'Remind me after (business days)', input: num(st.followUps, 'businessDays', { min: 1, max: 60 }) });
  fields.briefTime = field({ label: 'Briefing time', input: txt(st.briefing, 'time', { type: 'time' }) });
  fields.briefTo = field({ label: 'Send the briefing to', input: txt(st.briefing, 'to', { type: 'email', autocomplete: 'email', placeholder: 'you@example.com…' }) });
  root.append(
    card(
      'ft-attention',
      'Attention',
      toggle(st.priority, 'Priority', 'Marks important mail. Important mail is never moved out of the Inbox or archived automatically.'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.priority.mailbox, onchange: (e) => {
        st.priority.mailbox = e.target.checked;
        markDirty();
      } }), 'Also put important mail in an “Important” folder'),
      toggle(st.followUps, 'Follow-ups', 'When you ask someone something and they do not answer, your sent email comes back to your Inbox.'),
      h('div', { class: 'form-grid' }, fields.days),
      toggle(st.briefing, 'Daily briefing', 'Once a day, a short email in your Inbox with what needs you.'),
      h('div', { class: 'form-grid' }, fields.briefTime, fields.briefTo),
    ),
  );
  root.append(
    card(
      'ft-move',
      'Moving mail',
      toggle(st.filing, 'Filing into folders', 'Uses the folder rules on the Sorting page. Rules that are off only log.'),
      toggle(st.autoArchive, 'Auto-archive', 'Uses the archive rules on the Sorting page. Rules that are off only log.'),
    ),
  );

  const save = h('button', { class: 'btn primary', type: 'button', text: 'Save AI features' });
  save.addEventListener('click', () =>
    busy(save, async () => {
      errorBox.replaceChildren();
      for (const f of Object.values(fields)) if (f.setError) f.setError('');
      const sections = {
        worker: { enabled: st.worker.enabled },
        summaries: { enabled: st.summaries.enabled, maxChars: st.summaries.maxChars },
        reminders: { enabled: st.reminders.enabled, hours: st.reminders.hours, ...(st.reminders.label ? { label: st.reminders.label } : {}) },
        autoDrafts: {
          enabled: st.autoDrafts.enabled,
          ...(st.autoDrafts.from ? { from: st.autoDrafts.from } : {}),
          senders: st.autoDrafts.senders.split(/\r?\n/).map((x) => x.trim()).filter(Boolean),
          labels: st.autoDrafts.labels,
          ...(st.autoDrafts.label ? { label: st.autoDrafts.label } : {}),
        },
        priority: { enabled: st.priority.enabled, mailbox: st.priority.mailbox },
        followUps: { enabled: st.followUps.enabled, businessDays: st.followUps.businessDays },
        briefing: { enabled: st.briefing.enabled, time: st.briefing.time, ...(st.briefing.to ? { to: st.briefing.to, from: st.briefing.from || st.briefing.to } : {}) },
        filing: sec.filing ? { enabled: st.filing.enabled } : { enabled: st.filing.enabled, rules: [] },
        autoArchive: sec.autoArchive ? { enabled: st.autoArchive.enabled } : { enabled: st.autoArchive.enabled, rules: [] },
      };
      if (!sec.summaries && !st.summaries.enabled) delete sections.summaries;
      if (!sec.reminders && !st.reminders.enabled) delete sections.reminders;
      if (!sec.autoDrafts && !st.autoDrafts.enabled) delete sections.autoDrafts;
      if (!sec.priority && !st.priority.enabled) delete sections.priority;
      if (!sec.followUps && !st.followUps.enabled) delete sections.followUps;
      if (!sec.briefing && !st.briefing.enabled) delete sections.briefing;
      if (!sec.filing && !st.filing.enabled) delete sections.filing;
      if (!sec.autoArchive && !st.autoArchive.enabled) delete sections.autoArchive;
      try {
        await api('POST', '/api/settings', { sections });
        dirty = false;
        toast('AI features saved.');
        await route(true);
      } catch (err) {
        const list = (err.data && err.data.errors) || [];
        const map = [
          [/^summaries\.maxChars/, fields.maxChars],
          [/^reminders\.hours/, fields.hours],
          [/^autoDrafts\.from/, fields.draftFrom],
          [/^autoDrafts\.senders/, fields.senders],
          [/^followUps\.businessDays/, fields.days],
          [/^briefing\.time/, fields.briefTime],
          [/^briefing\.(to|from)/, fields.briefTo],
        ];
        let first = null;
        for (const e of list) {
          const hit = map.find(([re]) => re.test(e));
          if (hit) {
            hit[1].setError(e);
            first = first || hit[1].input;
          }
        }
        errorBox.replaceChildren(banner('bad', err.message, list));
        if (first) first.focus();
        else errorBox.focus();
      }
    }),
  );
  root.append(h('div', { class: 'savebar' }, h('p', { class: 'small muted', text: 'Saving restarts the worker with the new settings.' }), save));
}

// ---------------------------------------------------------------- Preview

async function pagePreview(root, params) {
  root.classList.add('settings');
  const status = await api('GET', '/api/status');
  root.append(pageHead('Preview', 'See what Unburdened would do to your newest Inbox emails, without changing anything.'));
  if (status.setupMode) {
    root.append(banner('warn', 'Finish the setup first.', 'The preview needs a working mail and AI connection. Go to Connections.'));
    return;
  }
  const initial = Math.min(50, Math.max(1, Number(params.get('n')) || 20));
  const n = h('input', { type: 'number', inputmode: 'numeric', min: 1, max: 50, value: String(initial), name: 'limit' });
  const limitField = field({ label: 'How many of the newest Inbox emails', input: n });
  const run = h('button', { class: 'btn primary', type: 'submit', text: 'Run preview' });
  const out = h('div', { class: 'stack', 'aria-live': 'polite' });
  const form = h('form', { class: 'group', novalidate: true }, h('div', { class: 'inline-form' }, limitField, run), h('p', { class: 'hint', text: 'Each email goes to your AI model, so 50 can take a minute or two.' }));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const value = Number(n.value);
    if (!Number.isInteger(value) || value < 1 || value > 50) {
      limitField.setError('Choose a whole number from 1 to 50.');
      n.focus();
      return;
    }
    limitField.setError('');
    history.replaceState(null, '', `#/preview?n=${value}`);
    currentHash = window.location.hash;
    busy(run, async () => {
      out.replaceChildren(h('div', { class: 'skeleton block', 'aria-hidden': 'true' }), h('p', { class: 'muted', text: 'Asking the AI about each email…' }));
      try {
        const r = await api('POST', '/api/preview', { limit: value });
        out.replaceChildren(...previewResult(r));
      } catch (err) {
        out.replaceChildren(banner('bad', 'The preview failed.', err.message));
      }
    });
  });
  root.append(form, out);
}

function previewResult(r) {
  const items = r.items || [];
  const head = banner('ok', 'Nothing was changed. This only shows what Unburdened would do.', r.notes && r.notes.length ? r.notes : `Checked ${items.length} email${items.length === 1 ? '' : 's'}.`);
  if (items.length === 0) return [head, h('p', { class: 'hint', text: 'Your Inbox is empty.' })];
  const counts = { folder: 0, archive: 0 };
  const list = h('div', { class: 'list' });
  for (const it of items) {
    const willFolder = it.folders.find((f) => f.willAct);
    if (willFolder) counts.folder++;
    if (it.archive && it.archive.willAct) counts.archive++;
    const folderText = it.folders.length === 0 ? h('span', { class: 'muted', text: 'Stays where it is' }) : h('span', null, it.folders.map((f, i) => [i ? '; ' : '', `${f.action === 'copy' ? 'Copy to' : 'Move to'} ${f.folder} `, f.willAct ? pill('ok', 'would happen') : pill('warn', f.note)]));
    const archiveText = !it.archive ? h('span', { class: 'muted', text: 'No' }) : it.archive.willAct ? pill('ok', 'Archive') : h('span', null, 'Would match ', h('code', { text: it.archive.ruleId }), ' ', pill('warn', it.archive.note));
    list.append(
      h(
        'div',
        { class: 'item' },
        h('div', { class: 'item-top' }, h('span', { class: 'item-title', text: it.subject || '(no subject)' }), it.important ? pill('bad', 'Important') : null),
        h('div', { class: 'item-sub', text: it.from || '(unknown sender)' }),
        it.error
          ? h('p', { class: 'error-text', text: `Could not classify: ${it.error}` })
          : [
              h('div', { class: 'chips' }, it.labels.length ? it.labels.map((l) => h('span', { class: 'chip', title: l.source === 'rule' ? `From rule ${l.ruleId}` : 'Chosen by the AI', text: l.name })) : h('span', { class: 'muted small', text: 'No labels' })),
              h('dl', { class: 'kv small' }, h('dt', { text: 'Folder' }), h('dd', null, folderText), h('dt', { text: 'Archive' }), h('dd', null, archiveText)),
            ],
      ),
    );
  }
  const summary = h('p', { class: 'muted small num', text: `${items.length} checked · ${counts.folder} would be filed · ${counts.archive} would be archived · generated ${dateFmt.format(new Date(r.generatedAt))}` });
  return [head, h('section', { class: 'group', 'aria-label': 'Preview results' }, summary, list)];
}

// ---------------------------------------------------------------- Activity

const RUN_WORDS = {
  sync: 'Sorting new mail',
  backfill: 'Backfill',
  undo: 'Undo',
  archive: 'Auto-archive',
  file: 'Filing',
  reminder: 'Reply reminder',
  draft: 'Reply draft',
  snooze: 'Snooze',
  followup: 'Follow-up',
  briefing: 'Daily briefing',
  webhook: 'Webhook',
  workflow: 'Workflow',
};

async function pageActivity(root) {
  root.classList.add('settings');
  const a = await api('GET', '/api/activity');
  const refresh = h('button', { class: 'btn', type: 'button', text: 'Refresh', onclick: () => route(true) });
  root.append(pageHead('Activity', 'What Unburdened did, newest first. Undo puts back what a run changed.', refresh));
  if (a.setupMode) {
    root.append(banner('warn', 'Nothing yet.', 'Finish the setup on the Connections page first.'));
    return;
  }
  const problems = [...(a.problems || []).map((p) => ({ at: p.at, text: p.message })), ...(a.failedRuns || []).map((r) => ({ at: r.at, text: `${RUN_WORDS[r.kind] || r.kind} run #${r.id} failed: ${r.error}` }))];
  if (problems.length > 0) {
    root.append(
      h(
        'section',
        { class: 'group', 'aria-labelledby': 'ac-problems' },
        h('div', { class: 'group-head' }, h('h2', { id: 'ac-problems', text: 'Problems' }), pill('bad', String(problems.length))),
        h('div', { class: 'list' }, problems.slice(0, 15).map((p) => h('div', { class: 'item' }, h('div', { class: 'item-top' }, h('span', { class: 'item-sub', text: p.text }), h('span', { class: 'item-time' }, when(p.at)))))),
      ),
    );
  }

  const emails = h('div', { class: 'list' });
  for (const e of a.emails) {
    emails.append(
      h(
        'div',
        { class: 'item' },
        h('div', { class: 'item-top' }, h('span', { class: 'item-title', text: e.subject || '(no subject)' }), h('span', { class: 'item-time' }, when(e.at))),
        h('div', { class: 'item-sub', text: e.from || '' }),
        e.labels.length || e.important ? h('div', { class: 'chips' }, e.important ? pill('bad', 'Important') : null, e.labels.map((l) => h('span', { class: 'chip', text: l.name }))) : null,
        e.summary ? h('p', { class: 'small', text: e.summary }) : null,
        e.actions.length
          ? h('div', { class: 'actions-line' }, e.actions.map((x) => h('span', { class: x.status === 'undone' ? 'undone' : '' }, x.text, h('span', { class: 'muted' }, ` (run #${x.runId}${x.status === 'undone' ? ', undone' : ''})`))))
          : null,
      ),
    );
  }
  root.append(
    h(
      'section',
      { class: 'group', 'aria-labelledby': 'ac-emails' },
      h('h2', { id: 'ac-emails', text: 'Recent emails' }),
      a.emails.length ? emails : h('p', { class: 'hint', text: 'Nothing yet. When the worker sorts mail, it shows up here.' }),
    ),
  );

  const rows = a.runs.map((r) => {
    let undoCell = null;
    if (r.undoable) {
      const b = h('button', { class: 'btn small', type: 'button', text: 'Undo', 'aria-label': `Undo run ${r.id}` });
      b.addEventListener('click', async () => {
        const ok = await confirmDialog(`Undo run #${r.id}?`, `This puts back the ${r.changes} change${r.changes === 1 ? '' : 's'} it made on ${r.emails} email${r.emails === 1 ? '' : 's'}. Emails you changed since are left alone.`, 'Undo');
        if (!ok) return;
        await busy(b, async () => {
          try {
            const res = await api('POST', `/api/runs/${r.id}/undo`, {});
            const extra = [res.skipped.length ? `${res.skipped.length} skipped (changed since)` : '', res.failed.length ? `${res.failed.length} failed` : ''].filter(Boolean).join(', ');
            toast(`Run #${r.id} undone: ${res.restored} email${res.restored === 1 ? '' : 's'} put back${extra ? `; ${extra}` : ''}.`, res.failed.length ? 'bad' : '');
            await route(true);
          } catch (err) {
            toast(err.message, 'bad');
          }
        });
      });
      undoCell = b;
    } else if (r.undone) undoCell = h('span', { class: 'muted small', text: 'Undone' });
    const [kind, text] = r.status === 'done' ? ['ok', 'Done'] : r.status === 'failed' ? ['bad', 'Failed'] : r.status === 'running' ? ['warn', 'Running'] : ['warn', 'With errors'];
    return h(
      'tr',
      null,
      h('td', { class: 'num', text: `#${r.id}` }),
      h('td', null, r.kind === 'undo' && r.undoOf ? `Undo of #${r.undoOf}` : RUN_WORDS[r.kind] || r.kind, r.dryRun ? h('span', { class: 'muted', text: ' (dry run)' }) : null),
      h('td', null, when(r.startedAt)),
      h('td', { class: 'clip' }, pill(kind, text), r.changes ? h('span', { class: 'small num', text: ` ${r.changes} change${r.changes === 1 ? '' : 's'}, ${r.emails} email${r.emails === 1 ? '' : 's'}` }) : null, r.error ? h('div', { class: 'small error-text', text: r.error }) : null),
      h('td', null, undoCell),
    );
  });
  root.append(
    h(
      'section',
      { class: 'group', 'aria-labelledby': 'ac-runs' },
      h('h2', { id: 'ac-runs', text: 'Runs' }),
      rows.length
        ? h('div', { class: 'table-wrap' }, h('table', null, h('thead', null, h('tr', null, ['Run', 'What', 'When', 'Result', ''].map((t, i) => h('th', { scope: 'col', text: t, 'aria-label': i === 4 ? 'Undo' : null })))), h('tbody', null, rows)))
        : h('p', { class: 'hint', text: 'No runs with changes yet.' }),
    ),
  );
}

// ---------------------------------------------------------------- start

if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => undefined);
(async () => {
  // Once setup is complete the Inbox is the start page; until then, Status.
  const s = await refreshWorkerPill();
  if (!window.location.hash) history.replaceState(null, '', s && s.setupMode ? '#/status' : '#/inbox');
  route(true);
})();
