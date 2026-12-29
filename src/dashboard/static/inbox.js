// The inbox: folders, split tabs, a virtualized thread list, the reading pane, compose, the
// command palette and keyboard shortcuts. Mail content is never put on the page as HTML: text
// goes in with textContent, and HTML bodies load in a sandboxed iframe (no scripts) from
// /api/mail/body, which the server sanitizes and serves with its own strict CSP.

import { BINDINGS, displayKeys, eventStep, lookup } from './inbox-keys.js';
import { enqueue, replayPlan, requestFor } from './inbox-queue.js';
import { matchSnippets } from './inbox-snippets.js';
import { openCompose } from './inbox-compose.js';
import { buttonName, labelFor, nodes, overflowPlan } from './inbox-dom.js';
import { askPanel, threadAi } from './inbox-ai.js';
import { agendaStrip, instantEvent, inviteCard, isCalendarAttachment } from './calendar-ui.js';

const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');
const QUEUE_KEY = 'ub-inbox-queue';
const PAGE_SIZE = 50;
const REMOVING = new Set(['archive', 'trash', 'spam', 'not_spam', 'move', 'inbox', 'snooze', 'mute']);
const ACTION_WORDS = {
  archive: ['Archived', 'Archive'],
  inbox: ['Moved to Inbox', 'Move to Inbox'],
  trash: ['Moved to Trash', 'Trash'],
  move: ['Moved', 'Move'],
  label_add: ['Label added', 'Add label'],
  label_remove: ['Label removed', 'Remove label'],
  read: ['Marked read', 'Mark read'],
  unread: ['Marked unread', 'Mark unread'],
  star: ['Starred', 'Star'],
  unstar: ['Star removed', 'Unstar'],
  spam: ['Marked as spam', 'Spam'],
  not_spam: ['Moved out of spam', 'Not spam'],
};

// ---------------------------------------------------------------- small helpers

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  search: 'M11 4a7 7 0 105.2 11.7L20 19.5M11 4a7 7 0 010 14',
  archive: 'M4 7h16M5 7l1 12h12l1-12M9 11h6M4 4h16v3H4z',
  trash: 'M5 7h14M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  spam: 'M12 3l9 16H3zM12 10v4M12 17v.5',
  move: 'M3 7h6l2 2h10v10H3zM13 14h5M16 11l2 3-2 3',
  label: 'M3 12V4h8l9 9-8 8zM7.5 7.5v.01',
  snooze: 'M12 7v5l3 2M12 21a9 9 0 110-18 9 9 0 010 18z',
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9-4.3-4.1 5.9-.8z',
  unread: 'M4 6h16v12H4zM4 7l8 6 8-6',
  mute: 'M5 9v6h4l5 4V5L9 9zM17 9l4 6M21 9l-4 6',
  reply: 'M10 8L4 13l6 5M4 13h10a6 6 0 016 6',
  replyAll: 'M8 8l-5 5 5 5M13 8l-5 5 5 5M8 13h7a6 6 0 016 6',
  forward: 'M14 8l6 5-6 5M20 13H10a6 6 0 00-6 6',
  back: 'M15 5l-7 7 7 7',
  menu: 'M4 7h16M4 12h16M4 17h16',
  compose: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
  clip: 'M8 12l6-6a3 3 0 014 4l-8 8a5 5 0 01-7-7l7-7',
  inboxZero: 'M4 13l3-8h10l3 8v6H4zM4 13h5l1 2h4l1-2h5M9 9l2 2 4-4',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  event: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4M12 13v5M9.5 15.5h5',
};
function icon(name, label) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', name === 'more' ? '3.2' : '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', ICONS[name] || '');
  svg.append(p);
  return svg;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const yearFmt = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function shortDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return timeFmt.format(d);
  if (d.getFullYear() === now.getFullYear()) return dayFmt.format(d);
  return yearFmt.format(d);
}
function fullDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : fullFmt.format(d);
}
function fmtSize(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n}\u00a0B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}\u00a0KB`;
  return `${(n / 1024 / 1024).toFixed(1)}\u00a0MB`;
}
function personName(a) {
  if (!a) return '';
  return a.name || a.email || '';
}
function addrList(list) {
  return (list || []).map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(', ');
}
const isTyping = (el) => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

/** Simple fuzzy score: all query characters in order; earlier and tighter matches score higher. */
export function fuzzyScore(text, query) {
  const t = text.toLowerCase();
  const q = query.toLowerCase().trim();
  if (!q) return 1;
  const direct = t.indexOf(q);
  if (direct >= 0) return 1000 - direct;
  let ti = 0;
  let score = 0;
  let last = -1;
  for (const ch of q) {
    if (ch === ' ') continue;
    const at = t.indexOf(ch, ti);
    if (at < 0) return 0;
    score += at === last + 1 ? 5 : 1;
    last = at;
    ti = at + 1;
  }
  return score;
}

/** Turn http(s) links in plain text into safe links; everything else stays text. */
function linkify(text, h) {
  const out = [];
  const re = /\bhttps?:\/\/[^\s<>"')\]]+/gi;
  let at = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > at) out.push(text.slice(at, m.index));
    const url = m[0].replace(/[.,;:!?]+$/, '');
    out.push(h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: url }));
    at = m.index + url.length;
    re.lastIndex = at;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

// ---------------------------------------------------------------- offline storage

const idb = {
  db: null,
  open() {
    if (this.db) return this.db;
    this.db = new Promise((resolve) => {
      if (!('indexedDB' in window)) return resolve(null);
      const req = indexedDB.open('ub-inbox', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = () => {
        const db = req.result;
        // Let a delete (sign-out) go through right away.
        db.onversionchange = () => db.close();
        resolve(db);
      };
      req.onerror = () => resolve(null);
    });
    return this.db;
  },
  async get(key) {
    const db = await this.open();
    if (!db) return null;
    return new Promise((resolve) => {
      const r = db.transaction('kv').objectStore('kv').get(key);
      r.onsuccess = () => resolve(r.result ?? null);
      r.onerror = () => resolve(null);
    });
  },
  async set(key, value) {
    const db = await this.open();
    if (!db) return;
    await new Promise((resolve) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(value, key);
      tx.oncomplete = tx.onerror = () => resolve();
    });
  },
  async del(key) {
    const db = await this.open();
    if (!db) return;
    await new Promise((resolve) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').delete(key);
      tx.oncomplete = tx.onerror = () => resolve();
    });
  },
};
const THREAD_KEEP = 40;
async function cacheThread(thread) {
  try {
    await idb.set(`thread:${thread.threadId}`, { savedAt: Date.now(), thread });
    const index = (await idb.get('thread-index')) || [];
    const next = [thread.threadId, ...index.filter((id) => id !== thread.threadId)];
    for (const old of next.slice(THREAD_KEEP)) await idb.del(`thread:${old}`);
    await idb.set('thread-index', next.slice(0, THREAD_KEEP));
  } catch {
    /* the cache is a convenience only */
  }
}
/** Signing out clears the offline copies of mail kept in this browser. */
let signoutHooked = false;
function hookSignout() {
  if (signoutHooked) return;
  signoutHooked = true;
  const btn = document.getElementById('signout');
  if (btn) {
    btn.addEventListener('click', () => {
      try {
        localStorage.removeItem(QUEUE_KEY);
        indexedDB.deleteDatabase('ub-inbox');
      } catch {
        /* nothing to clear */
      }
    });
  }
}
function loadQueue() {
  try {
    const raw = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}
function saveQueue(q) {
  try {
    if (q.length) localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
    else localStorage.removeItem(QUEUE_KEY);
  } catch {
    /* storage full or blocked */
  }
}

// ---------------------------------------------------------------- the page

/**
 * Mount the inbox in `root`. `ui` carries the dashboard helpers (h, api, toast, confirmDialog).
 * Returns { update(params), cleanup() } so the router can change the view without a rebuild.
 */
export async function mountInbox(root, params, ui) {
  const { h, api, confirmDialog } = ui;
  hookSignout();
  root.classList.add('inbox-page');

  const toastsEl = document.getElementById('toasts');
  /** A toast with optional buttons. Returns { el, set(text), close() }. */
  function notify(text, opts = {}) {
    const span = h('span', { text });
    const row = h('div', { class: 'toast-row' }, span);
    for (const a of opts.actions || []) {
      row.append(
        h('button', {
          type: 'button',
          text: a.label,
          onclick: () => {
            close();
            a.run();
          },
        }),
      );
    }
    const el = h('div', { class: `toast${opts.kind === 'bad' ? ' bad' : ''}` }, row);
    toastsEl.append(el);
    let timer = null;
    const close = () => {
      clearTimeout(timer);
      el.remove();
    };
    if (opts.sticky !== true) timer = setTimeout(close, opts.ms || (opts.kind === 'bad' ? 9000 : opts.actions ? 8000 : 4000));
    return { el, close, set: (t) => (span.textContent = t) };
  }

  // Calendar pieces: the "Today" strip, invitation cards and Instant Event.
  const calCtx = { h, api, busy: ui.busy, onCalendarChanged: () => agenda.refresh() };
  const agenda = agendaStrip(calCtx);
  const agendaTimer = setInterval(() => {
    if (!document.hidden) void agenda.refresh();
  }, 300_000);

  // ---------- state ----------
  const state = {
    boot: null,
    view: { tab: null, mailbox: null, q: '', thread: null },
    items: [],
    total: null,
    nextPosition: 0,
    loading: false,
    listKey: '',
    listError: null,
    cursor: 0,
    checked: new Set(),
    thread: null,
    threadCache: new Map(),
    undo: [],
    compose: null,
    online: navigator.onLine,
    queue: loadQueue(),
    live: null,
    pollTimer: null,
    refreshTimer: null,
    keySeq: '',
    keyTimer: null,
    destroyed: false,
  };

  // ---------- layout ----------
  const grid = h('div', { class: 'ib' });
  const foldersEl = h('nav', { class: 'ib-folders', 'aria-label': 'Folders and labels', id: 'ib-folders' });
  const searchInput = h('input', {
    type: 'search',
    id: 'ib-q',
    name: 'q',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'Search, e.g. from:ann has:attachment…',
    'aria-label': 'Search mail',
    'aria-describedby': 'ib-q-help',
    enterkeyhint: 'search',
  });
  const searchForm = h(
    'form',
    {
      class: 'ib-search',
      role: 'search',
      onsubmit: (e) => {
        e.preventDefault();
        go({ q: searchInput.value.trim(), thread: null });
        listEl.focus();
      },
    },
    icon('search'),
    searchInput,
    h('p', { class: 'sr-only', id: 'ib-q-help', text: 'Words, or from:, to:, subject:, text:, in:folder, label:, before:YYYY-MM-DD, after:YYYY-MM-DD, has:attachment, is:unread. A minus in front excludes, e.g. -from:ann. Press Enter to search.' }),
  );
  const foldersToggle = h('button', {
    type: 'button',
    class: 'btn ghost small folders-toggle',
    'aria-label': 'Show folders',
    'aria-expanded': 'false',
    'aria-controls': 'ib-folders',
    onclick: () => {
      const open = !grid.classList.contains('folders-open');
      grid.classList.toggle('folders-open', open);
      foldersToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    },
  });
  foldersToggle.append(icon('menu'));
  const composeBtn = h('button', { type: 'button', class: 'btn primary small', onclick: () => compose({ mode: 'new' }) }, icon('compose'), h('span', { text: 'Compose' }));
  composeBtn.setAttribute('aria-keyshortcuts', 'C');
  const tabsEl = h('nav', { class: 'ib-tabs', 'aria-label': 'Inbox tabs' });
  const statusEl = h('div', { class: 'ib-status', role: 'status', hidden: true });
  const listHeading = h('h1', { class: 'sr-only', tabindex: '-1', text: 'Inbox' });
  const spacer = h('div', { class: 'ib-spacer' });
  const listEl = h('div', { class: 'ib-list', role: 'listbox', tabindex: '0', 'aria-label': 'Conversations', 'aria-multiselectable': 'true' }, spacer);
  const listCol = h(
    'section',
    { class: 'ib-listcol', 'aria-label': 'Conversation list' },
    listHeading,
    h('div', { class: 'ib-top' }, h('div', { class: 'row' }, foldersToggle, searchForm, composeBtn), tabsEl),
    statusEl,
    listEl,
  );
  const reader = h('section', { class: 'ib-reader', 'aria-label': 'Reading pane', tabindex: '-1' });
  grid.append(foldersEl, listCol, reader);
  root.replaceChildren(grid);

  // ---------- data ----------
  async function loadBoot() {
    try {
      state.boot = await api('GET', '/api/mail/bootstrap');
      idb.set('boot', state.boot);
    } catch (err) {
      if (err.status === 0) state.boot = await idb.get('boot');
      if (!state.boot) throw err;
      setStatus('You are offline. Showing what this browser kept.');
    }
  }

  const mailboxBy = (id) => (state.boot.mailboxes || []).find((m) => m.id === id);
  const roleBox = (role) => (state.boot.mailboxes || []).find((m) => m.role === role);
  const defaultTab = () => (state.boot.tabs && state.boot.tabs[0] ? state.boot.tabs[0].id : null);

  function setStatus(text, kind) {
    statusEl.textContent = text || '';
    statusEl.hidden = !text;
    if (kind) statusEl.dataset.kind = kind;
    else delete statusEl.dataset.kind;
  }
  function showQueueStatus() {
    if (!state.online) setStatus(state.queue.length ? `Offline. ${state.queue.length} change${state.queue.length === 1 ? '' : 's'} will be made when you are back online.` : 'You are offline. Archive, labels, star and read changes wait until you are back; nothing is sent.');
    else if (state.queue.length) setStatus(`Syncing ${state.queue.length} offline change${state.queue.length === 1 ? '' : 's'}…`);
    else setStatus('');
  }

  function viewKey(v = state.view) {
    return JSON.stringify([v.tab, v.mailbox, v.q]);
  }
  function viewTitle() {
    const v = state.view;
    if (v.q) return `Search: ${v.q}`;
    if (v.mailbox) return (mailboxBy(v.mailbox) || {}).path || 'Folder';
    const t = (state.boot.tabs || []).find((x) => x.id === v.tab);
    return t ? t.name : 'Inbox';
  }
  function isInboxView() {
    return !state.view.q && !state.view.mailbox;
  }

  async function loadList(reset) {
    const key = viewKey();
    if (reset) {
      state.listKey = key;
      state.items = [];
      state.total = null;
      state.nextPosition = 0;
      state.cursor = 0;
      state.checked.clear();
      state.listError = null;
      listEl.scrollTop = 0;
    }
    if (state.loading || state.nextPosition === null) return;
    state.loading = true;
    renderList();
    const v = state.view;
    const qs = new URLSearchParams();
    if (v.mailbox) qs.set('mailbox', v.mailbox);
    else if (v.tab) qs.set('tab', v.tab);
    if (v.q) qs.set('q', v.q);
    qs.set('position', String(state.nextPosition));
    qs.set('limit', String(PAGE_SIZE));
    try {
      const res = await api('GET', `/api/mail/threads?${qs}`);
      if (state.destroyed || state.listKey !== key) return;
      state.items.push(...res.threads.filter((t) => !state.items.some((x) => x.threadId === t.threadId)));
      state.total = res.total;
      state.nextPosition = res.nextPosition;
      if (res.position === 0) idb.set(`list:${key}`, { items: res.threads, total: res.total });
    } catch (err) {
      if (state.listKey !== key) return;
      if (err.status === 0 && state.items.length === 0) {
        const cached = await idb.get(`list:${key}`);
        if (cached) {
          state.items = cached.items;
          state.total = cached.total;
        }
        state.nextPosition = null;
        state.listError = cached ? null : 'You are offline and this list was not saved in this browser.';
      } else {
        state.listError = err.message;
        if (err.status === 400) state.nextPosition = null;
      }
    } finally {
      state.loading = false;
    }
    renderList();
  }

  /** Re-read the loaded part of the list (live update), keeping the cursor on the same thread. */
  async function refreshList() {
    if (state.loading || !state.online) return;
    const key = viewKey();
    const keepId = state.items[state.cursor] ? state.items[state.cursor].threadId : null;
    const v = state.view;
    const qs = new URLSearchParams();
    if (v.mailbox) qs.set('mailbox', v.mailbox);
    else if (v.tab) qs.set('tab', v.tab);
    if (v.q) qs.set('q', v.q);
    qs.set('position', '0');
    qs.set('limit', String(Math.min(100, Math.max(PAGE_SIZE, state.items.length))));
    try {
      const res = await api('GET', `/api/mail/threads?${qs}`);
      if (state.destroyed || viewKey() !== key) return;
      state.items = res.threads;
      state.total = res.total;
      state.nextPosition = res.nextPosition;
      state.listError = null;
      const at = keepId ? state.items.findIndex((t) => t.threadId === keepId) : -1;
      if (at >= 0) state.cursor = at;
      else state.cursor = Math.min(state.cursor, Math.max(0, state.items.length - 1));
      for (const id of [...state.checked]) if (!state.items.some((t) => t.threadId === id)) state.checked.delete(id);
      renderList();
    } catch {
      /* the next change or poll tries again */
    }
    try {
      const b = await api('GET', '/api/mail/bootstrap');
      state.boot = b;
      renderFolders();
    } catch {
      /* keep the old folder counts */
    }
  }
  function scheduleRefresh() {
    clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(() => void refreshList(), 400);
  }

  // ---------- folders + tabs ----------
  function renderFolders() {
    const b = state.boot;
    const v = state.view;
    const mbs = b.mailboxes || [];
    const byId = new Map(mbs.map((m) => [m.id, m]));
    const depth = (m) => {
      let d = 0;
      let cur = m;
      while (cur && cur.parentId && d < 3) {
        cur = byId.get(cur.parentId);
        d++;
      }
      return d;
    };
    const roleNames = { inbox: 'Inbox', drafts: 'Drafts', sent: 'Sent', archive: 'Archive', junk: 'Spam', trash: 'Trash' };
    const folderLinks = mbs.map((m) => {
      const cur = v.mailbox === m.id || (!v.mailbox && !v.q && m.role === 'inbox');
      const count = m.role === 'drafts' ? m.total : m.unreadThreads || m.unread;
      return h(
        'li',
        null,
        h(
          'a',
          {
            href: hrefFor(m.role === 'inbox' ? { tab: defaultTab() } : { mailbox: m.id }),
            class: `depth-${depth(m)}`,
            'aria-current': cur ? 'page' : null,
            title: m.path,
          },
          h('span', { class: 'name', text: m.role ? roleNames[m.role] || m.name : m.name }),
          count ? h('span', { class: 'count', text: String(count), 'aria-label': m.role === 'drafts' ? `${count} drafts` : `${count} unread` }) : null,
        ),
      );
    });
    const labelLinks = (b.labels || []).map((l) => {
      const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
      if (l.color) dot.style.background = l.color;
      const q = `label:"${l.name}"`;
      return h('li', null, h('a', { href: hrefFor({ q }), 'aria-current': v.q === q ? 'page' : null }, dot, h('span', { class: 'name', text: l.name })));
    });
    // Inbox settings is in the main menu; it is not repeated here.
    foldersEl.replaceChildren(
      ...nodes(
        agenda.el,
        h('div', null, h('h2', { text: 'Folders' }), h('ul', null, folderLinks)),
        labelLinks.length ? h('div', null, h('h2', { text: 'Labels' }), h('ul', null, labelLinks)) : null,
      ),
    );
  }
  function renderTabs() {
    const v = state.view;
    const tabs = state.boot.tabs || [];
    tabsEl.hidden = tabs.length < 2 && !v.mailbox && !v.q;
    tabsEl.replaceChildren(
      ...tabs.map((t) => h('a', { href: hrefFor({ tab: t.id }), 'aria-current': !v.mailbox && !v.q && v.tab === t.id ? 'page' : null, text: t.name })),
    );
  }

  // ---------- URL ----------
  function hrefFor(next) {
    const qs = new URLSearchParams();
    if (next.tab) qs.set('tab', next.tab);
    if (next.mailbox) qs.set('mailbox', next.mailbox);
    if (next.q) qs.set('q', next.q);
    if (next.thread) qs.set('thread', next.thread);
    const s = qs.toString();
    return `#/inbox${s ? `?${s}` : ''}`;
  }
  /** Change the view through the URL, so Back works; the router calls update(). */
  function go(change) {
    const v = state.view;
    const listChange = 'tab' in change || 'mailbox' in change || 'q' in change;
    const next = listChange ? { tab: null, mailbox: null, q: '', thread: null, ...change } : { ...v, ...change };
    if (!next.mailbox && !next.q && !next.tab) next.tab = defaultTab();
    const href = hrefFor(next);
    if (window.location.hash === href) return;
    window.location.hash = href;
  }
  function readParams(p) {
    return {
      tab: p.get('tab') || null,
      mailbox: p.get('mailbox') || null,
      q: (p.get('q') || '').slice(0, 500),
      thread: p.get('thread') || null,
    };
  }

  async function update(p) {
    const next = readParams(p);
    if (!next.mailbox && !next.q && !next.tab) next.tab = defaultTab();
    const listChanged = viewKey(next) !== viewKey();
    state.view = next;
    searchInput.value = next.q;
    if (listChanged) {
      listHeading.textContent = viewTitle();
      document.title = `${viewTitle()} · Unburdened`;
      renderFolders();
      renderTabs();
      void loadList(true);
      grid.classList.remove('folders-open');
      foldersToggle.setAttribute('aria-expanded', 'false');
    }
    if (next.thread) {
      if (!state.thread || state.thread.threadId !== next.thread) await showThread(next.thread);
    } else closeThread();
  }

  // ---------- the list (virtualized) ----------
  // The row height is measured from a hidden sample row, so the sender, subject and snippet
  // lines always fit, whatever the text size (browser setting or zoom) and layout.
  let rowMeasure = { key: '', px: 76 };
  const rowHeight = () => {
    const key = `${getComputedStyle(document.documentElement).fontSize}|${window.matchMedia('(max-width: 860px)').matches ? 'n' : 'w'}`;
    if (rowMeasure.key === key) return rowMeasure.px;
    const probe = h(
      'div',
      { class: 'ib-row unread probe', 'aria-hidden': 'true' },
      h('span', { class: 'unread-dot' }),
      h('span', { class: 'who', text: 'Sample' }),
      h('span', { class: 'meta' }, h('time', { text: '12:00' })),
      h('span', { class: 'subj', text: 'Sample' }),
      h('span', { class: 'line3' }, h('span', { class: 'lbl', text: 'Sample' }), h('span', { class: 'snippet', text: 'Sample' })),
    );
    listEl.append(probe);
    const px = Math.ceil(probe.getBoundingClientRect().height);
    probe.remove();
    rowMeasure = { key, px: px > 0 ? Math.max(56, px) : 76 };
    listEl.style.setProperty('--ib-row', `${rowMeasure.px}px`);
    return rowMeasure.px;
  };
  let rafPending = false;
  function renderList() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      drawList();
    });
  }
  function drawList() {
    const items = state.items;
    const rh = rowHeight();
    const old = listEl.querySelector('.ib-empty, .ib-more');
    if (old) old.remove();
    if (items.length === 0) {
      spacer.style.height = '0px';
      spacer.replaceChildren();
      listEl.removeAttribute('aria-activedescendant');
      if (state.loading) {
        listEl.append(h('div', { class: 'ib-more', text: 'Loading…' }));
      } else if (state.listError) {
        listEl.append(h('div', { class: 'ib-empty', role: 'alert' }, h('h2', { text: 'This list could not be loaded' }), h('p', { text: state.listError }), h('button', { type: 'button', class: 'btn small', text: 'Try again', onclick: () => loadList(true) })));
      } else if (isInboxView()) {
        const svg = icon('inboxZero');
        listEl.append(h('div', { class: 'ib-empty' }, svg, h('h2', { text: 'Inbox zero' }), h('p', { text: 'Nothing left here. Enjoy the quiet.' })));
      } else {
        listEl.append(h('div', { class: 'ib-empty' }, h('h2', { text: state.view.q ? 'No results' : 'Nothing here' }), h('p', { text: state.view.q ? 'Try fewer words or a different filter.' : 'This folder is empty.' })));
      }
      return;
    }
    state.cursor = Math.max(0, Math.min(state.cursor, items.length - 1));
    spacer.style.height = `${items.length * rh}px`;
    const top = listEl.scrollTop;
    const height = listEl.clientHeight || 600;
    const first = Math.max(0, Math.floor(top / rh) - 6);
    const last = Math.min(items.length - 1, Math.ceil((top + height) / rh) + 6);
    const rows = [];
    for (let i = first; i <= last; i++) rows.push(rowFor(items[i], i, rh));
    // Keep the cursor row in the DOM so aria-activedescendant always points at something.
    if (state.cursor < first || state.cursor > last) rows.push(rowFor(items[state.cursor], state.cursor, rh));
    spacer.replaceChildren(...rows);
    listEl.setAttribute('aria-activedescendant', `ib-row-${state.cursor}`);
    if (state.loading) listEl.append(h('div', { class: 'ib-more', text: 'Loading more…' }));
    else if (state.listError) listEl.append(h('div', { class: 'ib-more', role: 'alert' }, h('span', { text: `${state.listError} ` }), h('button', { type: 'button', class: 'btn small', text: 'Try again', onclick: () => loadList(false) })));
    // Infinite scroll: load the next page when the end is near.
    if (state.nextPosition !== null && !state.loading && !state.listError && last >= items.length - 15) void loadList(false);
  }
  function rowFor(t, i, rh) {
    const selected = i === state.cursor;
    const who = t.draft ? 'Draft' : t.participants && t.participants.length ? t.participants.join(', ') : personName(t.from) || '(no sender)';
    const meta = h('span', { class: 'meta' });
    if (t.hasAttachment) meta.append(icon('clip', 'Has attachments'));
    if (t.flagged) {
      const s = icon('star', 'Starred');
      s.classList.add('star');
      s.setAttribute('fill', 'currentColor');
      meta.append(s);
    }
    if (t.muted) meta.append(icon('mute', 'Muted'));
    if (t.receivedAt) meta.append(h('time', { datetime: t.receivedAt, title: fullDate(t.receivedAt), text: shortDate(t.receivedAt) }));
    const labels = (t.labels || []).slice(0, 3).map((kw) => {
      const l = labelFor(kw, state.boot.labels);
      const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
      if (l.color) dot.style.background = l.color;
      return h('span', { class: 'lbl' }, dot, l.name);
    });
    const row = h(
      'div',
      {
        class: `ib-row${t.unread ? ' unread' : ''}${state.checked.has(t.threadId) ? ' is-checked' : ''}`,
        role: 'option',
        id: `ib-row-${i}`,
        'aria-selected': selected ? 'true' : 'false',
        'aria-checked': state.checked.size ? (state.checked.has(t.threadId) ? 'true' : 'false') : null,
        'aria-setsize': state.total ?? state.items.length,
        'aria-posinset': i + 1,
        onclick: (e) => {
          state.cursor = i;
          if (e.metaKey || e.ctrlKey) toggleCheck(t.threadId);
          else openItem(t);
        },
      },
      h('span', { class: 'unread-dot', 'aria-hidden': 'true' }),
      h('span', { class: 'who' }, who, t.count > 1 ? h('span', { class: 'muted', text: ` ${t.count}` }) : null, t.unread ? h('span', { class: 'sr-only', text: ', unread' }) : null),
      meta,
      h('span', { class: 'subj', text: t.subject || '(no subject)' }),
      h('span', { class: 'line3' }, labels, h('span', { class: `snippet${t.summary ? ' ai' : ''}`, text: t.summary || t.preview || '' })),
    );
    row.style.top = `${i * rh}px`;
    return row;
  }
  listEl.addEventListener('scroll', renderList, { passive: true });
  const resizeObs = new ResizeObserver(() => renderList());
  resizeObs.observe(listEl);

  function scrollCursorIntoView() {
    const rh = rowHeight();
    const top = state.cursor * rh;
    if (top < listEl.scrollTop) listEl.scrollTop = top;
    else if (top + rh > listEl.scrollTop + listEl.clientHeight) listEl.scrollTop = top + rh - listEl.clientHeight;
    renderList();
  }
  function moveCursor(delta) {
    if (state.items.length === 0) return;
    state.cursor = Math.max(0, Math.min(state.items.length - 1, state.cursor + delta));
    scrollCursorIntoView();
    if (state.view.thread) openItem(state.items[state.cursor], { replace: true });
  }
  function toggleCheck(id) {
    if (state.checked.has(id)) state.checked.delete(id);
    else state.checked.add(id);
    renderList();
    setStatus(state.checked.size ? `${state.checked.size} selected. Actions apply to all of them.` : '', 'ok');
  }
  function openItem(t, opts = {}) {
    if (!t) return;
    const drafts = roleBox('drafts');
    if (t.draft && drafts && t.mailboxIds.includes(drafts.id)) {
      compose({ draftId: t.emailId });
      return;
    }
    if (opts.replace) {
      history.replaceState(null, '', hrefFor({ ...state.view, thread: t.threadId }));
      void update(new URLSearchParams(hrefFor({ ...state.view, thread: t.threadId }).split('?')[1] || ''));
    } else go({ thread: t.threadId });
  }

  // ---------- the reading pane ----------
  function closeThread() {
    state.thread = null;
    grid.classList.remove('reading');
    reader.replaceChildren(
      h(
        'div',
        { class: 'ib-placeholder' },
        h('p', { text: 'Pick a conversation to read it.' }),
        h('p', null, h('kbd', { text: 'J' }), ' ', h('kbd', { text: 'K' }), ' to move, ', h('kbd', { text: 'Enter' }), ' to open, ', h('kbd', { text: '?' }), ' for all shortcuts'),
      ),
    );
  }

  async function fetchThread(id) {
    const cached = state.threadCache.get(id);
    if (cached && Date.now() - cached.at < 60_000) return cached.thread;
    try {
      const thread = await api('GET', `/api/mail/thread/${encodeURIComponent(id)}`);
      state.threadCache.set(id, { at: Date.now(), thread });
      if (state.threadCache.size > 30) state.threadCache.delete(state.threadCache.keys().next().value);
      void cacheThread(thread);
      return thread;
    } catch (err) {
      if (err.status === 0) {
        const saved = await idb.get(`thread:${id}`);
        if (saved) return { ...saved.thread, offline: true };
      }
      throw err;
    }
  }

  async function showThread(id) {
    grid.classList.add('reading');
    const idx = state.items.findIndex((t) => t.threadId === id);
    if (idx >= 0) {
      state.cursor = idx;
      scrollCursorIntoView();
    }
    reader.replaceChildren(h('div', { class: 'ib-placeholder', 'aria-busy': 'true' }, h('div', { class: 'skeleton block', 'aria-hidden': 'true' }), h('p', { text: 'Loading…' })));
    let thread;
    try {
      thread = await fetchThread(id);
    } catch (err) {
      if (state.view.thread !== id) return;
      reader.replaceChildren(h('div', { class: 'ib-placeholder', role: 'alert' }, h('p', { text: err.status === 404 ? 'This conversation no longer exists.' : `It could not be loaded: ${err.message}` }), h('button', { type: 'button', class: 'btn small', text: 'Back to the list', onclick: () => go({ thread: null }) })));
      return;
    }
    if (state.view.thread !== id || state.destroyed) return;
    state.thread = thread;
    renderThread(thread);
    // Mark read (quietly: no undo toast), then prefetch the next conversation.
    const item = state.items.find((t) => t.threadId === id);
    if (item && item.unread && !thread.offline) {
      item.unread = false;
      renderList();
      runAction('read', { threadIds: [id], quiet: true });
    }
    const nextItem = state.items[state.cursor + 1];
    if (nextItem && state.online) fetchThread(nextItem.threadId).catch(() => undefined);
  }

  /**
   * The conversation toolbar: one line of icon buttons, each with a visible tooltip and an
   * accessible name that includes its shortcut. What does not fit moves into a "More actions"
   * menu, lowest priority first (see overflowPlan).
   */
  let toolbarObserver = null;
  function buildToolbar(defs) {
    const menuId = `ib-more-${Date.now()}`;
    const toolbar = h('div', { class: 'ib-toolbar', role: 'toolbar', 'aria-label': 'Conversation actions' });
    const menu = h('div', { class: 'ib-menu', role: 'menu', id: menuId, 'aria-label': 'More actions', hidden: true });
    const moreBtn = h('button', {
      type: 'button',
      class: 'btn ghost tip',
      'aria-label': 'More actions',
      'data-tip': 'More actions',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      'aria-controls': menuId,
      hidden: true,
      onclick: () => (menu.hidden ? openMenu() : closeMenu()),
    });
    moreBtn.append(icon('more'));
    const acts = defs.map((d) => {
      if (d.sep) return { ...d, el: h('span', { class: 'sep', 'aria-hidden': 'true' }) };
      const shortcut = displayKeys(d.keys, isMac);
      const b = h('button', {
        type: 'button',
        class: `btn ghost tip${d.cls ? ` ${d.cls}` : ''}`,
        'aria-label': buttonName(d.label, shortcut),
        'data-tip': `${d.label} · ${shortcut}`,
        'aria-pressed': d.pressed === undefined ? null : d.pressed ? 'true' : 'false',
        onclick: d.run,
      });
      b.setAttribute('aria-keyshortcuts', d.keys.split('+').map((p) => (p === 'shift' ? 'Shift' : p.toUpperCase())).join('+'));
      b.append(icon(d.icon));
      return { ...d, el: b, shortcut };
    });
    let moved = [];
    const onOutside = (e) => {
      if (!menu.contains(e.target) && e.target !== moreBtn && !moreBtn.contains(e.target)) closeMenu();
    };
    function closeMenu(focusBack) {
      if (menu.hidden) return;
      menu.hidden = true;
      moreBtn.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', onOutside, true);
      if (focusBack) moreBtn.focus();
    }
    function openMenu() {
      menu.replaceChildren(
        ...moved.map((a) =>
          h('button', { type: 'button', role: 'menuitem', tabindex: '-1', 'aria-keyshortcuts': a.el.getAttribute('aria-keyshortcuts'), onclick: () => { closeMenu(); a.run(); } }, icon(a.icon), h('span', { class: 't', text: a.label }), h('kbd', { text: a.shortcut })),
        ),
      );
      menu.hidden = false;
      moreBtn.setAttribute('aria-expanded', 'true');
      document.addEventListener('pointerdown', onOutside, true);
      const first = menu.querySelector('[role="menuitem"]');
      if (first) first.focus();
    }
    menu.addEventListener('keydown', (e) => {
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      const at = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
        if (next) next.focus();
      } else if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        const next = e.key === 'Home' ? items[0] : items[items.length - 1];
        if (next) next.focus();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeMenu(true);
      } else if (e.key === 'Tab') closeMenu();
    });
    const fit = () => {
      if (!toolbar.isConnected) return;
      for (const a of acts) a.el.hidden = false;
      moreBtn.hidden = false;
      const moreWidth = moreBtn.offsetWidth;
      moreBtn.hidden = true;
      const gap = parseFloat(getComputedStyle(toolbar).columnGap) || 4;
      const shown = acts.filter((a) => a.el.getClientRects().length > 0);
      const hide = new Set(overflowPlan(shown.map((a) => ({ key: a.key, width: a.el.offsetWidth, priority: a.priority })), toolbar.clientWidth, gap, moreWidth));
      for (const a of acts) if (hide.has(a.key)) a.el.hidden = true;
      moved = acts.filter((a) => hide.has(a.key) && !a.sep);
      moreBtn.hidden = moved.length === 0;
      if (moved.length === 0) closeMenu();
      // Tooltips of the last buttons open towards the left, so they are not cut off.
      const visible = [...acts.filter((a) => !a.el.hidden && !a.sep).map((a) => a.el), ...(moreBtn.hidden ? [] : [moreBtn])];
      visible.forEach((el, i) => el.classList.toggle('tip-end', i >= visible.length - 3));
    };
    toolbar.append(...acts.map((a) => a.el), moreBtn, menu, h('div', { class: 'slot', 'data-slot': 'thread-header', 'aria-label': 'More actions' }));
    if (toolbarObserver) toolbarObserver.disconnect();
    toolbarObserver = new ResizeObserver(() => fit());
    toolbarObserver.observe(toolbar);
    requestAnimationFrame(fit);
    return toolbar;
  }

  function renderThread(thread) {
    const last = thread.messages[thread.messages.length - 1];
    const inJunk = last && roleBox('junk') && last.mailboxIds.includes(roleBox('junk').id);
    const item = state.items.find((t) => t.threadId === thread.threadId);
    const flagged = item ? item.flagged : thread.messages.some((m) => m.keywords.includes('$flagged'));
    const toolbar = buildToolbar([
      { key: 'back', icon: 'back', label: 'Back to the list', keys: 'u', run: () => go({ thread: null }), cls: 'back-btn', priority: Infinity },
      { key: 'archive', icon: 'archive', label: 'Archive', keys: 'e', run: () => doAction('archive'), priority: 100 },
      { key: 'trash', icon: 'trash', label: 'Move to Trash', keys: '#', run: () => doAction('trash'), priority: 90 },
      { key: 'spam', icon: 'spam', label: inJunk ? 'Not spam' : 'Mark as spam', keys: '!', run: () => doAction('spam'), priority: 30 },
      { key: 'sep1', sep: true, priority: 15 },
      { key: 'move', icon: 'move', label: 'Move to folder', keys: 'v', run: () => pickMove(), priority: 50 },
      { key: 'label', icon: 'label', label: 'Label', keys: 'l', run: () => pickLabel(), priority: 60 },
      { key: 'snooze', icon: 'snooze', label: 'Snooze', keys: 'h', run: () => pickSnooze(), priority: 45 },
      { key: 'star', icon: 'star', label: flagged ? 'Remove star' : 'Star', keys: 's', run: () => doAction('star'), pressed: flagged, priority: 40 },
      { key: 'unread', icon: 'unread', label: 'Mark unread', keys: 'shift+u', run: () => doAction('unread'), priority: 20 },
      { key: 'mute', icon: 'mute', label: thread.muted ? 'Unmute' : 'Mute conversation', keys: 'm', run: () => doMute(), priority: 10 },
      { key: 'sep2', sep: true, priority: 16 },
      { key: 'reply', icon: 'reply', label: 'Reply', keys: 'r', run: () => compose({ mode: 'reply', emailId: last.id }), priority: 95 },
      { key: 'replyAll', icon: 'replyAll', label: 'Reply all', keys: 'a', run: () => compose({ mode: 'replyAll', emailId: last.id }), priority: 85 },
      { key: 'forward', icon: 'forward', label: 'Forward', keys: 'f', run: () => compose({ mode: 'forward', emailId: last.id }), priority: 80 },
      thread.offline ? null : { key: 'event', icon: 'event', label: 'Instant Event', keys: 'shift+e', run: () => instantEvent(calCtx, thread.threadId), priority: 25 },
    ].filter(Boolean));
    const labelChips = (item ? item.labels : []).map((kw) => {
      const l = labelFor(kw, state.boot.labels);
      const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
      if (l.color) dot.style.background = l.color;
      return h('span', { class: 'lbl' }, dot, l.name);
    });
    const head = h(
      'header',
      { class: 'ib-thread-head' },
      toolbar,
      h('h1', { tabindex: '-1', text: thread.subject || '(no subject)' }),
      labelChips.length || thread.muted || thread.offline
        ? h('div', { class: 'row' }, labelChips, thread.muted ? h('span', { class: 'pill', text: 'Muted: new mail here is archived' }) : null, thread.offline ? h('span', { class: 'pill warn', text: 'Offline copy' }) : null)
        : null,
    );
    const msgs = thread.messages.map((m, i) => messageView(m, i === thread.messages.length - 1 || !m.keywords.includes('$seen')));
    const lastIncoming = [...thread.messages].reverse().find((m) => !m.keywords.includes('$draft')) || last;
    state.threadAi = thread.offline
      ? null
      : threadAi({
          h,
          api,
          thread,
          online: () => state.online,
          reply: (text) => compose({ mode: 'reply', emailId: lastIncoming.id, prefill: text }),
          editDraft: (draftId) => compose({ draftId }),
          discardDraft: async (draftId) => {
            try {
              await api('POST', `/api/mail/draft/${encodeURIComponent(draftId)}/discard`, {});
              notify('Draft discarded (moved to Trash).');
              if (state.thread && state.thread.threadId === thread.threadId) await showThread(thread.threadId);
            } catch (err) {
              notify(`Could not discard the draft: ${err.message}`, { kind: 'bad' });
            }
          },
        });
    const main = h('div', { class: 'ib-thread-main' }, head, state.threadAi ? state.threadAi.el : null, msgs);
    const contactEl = h('aside', { class: 'ib-contact', 'aria-label': 'About this contact' });
    const wrap = h('article', { class: `ib-thread${thread.contact ? ' has-contact' : ''}`, 'aria-labelledby': null }, main, thread.contact ? contactEl : null);
    reader.replaceChildren(wrap);
    reader.scrollTop = 0;
    if (thread.contact) void renderContact(contactEl, thread.contact);
    // Show the newest message.
    const lastEl = msgs[msgs.length - 1];
    if (lastEl && msgs.length > 1) requestAnimationFrame(() => lastEl.scrollIntoView({ block: 'nearest' }));
  }

  function messageView(m, expanded) {
    const from = m.from[0] || null;
    const headId = `ib-mh-${m.id}`;
    const article = h('article', { class: `ib-msg${expanded ? '' : ' collapsed'}`, 'data-id': m.id, 'aria-labelledby': headId });
    const toggle = () => {
      const collapsed = article.classList.toggle('collapsed');
      headEl.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      if (!collapsed && !article.dataset.loaded) loadBody();
    };
    const headEl = h(
      'div',
      {
        class: 'ib-msg-head',
        id: headId,
        role: 'button',
        tabindex: '0',
        'aria-expanded': expanded ? 'true' : 'false',
        onclick: (e) => {
          if (e.target.closest('a,button')) return;
          toggle();
        },
        onkeydown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggle();
          }
        },
      },
      h('span', { class: 'from' }, personName(from) || '(no sender)', from && from.name ? h('span', { class: 'addr', text: ` <${from.email}>` }) : null),
      h('span', { class: 'date' }, m.receivedAt ? h('time', { datetime: m.receivedAt, text: fullDate(m.receivedAt) }) : null),
      h('span', { class: 'rcpt', text: `To ${addrList(m.to) || '(nobody)'}${m.cc.length ? `, Cc ${addrList(m.cc)}` : ''}${m.bcc.length ? `, Bcc ${addrList(m.bcc)}` : ''}` }),
      expanded ? null : h('span', { class: 'rcpt muted', text: m.preview }),
    );
    const body = h('div', { class: 'ib-msg-body' });
    const atts = m.attachments.length
      ? h(
          'div',
          { class: 'ib-atts', 'aria-label': 'Attachments' },
          m.attachments.map((a) => {
            const base = `/api/mail/blob/${encodeURIComponent(m.id)}/${encodeURIComponent(a.blobId)}`;
            const isImg = /^image\/(png|jpeg|gif|webp|bmp)$/.test(a.type);
            const previewable = isImg || a.type === 'text/plain';
            return h(
              'span',
              { class: 'row' },
              h('a', { class: 'ib-att', href: base, download: a.name, title: `Download ${a.name}` }, isImg ? h('img', { src: `${base}?inline=1`, alt: '', loading: 'lazy', width: 40, height: 40 }) : null, h('span', { class: 'n', text: a.name }), h('span', { class: 's', text: fmtSize(a.size) })),
              previewable ? h('a', { class: 'btn ghost small', href: `${base}?inline=1`, target: '_blank', rel: 'noopener noreferrer', text: 'Preview', 'aria-label': `Preview ${a.name}` }) : null,
            );
          }),
        )
      : null;
    const foot = h(
      'div',
      { class: 'ib-msg-foot' },
      h('button', { type: 'button', class: 'btn small', text: 'Reply', onclick: () => compose({ mode: 'reply', emailId: m.id }) }),
      h('button', { type: 'button', class: 'btn small', text: 'Reply all', onclick: () => compose({ mode: 'replyAll', emailId: m.id }) }),
      h('button', { type: 'button', class: 'btn small', text: 'Forward', onclick: () => compose({ mode: 'forward', emailId: m.id }) }),
      m.canUnsubscribe ? h('button', { type: 'button', class: 'btn small ghost', text: 'Unsubscribe…', onclick: () => doUnsubscribe(m) }) : null,
      m.receiptRequested && !m.fromMe ? h('span', { class: 'muted small', text: 'The sender asked for a read receipt. None is sent.' }) : null,
    );
    const invite = state.online && m.attachments.some(isCalendarAttachment) ? inviteCard(calCtx, m) : null;
    article.append(...nodes(headEl, invite, body, atts, foot));
    function loadBody(images) {
      article.dataset.loaded = '1';
      if (!m.hasHtml) {
        body.replaceChildren(
          ...nodes(
            h('div', { class: 'ib-text' }, linkify(m.text || '', h)),
            m.quoted ? h('details', { class: 'ib-quote' }, h('summary', { text: 'Show quoted text' }), h('div', { class: 'ib-text' }, linkify(m.quoted, h))) : null,
          ),
        );
        return;
      }
      const frame = h('iframe', {
        class: 'ib-frame',
        title: `Message from ${personName(from) || 'unknown sender'}`,
        sandbox: 'allow-same-origin allow-popups allow-popups-to-escape-sandbox',
        referrerpolicy: 'no-referrer',
        loading: 'lazy',
        src: `/api/mail/body/${encodeURIComponent(m.id)}${images ? '?images=1' : ''}`,
      });
      const bar = h('div', { class: 'ib-images', hidden: true });
      frame.addEventListener('load', () => {
        let doc;
        try {
          doc = frame.contentDocument;
        } catch {
          doc = null;
        }
        if (!doc) return;
        const fit = () => {
          frame.style.height = `${Math.min(20000, doc.documentElement.scrollHeight + 2)}px`;
        };
        fit();
        try {
          new ResizeObserver(fit).observe(doc.documentElement);
        } catch {
          /* old browsers: one fit is enough */
        }
        // Collapsed quotes inside the frame change its height; refit when they open.
        doc.addEventListener('toggle', fit, true);
        const blocked = Number(doc.body && doc.body.getAttribute('data-blocked-images')) || 0;
        if (blocked > 0 && !images) {
          const sender = from ? from.email : '';
          bar.replaceChildren(
            ...nodes(
            h('span', { text: `${blocked} remote image${blocked === 1 ? ' is' : 's are'} hidden. Loading them tells the sender you opened this.` }),
            h('button', { type: 'button', class: 'btn small', text: 'Show images', onclick: () => loadBody(true) }),
            sender
              ? h('button', {
                  type: 'button',
                  class: 'btn small ghost',
                  text: `Always show from ${sender}`,
                  onclick: async () => {
                    try {
                      await api('POST', '/api/mail/images', { sender, allow: true });
                      loadBody(true);
                    } catch (err) {
                      notify(err.message, { kind: 'bad' });
                    }
                  },
                })
              : null,
            ),
          );
          bar.hidden = false;
        } else bar.hidden = true;
      });
      body.replaceChildren(bar, frame);
    }
    if (expanded) loadBody(m.imagesAllowed);
    return article;
  }

  async function renderContact(el, who) {
    el.replaceChildren(h('h2', { text: who.name || who.email }), h('p', { class: 'muted small', text: who.email }));
    if (!state.online) return;
    try {
      const p = await api('GET', `/api/mail/person?email=${encodeURIComponent(who.email)}`);
      if (!el.isConnected) return;
      el.replaceChildren(
        ...nodes(
        h('h2', { text: p.name || who.name || p.email }),
        h('p', { class: 'muted small' }, h('a', { href: `mailto:${p.email}`, text: p.email })),
        h('p', { class: 'kv' }, h('strong', { text: 'Conversations: ' }), p.threads === null ? 'unknown' : String(p.threads)),
        p.lastContact ? h('p', { class: 'kv' }, h('strong', { text: 'Last contact: ' }), h('time', { datetime: p.lastContact, text: fullDate(p.lastContact) })) : null,
        p.recent.length
          ? h('div', null, h('h3', { class: 'small muted', text: 'Recent' }), h('ul', null, p.recent.map((r) => h('li', null, h('a', { href: hrefFor({ ...state.view, thread: r.threadId }), text: r.subject || '(no subject)', title: r.subject })))))
          : null,
        p.card ? h('div', null, h('h3', { class: 'small muted', text: 'Contact card' }), h('ul', null, h('li', { text: p.card.name || '(no name)' }), p.card.emails.map((e) => h('li', { class: 'muted', text: e })))) : null,
        h('p', { class: 'hint', text: 'From your own mail and contacts only. Nothing is looked up elsewhere.' }),
        ),
      );
    } catch {
      /* the sidebar is optional */
    }
  }

  // ---------- actions ----------
  /** The threads an action applies to: the checked ones, else the open one, else the cursor row. */
  function targets() {
    if (state.checked.size) return [...state.checked];
    if (state.thread) return [state.thread.threadId];
    const t = state.items[state.cursor];
    return t ? [t.threadId] : [];
  }

  function doAction(action, extra = {}) {
    const ids = targets();
    if (ids.length === 0) return notify('Nothing selected.');
    const items = ids.map((id) => state.items.find((t) => t.threadId === id)).filter(Boolean);
    if (action === 'star') action = items.length && items.every((t) => t.flagged) ? 'unstar' : 'star';
    if (action === 'unread') action = items.length && items.every((t) => t.unread) ? 'read' : 'unread';
    if (action === 'spam') {
      const junk = roleBox('junk');
      if (junk && state.view.mailbox === junk.id) action = 'not_spam';
    }
    if (action === 'archive') {
      const arch = roleBox('archive');
      if (arch && state.view.mailbox === arch.id) action = 'inbox';
    }
    runAction(action, { threadIds: ids, ...extra });
  }

  /** Apply an action at once on screen, send it, roll back if it fails, offer Undo. */
  async function runAction(action, opts) {
    const ids = opts.threadIds;
    const snapshot = state.items.map((t) => ({ ...t, labels: [...t.labels] }));
    const cursorBefore = state.cursor;
    const wasOpen = state.thread ? state.thread.threadId : null;
    applyLocal(action, ids, opts);
    const body = { action, threadIds: ids, ...(opts.label ? { label: opts.label } : {}), ...(opts.mailboxId ? { mailboxId: opts.mailboxId } : {}) };
    if (!state.online) {
      const r = enqueue(state.queue, { kind: 'action', action, threadIds: ids, ...(opts.label ? { label: opts.label } : {}) });
      if (r.queued) {
        state.queue = r.queue;
        saveQueue(state.queue);
        showQueueStatus();
        if (!opts.quiet) notify(`${ACTION_WORDS[action][0]} (offline: it will be made when you are back online).`);
      } else {
        restore(snapshot, cursorBefore, wasOpen);
        notify(r.reason, { kind: 'bad' });
      }
      return;
    }
    try {
      const res = await api('POST', '/api/mail/action', body);
      if (opts.quiet) return;
      const n = ids.length;
      const words = `${ACTION_WORDS[action][0]}${n > 1 ? ` (${n} conversations)` : ''}.`;
      if (res.auditId) {
        const entry = { label: words, run: () => undoAudit(res.auditId, words) };
        state.undo.push(entry);
        if (state.undo.length > 30) state.undo.shift();
        notify(words, { actions: [{ label: 'Undo', run: () => popUndo(entry) }] });
      } else if (res.failed && res.failed.length) notify(`${words} Some could not be changed.`, { kind: 'bad' });
      else notify(words);
    } catch (err) {
      restore(snapshot, cursorBefore, wasOpen);
      notify(`${ACTION_WORDS[action][1]} failed: ${err.message}`, { kind: 'bad' });
    }
  }

  function applyLocal(action, ids, opts) {
    const set = new Set(ids);
    const removing = REMOVING.has(action) && !(action === 'inbox' && isInboxView());
    if (removing) {
      const openGone = state.thread && set.has(state.thread.threadId);
      state.items = state.items.filter((t) => !set.has(t.threadId));
      for (const id of ids) state.checked.delete(id);
      if (state.total !== null) state.total = Math.max(0, state.total - ids.length);
      state.cursor = Math.min(state.cursor, Math.max(0, state.items.length - 1));
      if (openGone) {
        // Like other fast mail apps: go straight to the next conversation.
        const next = state.items[state.cursor];
        if (next && !window.matchMedia('(max-width: 860px)').matches) openItem(next, { replace: true });
        else go({ thread: null });
      }
    } else {
      for (const t of state.items) {
        if (!set.has(t.threadId)) continue;
        if (action === 'read') t.unread = false;
        if (action === 'unread') t.unread = true;
        if (action === 'star') t.flagged = true;
        if (action === 'unstar') t.flagged = false;
        if (action === 'label_add' && opts.keyword && !t.labels.includes(opts.keyword)) t.labels.push(opts.keyword);
        if (action === 'label_remove' && opts.keyword) t.labels = t.labels.filter((k) => k !== opts.keyword);
      }
      if (state.thread && set.has(state.thread.threadId) && action !== 'read') renderThread(state.thread);
    }
    for (const id of ids) state.threadCache.delete(id);
    renderList();
  }
  function restore(snapshot, cursor, openId) {
    state.items = snapshot;
    state.cursor = cursor;
    renderList();
    if (openId && (!state.thread || state.thread.threadId !== openId)) go({ thread: openId });
  }

  async function undoAudit(auditId, words) {
    try {
      await api('POST', '/api/mail/undo', { auditId });
      notify(`Undone: ${words}`);
      await refreshList();
    } catch (err) {
      notify(`Undo failed: ${err.message}`, { kind: 'bad' });
    }
  }
  function popUndo(entry) {
    const i = entry ? state.undo.indexOf(entry) : state.undo.length - 1;
    if (i < 0) return entry && entry.run();
    const [e] = state.undo.splice(i, 1);
    if (e) e.run();
    else notify('Nothing to undo.');
  }

  async function doMute() {
    const ids = targets();
    if (ids.length === 0) return;
    const muted = state.thread && ids.length === 1 && state.thread.threadId === ids[0] && state.thread.muted;
    if (muted) {
      try {
        await api('POST', '/api/mail/unmute', { threadId: ids[0] });
        state.thread.muted = false;
        renderThread(state.thread);
        notify('Unmuted. New mail in this conversation will reach your Inbox again.');
      } catch (err) {
        notify(err.message, { kind: 'bad' });
      }
      return;
    }
    if (!state.online) return notify('Muting needs a connection.', { kind: 'bad' });
    const snapshot = state.items.map((t) => ({ ...t }));
    const cursor = state.cursor;
    applyLocal('mute', ids, {});
    for (const id of ids) {
      try {
        const res = await api('POST', '/api/mail/mute', { threadId: id });
        const words = 'Muted. Future mail in this conversation skips the Inbox.';
        const entry = {
          label: words,
          run: async () => {
            await api('POST', '/api/mail/unmute', { threadId: id }).catch(() => undefined);
            if (res.auditId) await undoAudit(res.auditId, 'Mute');
            else await refreshList();
          },
        };
        state.undo.push(entry);
        notify(words, { actions: [{ label: 'Undo', run: () => popUndo(entry) }] });
      } catch (err) {
        restore(snapshot, cursor, null);
        notify(`Mute failed: ${err.message}`, { kind: 'bad' });
        return;
      }
    }
  }

  async function doUnsubscribe(m) {
    const sender = m.from[0] ? m.from[0].email : 'this sender';
    const ok = await confirmDialog(`Unsubscribe from ${sender}?`, 'Unburdened uses the mailing list’s own unsubscribe link: one-click where the list supports it, otherwise an unsubscribe email from your address. This cannot be undone from here.', 'Unsubscribe');
    if (!ok) return;
    try {
      await api('POST', '/api/mail/unsubscribe', { emailId: m.id });
      notify('Unsubscribe request sent.', { actions: [{ label: 'Archive too', run: () => doAction('archive') }] });
    } catch (err) {
      notify(`Unsubscribe failed: ${err.message}`, { kind: 'bad' });
    }
  }

  async function snoozeTo(choice) {
    const ids = targets();
    if (!ids.length) return;
    if (!state.online) return notify('Snooze needs a connection.', { kind: 'bad' });
    const snapshot = state.items.map((t) => ({ ...t }));
    const cursor = state.cursor;
    applyLocal('snooze', ids, {});
    for (const id of ids) {
      try {
        const res = await api('POST', '/api/mail/snooze', { threadId: id, ...choice });
        const at = fullDate(res.wakeAt);
        const words = `Snoozed until ${at}.`;
        const entry = { label: words, run: () => undoAudit(res.auditId, 'Snooze') };
        if (res.auditId) state.undo.push(entry);
        notify(res.workerRunning ? words : `${words} The worker is not running, so it will come back only once the worker runs.`, { actions: res.auditId ? [{ label: 'Undo', run: () => popUndo(entry) }] : [] });
      } catch (err) {
        restore(snapshot, cursor, null);
        notify(`Snooze failed: ${err.message}`, { kind: 'bad' });
        return;
      }
    }
  }

  // ---------- pickers, palette, help ----------
  let openDialog = null;
  /**
   * A searchable list in a modal dialog. items: [{ id, title, hint, keys, run }].
   * opts.extra: a node added below the list (e.g. a custom time); opts.create(query): item for new.
   */
  function picker(title, items, opts = {}) {
    if (openDialog) openDialog.close();
    const listId = `pal-list-${Date.now()}`;
    const input = h('input', { type: 'text', 'aria-label': title, placeholder: opts.placeholder || `${title}…`, autocomplete: 'off', spellcheck: 'false', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': listId, 'aria-autocomplete': 'list' });
    const ul = h('ul', { id: listId, role: 'listbox', 'aria-label': title });
    const dlg = h('dialog', { class: 'ib-pal', 'aria-label': title }, input, ul, opts.extra || null);
    let shown = [];
    let active = 0;
    const draw = () => {
      const q = input.value;
      shown = items
        .map((it) => ({ it, s: fuzzyScore(`${it.title} ${it.hint || ''}`, q) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .slice(0, 60)
        .map((x) => x.it);
      if (opts.create && q.trim() && !items.some((it) => it.title.toLowerCase() === q.trim().toLowerCase())) shown.push(opts.create(q.trim()));
      active = Math.min(active, Math.max(0, shown.length - 1));
      ul.replaceChildren(
        ...shown.map((it, i) =>
          h(
            'li',
            { role: 'option', id: `${listId}-${i}`, 'aria-selected': i === active ? 'true' : 'false', onclick: () => choose(i), onmousemove: () => { if (active !== i) { active = i; draw(); } } },
            it.dot ? it.dot : null,
            h('span', { class: 't', text: it.title }),
            it.hint ? h('span', { class: 'k', text: it.hint }) : null,
            it.keys ? h('kbd', { text: displayKeys(it.keys, isMac) }) : null,
          ),
        ),
      );
      if (!shown.length) ul.append(h('li', { class: 'empty', role: 'presentation', text: 'No matches.' }));
      if (shown.length) input.setAttribute('aria-activedescendant', `${listId}-${active}`);
      else input.removeAttribute('aria-activedescendant');
      const el = ul.children[active];
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    };
    const opener = document.activeElement;
    const close = () => {
      if (dlg.open) dlg.close();
      dlg.remove();
      if (openDialog && openDialog.dlg === dlg) openDialog = null;
      if (opener && opener.isConnected && opener.focus) opener.focus({ preventScroll: true });
    };
    const choose = (i) => {
      const it = shown[i];
      if (!it) return;
      close();
      it.run();
    };
    input.addEventListener('input', () => {
      active = 0;
      draw();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey)) {
        e.preventDefault();
        active = (active + 1) % Math.max(1, shown.length);
        draw();
      } else if (e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey)) {
        e.preventDefault();
        active = (active - 1 + shown.length) % Math.max(1, shown.length);
        draw();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        choose(active);
      }
    });
    dlg.addEventListener('close', () => {
      dlg.remove();
      if (openDialog && openDialog.dlg === dlg) openDialog = null;
    });
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) close();
    });
    document.body.append(dlg);
    dlg.showModal();
    draw();
    input.focus();
    openDialog = { dlg, close };
    return { close };
  }

  function pickLabel() {
    const ids = targets();
    if (!ids.length) return notify('Nothing selected.');
    const items = ids.map((id) => state.items.find((t) => t.threadId === id)).filter(Boolean);
    const has = (kw) => items.length > 0 && items.every((t) => t.labels.includes(kw));
    const dotFor = (l) => {
      const d = h('span', { class: 'dot', 'aria-hidden': 'true' });
      if (l.color) d.style.background = l.color;
      return d;
    };
    picker(
      'Label',
      (state.boot.labels || []).map((l) => ({
        title: l.name,
        hint: has(l.keyword) ? 'Remove' : 'Add',
        dot: dotFor(l),
        run: () => runAction(has(l.keyword) ? 'label_remove' : 'label_add', { threadIds: ids, label: l.keyword, keyword: l.keyword }),
      })),
      {
        placeholder: 'Label… (type a new name to create one)',
        create: (name) => ({
          title: `Create label “${name}”`,
          hint: 'New',
          run: async () => {
            await runAction('label_add', { threadIds: ids, label: name });
            await refreshList();
          },
        }),
      },
    );
  }
  function pickMove() {
    if (!targets().length) return notify('Nothing selected.');
    picker(
      'Move to folder',
      (state.boot.mailboxes || []).filter((m) => m.role !== 'drafts' && m.role !== 'sent').map((m) => ({
        title: m.path,
        hint: m.role === 'trash' ? 'Trash' : m.role === 'junk' ? 'Spam' : '',
        run: () => {
          if (m.role === 'trash') return doAction('trash');
          if (m.role === 'archive') return doAction('archive');
          if (m.role === 'junk') return doAction('spam');
          if (m.role === 'inbox') return runAction('inbox', { threadIds: targets() });
          return runAction('move', { threadIds: targets(), mailboxId: m.id });
        },
      })),
    );
  }
  function pickSnooze() {
    if (!targets().length) return notify('Nothing selected.');
    const sz = state.boot.snooze || { enabled: false, options: [] };
    if (!sz.enabled || !sz.options.length) {
      notify('Snooze is switched off. Turn it on in Inbox settings.', { actions: [{ label: 'Open settings', run: () => (window.location.hash = '#/mail-settings') }] });
      return;
    }
    const customInput = h('input', { type: 'datetime-local', 'aria-label': 'Snooze until (pick a date and time)' });
    let p = null;
    const extra = h(
      'form',
      {
        class: 'custom',
        onsubmit: (e) => {
          e.preventDefault();
          if (!customInput.value) return customInput.focus();
          p.close();
          void snoozeTo({ until: new Date(customInput.value).toISOString() });
        },
      },
      h('label', { class: 'small muted', text: 'Or pick a time:' }),
      customInput,
      h('button', { type: 'submit', class: 'btn small', text: 'Snooze' }),
    );
    p = picker(
      'Snooze until',
      sz.options.map((o) => ({ title: o.name, hint: o.time ? `${o.kind} ${o.time}` : o.kind, run: () => void snoozeTo({ optionId: o.id }) })),
      { extra },
    );
  }

  function snippetPicker(onPick) {
    const list = state.boot.snippets || [];
    if (!list.length) {
      notify('No snippets yet. Add some in Inbox settings.', { actions: [{ label: 'Open settings', run: () => (window.location.hash = '#/mail-settings') }] });
      return;
    }
    picker(
      'Insert snippet',
      list.map((s) => ({ title: s.name, hint: s.shortcut ? `;${s.shortcut}` : '', run: () => onPick(s) })),
    );
  }
  function insertSnippetAnywhere() {
    if (state.compose && state.compose.isConnected) {
      snippetPicker((s) => state.compose.insertSnippet(s));
      return;
    }
    snippetPicker(async (s) => {
      const c = await compose({ mode: 'new' });
      if (c) c.insertSnippet(s);
    });
  }

  function palette() {
    const items = [];
    const runFor = (action) => () => perform(action);
    const seen = new Set();
    for (const b of BINDINGS) {
      if (seen.has(b.action) || b.action === 'palette' || b.action === 'send' || b.action === 'close-compose') continue;
      seen.add(b.action);
      items.push({ title: b.label, hint: b.group, keys: b.keys, run: runFor(b.action) });
    }
    for (const t of state.boot.tabs || []) items.push({ title: `Go to ${t.name}`, hint: 'Tab', run: () => go({ tab: t.id }) });
    for (const m of state.boot.mailboxes || []) items.push({ title: `Go to ${m.path}`, hint: 'Folder', run: () => go(m.role === 'inbox' ? { tab: defaultTab() } : { mailbox: m.id }) });
    for (const l of state.boot.labels || []) items.push({ title: `Show label ${l.name}`, hint: 'Label', run: () => go({ q: `label:"${l.name}"` }) });
    for (const s of state.boot.snippets || []) items.push({ title: `Insert snippet: ${s.name}`, hint: 'Snippet', run: () => (state.compose && state.compose.isConnected ? state.compose.insertSnippet(s) : compose({ mode: 'new' }).then((c) => c && c.insertSnippet(s))) });
    items.push({ title: 'Show unread only', hint: 'Search', run: () => go({ q: 'is:unread' }) });
    items.push({ title: 'Show starred', hint: 'Search', run: () => go({ q: 'is:starred' }) });
    items.push({ title: 'Show mail with attachments', hint: 'Search', run: () => go({ q: 'has:attachment' }) });
    if (state.thread && state.threadAi) items.push({ title: 'Summarize this conversation', hint: 'AI', run: () => state.threadAi && state.threadAi.summarize() });
    items.push({ title: 'Open Calendar', hint: 'Calendar', run: () => (window.location.hash = '#/calendar') });
    items.push({ title: 'Inbox settings', hint: 'Settings', run: () => (window.location.hash = '#/mail-settings') });
    items.push({ title: 'Scheduled sends', hint: 'Settings', run: () => (window.location.hash = '#/mail-settings?section=scheduled') });
    items.push({ title: 'Read status and recent opens', hint: 'Settings', run: () => (window.location.hash = '#/mail-settings?section=read-status') });
    items.push({ title: 'Snippets', hint: 'Settings', run: () => (window.location.hash = '#/mail-settings?section=snippets') });
    for (const [hash, title] of [['status', 'Status'], ['connections', 'Connections'], ['sorting', 'Sorting'], ['features', 'AI features'], ['activity', 'Activity']]) items.push({ title: `Open ${title}`, hint: 'Dashboard', run: () => (window.location.hash = `#/${hash}`) });
    picker('Command', items, { placeholder: 'Type a command, folder, label or snippet…' });
  }

  function help() {
    if (openDialog) openDialog.close();
    const groups = new Map();
    for (const b of BINDINGS) {
      if (!groups.has(b.group)) groups.set(b.group, []);
      groups.get(b.group).push(b);
    }
    const close = h('button', { type: 'button', class: 'btn', text: 'Close' });
    const dlg = h(
      'dialog',
      { class: 'ib-help', 'aria-labelledby': 'ib-help-title' },
      h('h2', { id: 'ib-help-title', text: 'Keyboard shortcuts' }),
      h('p', { class: 'muted small', text: 'Shortcuts work when you are not typing in a field. G then I means press G, then I.' }),
      h(
        'div',
        { class: 'cols' },
        [...groups].map(([group, list]) =>
          h('section', null, h('h3', { class: 'small muted', text: group }), h('table', null, h('tbody', null, list.map((b) => h('tr', null, h('td', { text: b.label }), h('td', null, h('kbd', { text: displayKeys(b.keys, isMac) }))))))),
        ),
      ),
      h('div', { class: 'row' }, close),
    );
    const opener = document.activeElement;
    const done = () => {
      if (dlg.open) dlg.close();
      dlg.remove();
      openDialog = null;
      if (opener && opener.isConnected && opener.focus) opener.focus({ preventScroll: true });
    };
    close.addEventListener('click', done);
    dlg.addEventListener('close', () => {
      dlg.remove();
      openDialog = null;
    });
    document.body.append(dlg);
    dlg.showModal();
    close.focus();
    openDialog = { dlg, close: done };
  }

  // ---------- compose ----------
  async function compose(opts) {
    if (state.compose && state.compose.isConnected) {
      if (!opts.mode || opts.mode === 'new') {
        if (!opts.draftId && !opts.restore) {
          const ed = state.compose.querySelector('.ib-editor, input');
          if (ed) ed.focus();
          return state.compose;
        }
      }
      await state.compose.close(true);
    }
    if (!state.online && opts.mode && opts.mode !== 'new' && !opts.restore) {
      notify('Replying needs a connection to load the message. You can still write a new message.', { kind: 'bad' });
      return null;
    }
    // Replies and forwards from an open thread give Write with AI the conversation.
    if (!opts.threadId && state.thread && opts.mode && opts.mode !== 'new') opts = { ...opts, threadId: state.thread.threadId };
    try {
      state.compose = await openCompose(opts, {
        ui,
        boot: state.boot,
        isMac,
        online: () => state.online,
        notify: (t) => notify(t),
        snippetsPicker: snippetPicker,
        onClosed: () => {
          state.compose = null;
          if (listEl.isConnected && !state.thread) listEl.focus({ preventScroll: true });
        },
        onSent: (res, snap) => afterSend(res, snap),
      });
      return state.compose;
    } catch (err) {
      notify(`Could not open the message: ${err.message}`, { kind: 'bad' });
      return null;
    }
  }

  function afterSend(res, snap) {
    state.compose = null;
    const cancel = async (toastRef) => {
      try {
        await api('POST', `/api/mail/sends/${encodeURIComponent(res.sendId)}/cancel`, {});
        if (toastRef) toastRef.close();
        notify(res.sendAt ? 'Scheduled send cancelled. The message is open again.' : 'Sending undone. The message is open again.');
        await compose({ restore: snap });
      } catch (err) {
        notify(`Too late to undo: ${err.message}`, { kind: 'bad' });
      }
    };
    const entry = { label: 'Send', run: () => cancel(null) };
    if (res.sendAt) {
      state.undo.push(entry);
      notify(`Scheduled for ${fullDate(res.sendAt)}.`, { actions: [{ label: 'Cancel send', run: () => popUndo(entry) }], ms: 10000 });
      return;
    }
    if (res.status !== 'held') {
      notify(res.status === 'failed' ? `Sending failed: ${res.error || 'unknown error'}` : 'Sent.', { kind: res.status === 'failed' ? 'bad' : undefined });
      scheduleRefresh();
      return;
    }
    state.undo.push(entry);
    const release = Date.parse(res.releaseAt);
    const left = () => Math.max(0, Math.ceil((release - Date.now()) / 1000));
    let t = null;
    t = notify(`Sending in ${left()}s…`, { sticky: true, actions: [{ label: 'Undo', run: () => { clearInterval(timer); popUndo(entry); } }] });
    const timer = setInterval(() => {
      const s = left();
      if (s > 0) t.set(`Sending in ${s}s…`);
      else {
        clearInterval(timer);
        t.close();
        const i = state.undo.indexOf(entry);
        if (i >= 0) state.undo.splice(i, 1);
        notify('Sent.');
        scheduleRefresh();
      }
    }, 500);
  }

  // ---------- keyboard ----------
  function perform(action) {
    const cur = state.thread ? state.thread.messages[state.thread.messages.length - 1] : null;
    const rowEmail = () => (cur ? cur.id : state.items[state.cursor] ? state.items[state.cursor].emailId : null);
    switch (action) {
      case 'next':
        return moveCursor(1);
      case 'prev':
        return moveCursor(-1);
      case 'open':
        return openItem(state.items[state.cursor]);
      case 'back':
        if (state.checked.size) {
          state.checked.clear();
          setStatus('');
          return renderList();
        }
        if (state.view.thread) {
          go({ thread: null });
          return listEl.focus({ preventScroll: true });
        }
        if (state.view.q) return go({ tab: defaultTab() });
        return undefined;
      case 'go-inbox':
        return go({ tab: defaultTab() });
      case 'go-sent': {
        const m = roleBox('sent');
        return m ? go({ mailbox: m.id }) : notify('There is no Sent folder.');
      }
      case 'go-calendar':
        window.location.hash = '#/calendar';
        return undefined;
      case 'instant-event':
        if (!state.thread) return notify('Open a conversation first.');
        if (state.thread.offline) return notify('Instant Event needs a connection.');
        return instantEvent(calCtx, state.thread.threadId);
      case 'go-drafts': {
        const m = roleBox('drafts');
        return m ? go({ mailbox: m.id }) : notify('There is no Drafts folder.');
      }
      case 'search':
        searchInput.focus();
        return searchInput.select();
      case 'palette':
        return palette();
      case 'ask-ai':
        return ask.toggle();
      case 'help':
        return help();
      case 'select': {
        const t = state.items[state.cursor];
        return t ? toggleCheck(t.threadId) : undefined;
      }
      case 'archive':
      case 'trash':
      case 'star':
      case 'unread':
      case 'read':
      case 'spam':
        return doAction(action);
      case 'label':
        return pickLabel();
      case 'move':
        return pickMove();
      case 'snooze':
        return pickSnooze();
      case 'mute':
        return doMute();
      case 'undo':
        return popUndo();
      case 'compose':
        return compose({ mode: 'new' });
      case 'reply':
      case 'reply-all':
      case 'forward': {
        const id = rowEmail();
        if (!id) return notify('Open a conversation first.');
        return compose({ mode: action === 'reply' ? 'reply' : action === 'reply-all' ? 'replyAll' : 'forward', emailId: id });
      }
      case 'intro': {
        if (!cur) return notify('Open the introduction email first.');
        return compose({ mode: 'intro', emailId: cur.id });
      }
      case 'quick-quote':
        return quickQuote();
      case 'snippets':
        return insertSnippetAnywhere();
      default:
        return undefined;
    }
  }

  /** Reply quoting only the text selected in the open conversation. */
  function quickQuote() {
    if (!state.thread) return notify('Open a conversation and select some text first.');
    let text = '';
    let emailId = null;
    const sel = window.getSelection();
    if (sel && sel.toString().trim() && reader.contains(sel.anchorNode)) {
      text = sel.toString();
      const msg = sel.anchorNode.parentElement && sel.anchorNode.parentElement.closest('.ib-msg');
      emailId = msg ? msg.dataset.id : null;
    } else {
      for (const frame of reader.querySelectorAll('iframe.ib-frame')) {
        try {
          const s = frame.contentWindow.getSelection();
          if (s && s.toString().trim()) {
            text = s.toString();
            emailId = frame.closest('.ib-msg').dataset.id;
            break;
          }
        } catch {
          /* not readable */
        }
      }
    }
    if (!text.trim()) return notify('Select some text in the message first, then press Q.');
    const last = state.thread.messages[state.thread.messages.length - 1];
    return compose({ mode: 'reply', emailId: emailId || last.id, quote: text.slice(0, 20000) });
  }

  function onKeyDown(e) {
    if (state.destroyed || e.defaultPrevented || e.isComposing) return;
    if (openDialog || document.querySelector('dialog[open]')) return;
    const target = e.target;
    const inCompose = target && target.closest && target.closest('.ib-compose');
    const typing = isTyping(target);
    const step = eventStep(e, isMac);
    if (!step || ['shift', 'control', 'meta', 'alt'].includes(step.split('+').pop())) return;
    // While typing, only the palette shortcut works (and Escape leaves the search box).
    if (typing || inCompose) {
      if (step === 'mod+k') {
        e.preventDefault();
        palette();
      } else if (step === 'mod+j') {
        e.preventDefault();
        ask.toggle();
      } else if (target === searchInput && step === 'escape') {
        e.preventDefault();
        if (searchInput.value) searchInput.value = '';
        listEl.focus();
      } else if (target === searchInput && step === 'arrowdown') {
        e.preventDefault();
        listEl.focus();
      }
      return;
    }
    const scope = state.view.thread ? 'thread' : 'list';
    const seq = state.keySeq ? `${state.keySeq} ${step}` : step;
    let res = lookup(seq, scope);
    if (!res.binding && !res.pending && state.keySeq) {
      state.keySeq = '';
      res = lookup(step, scope);
    }
    clearTimeout(state.keyTimer);
    if (res.pending) {
      e.preventDefault();
      state.keySeq = seq;
      state.keyTimer = setTimeout(() => (state.keySeq = ''), 1200);
      return;
    }
    state.keySeq = '';
    if (step === 'arrowdown' || step === 'arrowup') {
      if (target === listEl) {
        e.preventDefault();
        moveCursor(step === 'arrowdown' ? 1 : -1);
      }
      return;
    }
    if (!res.binding) return;
    // Keep native behaviour for Enter/Escape on buttons and links.
    if ((step === 'enter' || step === 'escape') && target && target.closest && target.closest('button, a, summary, [role="button"]') && target !== listEl) {
      if (step === 'enter') return;
    }
    e.preventDefault();
    perform(res.binding.action);
  }
  document.addEventListener('keydown', onKeyDown);

  // ---------- Ask AI ----------
  const ask = askPanel({ h, api, isMac, openThread: (threadId) => go({ thread: threadId }) });
  document.body.append(ask.el);

  // ---------- live updates + offline ----------
  function startLive() {
    stopLive();
    if (!state.online || !('EventSource' in window)) return;
    const es = new EventSource('/api/mail/events');
    es.addEventListener('changed', () => scheduleRefresh());
    es.addEventListener('calendar', () => agenda.refresh());
    es.addEventListener('send', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.status === 'failed') notify(`A message could not be sent: ${d.error || 'unknown error'}`, { kind: 'bad' });
      } catch {
        /* ignore */
      }
    });
    state.live = es;
    // Polling fallback: if the event stream is not connected, look for changes now and then.
    const every = Math.max(5, (state.boot.settings && state.boot.settings.pollSeconds) || 60) * 1000;
    state.pollTimer = setInterval(() => {
      if (document.hidden || !state.online) return;
      if (!state.live || state.live.readyState !== 1) void refreshList();
    }, every);
  }
  function stopLive() {
    if (state.live) state.live.close();
    state.live = null;
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  async function replayQueue() {
    const plan = replayPlan(state.queue);
    if (!plan.length) {
      state.queue = [];
      saveQueue([]);
      return;
    }
    showQueueStatus();
    let done = 0;
    for (const item of plan) {
      const r = requestFor(item);
      try {
        await api(r.method, r.path, r.body);
        done++;
      } catch (err) {
        if (err.status === 0) break; // offline again: keep the rest
        done++;
        notify(`An offline change could not be made: ${err.message}`, { kind: 'bad' });
      }
      state.queue = state.queue.slice(1);
      saveQueue(state.queue);
    }
    showQueueStatus();
    if (done) {
      notify(`${done} offline change${done === 1 ? '' : 's'} made.`);
      await refreshList();
    }
  }
  const onOnline = () => {
    state.online = true;
    showQueueStatus();
    startLive();
    void replayQueue().then(() => refreshList());
  };
  const onOffline = () => {
    state.online = false;
    stopLive();
    showQueueStatus();
  };
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);

  // ---------- start ----------
  try {
    await loadBoot();
  } catch (err) {
    clearInterval(agendaTimer);
    document.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
    resizeObs.disconnect();
    if (err.status === 503) {
      root.replaceChildren(
        h('div', { class: 'page' }, ui.pageHead('Inbox'), ui.banner('warn', 'The inbox is not available yet.', err.message), h('div', { class: 'row' }, h('a', { class: 'btn', href: '#/connections', text: 'Open Connections' }), h('a', { class: 'btn ghost', href: '#/status', text: 'Status' }))),
      );
      root.classList.remove('inbox-page');
      return { cleanup() {} };
    }
    throw err;
  }
  closeThread();
  await update(params);
  showQueueStatus();
  startLive();
  if (state.online && state.queue.length) void replayQueue();
  if (!state.view.thread) requestAnimationFrame(() => listEl.focus({ preventScroll: true }));

  return {
    update,
    /** Called by the router when leaving the inbox. */
    cleanup() {
      state.destroyed = true;
      clearInterval(agendaTimer);
      stopLive();
      clearTimeout(state.refreshTimer);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      resizeObs.disconnect();
      ask.close();
      ask.el.remove();
      if (openDialog) openDialog.close();
      if (state.compose && state.compose.isConnected) void state.compose.close(true);
    },
    isDirty: () => Boolean(state.compose && state.compose.isConnected && state.compose.isDirty()),
  };
}
