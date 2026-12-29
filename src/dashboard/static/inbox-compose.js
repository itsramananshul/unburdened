// The inbox compose window: new message, reply, reply all, forward, Instant Intro.
// Recipients with autocomplete, simple rich text (bold, italic, link, lists) or plain text,
// attachments, signature, autosaved drafts, snippets (";" trigger), send later, remind me if no
// reply, read status options, and undo send. Nothing is ever sent while offline: the message
// stays here, marked as not sent.

import { customVariables, fillSnippet, matchSnippets } from './inbox-snippets.js';
import { composeAi } from './inbox-ai.js';
import { shareAvailability } from './calendar-ui.js';
import { openPicker } from './picker.js';

const EMAIL_RE = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[^\s@<>(),;:"[\]]+$/;
const AUTOSAVE_MS = 4000;

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Plain text (with "> " quotes) to the editor's simple HTML. */
export function textToEditorHtml(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let quote = [];
  const flush = () => {
    if (quote.length) out.push(`<blockquote>${quote.map((l) => escapeHtml(l) || '<br>').join('<br>')}</blockquote>`);
    quote = [];
  };
  for (const l of lines) {
    if (/^>/.test(l)) {
      quote.push(l.replace(/^> ?/, ''));
      continue;
    }
    flush();
    out.push(`<div>${escapeHtml(l) || '<br>'}</div>`);
  }
  flush();
  return out.join('');
}

/** The editor's HTML back to plain text, quotes as "> " lines. */
export function editorToText(el) {
  const out = [];
  const walk = (node, quoteDepth, line) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        line.push(child.nodeValue.replace(/\u00a0/g, ' '));
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName.toLowerCase();
      if (tag === 'br') {
        out.push('> '.repeat(quoteDepth) + line.join(''));
        line.length = 0;
        continue;
      }
      const block = ['div', 'p', 'li', 'blockquote', 'ul', 'ol', 'h1', 'h2', 'h3', 'pre'].includes(tag);
      if (block && line.length) {
        out.push('> '.repeat(quoteDepth) + line.join(''));
        line.length = 0;
      }
      if (tag === 'li') line.push(child.parentElement && child.parentElement.tagName === 'OL' ? `${[...child.parentElement.children].indexOf(child) + 1}. ` : '- ');
      if (tag === 'a' && child.getAttribute('href') && child.textContent !== child.getAttribute('href')) {
        walk(child, quoteDepth, line);
        line.push(` <${child.getAttribute('href')}>`);
        continue;
      }
      walk(child, quoteDepth + (tag === 'blockquote' ? 1 : 0), line);
      if (block && line.length) {
        out.push('> '.repeat(quoteDepth + (tag === 'blockquote' ? 1 : 0)) + line.join(''));
        line.length = 0;
      }
    }
  };
  const line = [];
  walk(el, 0, line);
  if (line.length) out.push(line.join(''));
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

function fmtSize(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n}\u00a0B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}\u00a0KB`;
  return `${(n / 1024 / 1024).toFixed(1)}\u00a0MB`;
}

function parseAddressText(raw) {
  const t = raw.trim().replace(/[,;]+$/, '').trim();
  if (!t) return null;
  const m = /^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/.exec(t);
  if (m) return { name: m[1].trim() || null, email: m[2].trim().toLowerCase() };
  return { name: null, email: t.toLowerCase() };
}

/** Times offered by "Send later". */
function laterChoices(now = new Date()) {
  const at = (d, h) => {
    const x = new Date(d);
    x.setHours(h, 0, 0, 0);
    return x;
  };
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const monday = new Date(now);
  monday.setDate(now.getDate() + ((8 - now.getDay()) % 7 || 7));
  return [
    { id: '1h', label: 'In 1 hour', at: new Date(now.getTime() + 3600_000) },
    { id: 'tomorrow', label: 'Tomorrow morning', at: at(tomorrow, 8) },
    { id: 'monday', label: 'Monday morning', at: at(monday, 8) },
  ];
}

/**
 * Open a compose window. opts: { mode, emailId, quote, draftId, defaults, prefill, threadId }.
 * prefill: text put above the quoted message (an Instant Reply suggestion).
 * ctx: { ui, boot, isMac, notify, onSent, onClosed, online(), snippetsPicker }.
 */
export async function openCompose(opts, ctx) {
  const { ui } = ctx;
  const { h, api } = ui;
  const boot = ctx.boot;
  const settings = boot.settings;
  const sig = settings.signature ? `\n\n-- \n${settings.signature}` : '';

  let data;
  if (opts.restore) data = opts.restore;
  else if (opts.draftId) {
    const d = await api('GET', `/api/mail/draft/${encodeURIComponent(opts.draftId)}`);
    data = { mode: 'new', to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, text: d.text, attachments: d.attachments, draftId: d.draftId };
  } else if (opts.mode && opts.mode !== 'new') {
    const d = await api('POST', '/api/mail/compose', { mode: opts.mode, emailId: opts.emailId, ...(opts.quote ? { quote: opts.quote } : {}) });
    data = { ...d, replyToEmailId: d.replyToEmailId };
  } else {
    data = { mode: 'new', to: opts.to || [], cc: [], bcc: [], subject: '', text: sig, attachments: [] };
  }
  if (opts.prefill) data = { ...data, text: `${opts.prefill}${(data.text || '').startsWith('\n\n') ? '' : '\n\n'}${data.text || ''}` };

  const state = {
    mode: data.mode || 'new',
    replyToEmailId: data.replyToEmailId || null,
    draftId: data.draftId || null,
    attachments: (data.attachments || []).map((a) => ({ ...a, status: 'ready' })),
    rich: data.rich !== undefined ? data.rich : true,
    dirty: false,
    saving: false,
    saveTimer: null,
    closed: false,
    names: new Map(),
  };

  const titleId = `cmp-title-${Date.now()}`;
  const titleText = { new: 'New message', reply: 'Reply', replyAll: 'Reply all', forward: 'Forward', intro: 'Instant Intro' }[state.mode] || 'Message';
  const root = h('section', { class: 'ib-compose', role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': titleId });
  const savedEl = h('span', { class: 'saved', 'aria-live': 'polite' });
  const offlineNote = h('p', { class: 'offline-note', role: 'alert', hidden: true });
  const errorEl = h('p', { class: 'error-text', role: 'alert', hidden: true });

  // ---- recipients ----
  const fields = {};
  function recipientField(key, label, initial) {
    const list = [];
    const wrap = h('div', { class: 'chip-input' });
    const listId = `ac-${key}-${Date.now()}`;
    const input = h('input', {
      type: 'text',
      id: `cmp-${key}-${Date.now()}`,
      autocomplete: 'off',
      spellcheck: 'false',
      autocapitalize: 'off',
      inputmode: 'email',
      role: 'combobox',
      'aria-autocomplete': 'list',
      'aria-expanded': 'false',
      'aria-controls': listId,
      placeholder: key === 'to' ? 'name@example.com…' : '',
    });
    const ac = h('ul', { class: 'ac-list', id: listId, role: 'listbox', hidden: true, 'aria-label': `${label} suggestions` });
    let matches = [];
    let active = -1;
    let timer = null;
    const render = () => {
      for (const c of [...wrap.querySelectorAll('.rcpt-chip')]) c.remove();
      list.forEach((r, i) => {
        const valid = EMAIL_RE.test(r.email);
        const text = r.name ? `${r.name} <${r.email}>` : r.email;
        wrap.insertBefore(
          h(
            'span',
            { class: `rcpt-chip${valid ? '' : ' invalid'}`, title: valid ? text : `${text} is not a valid address` },
            h('span', { text: r.name || r.email }),
            h('button', {
              type: 'button',
              'aria-label': `Remove ${text}`,
              text: '×',
              onclick: () => {
                list.splice(i, 1);
                render();
                changed();
                input.focus();
              },
            }),
          ),
          input,
        );
      });
    };
    const closeAc = () => {
      ac.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      active = -1;
    };
    const showAc = () => {
      ac.replaceChildren(
        ...matches.map((m, i) =>
          h(
            'li',
            {
              id: `${listId}-${i}`,
              role: 'option',
              'aria-selected': i === active ? 'true' : 'false',
              onmousedown: (e) => {
                e.preventDefault();
                pick(i);
              },
            },
            h('span', { text: m.name || m.email }),
            m.name ? h('span', { class: 'e', text: m.email }) : null,
          ),
        ),
      );
      ac.hidden = matches.length === 0;
      input.setAttribute('aria-expanded', matches.length ? 'true' : 'false');
      if (active >= 0) input.setAttribute('aria-activedescendant', `${listId}-${active}`);
      else input.removeAttribute('aria-activedescendant');
    };
    const add = (r) => {
      if (!r) return;
      if (list.some((x) => x.email === r.email)) return;
      list.push(r);
      if (r.name) state.names.set(r.email, r.name);
      render();
      changed();
    };
    const commit = () => {
      const parts = input.value.split(/[,;\n]+/);
      for (const p of parts) add(parseAddressText(p));
      input.value = '';
      closeAc();
    };
    const pick = (i) => {
      const m = matches[i];
      if (!m) return;
      add({ name: m.name || null, email: m.email });
      input.value = '';
      closeAc();
      input.focus();
    };
    input.addEventListener('input', () => {
      if (/[,;]$/.test(input.value)) return commit();
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2 || !ctx.online()) {
        matches = [];
        return closeAc();
      }
      timer = setTimeout(async () => {
        try {
          const res = await api('GET', `/api/mail/contacts?q=${encodeURIComponent(q)}`);
          if (input.value.trim() !== q) return;
          matches = (res.matches || []).filter((m) => !list.some((x) => x.email === m.email)).slice(0, 8);
          active = matches.length ? 0 : -1;
          showAc();
        } catch {
          matches = [];
          closeAc();
        }
      }, 160);
    });
    input.addEventListener('keydown', (e) => {
      if (!ac.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        active = (active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
        showAc();
      } else if ((e.key === 'Enter' || e.key === 'Tab') && !ac.hidden && active >= 0) {
        e.preventDefault();
        pick(active);
      } else if (e.key === 'Enter' && !(e.metaKey || e.ctrlKey) && input.value.trim()) {
        e.preventDefault();
        commit();
      } else if (e.key === 'Escape' && !ac.hidden) {
        e.stopPropagation();
        closeAc();
      } else if (e.key === 'Backspace' && input.value === '' && list.length) {
        list.pop();
        render();
        changed();
      }
    });
    input.addEventListener('blur', () => setTimeout(() => {
      if (input.value.trim()) commit();
      closeAc();
    }, 120));
    input.addEventListener('paste', () => setTimeout(() => {
      if (/[,;\n]/.test(input.value)) commit();
    }, 0));
    wrap.append(input, ac);
    for (const e of initial || []) add(typeof e === 'string' ? parseAddressText(e) : e);
    state.dirty = false;
    const row = h('div', { class: 'cfield' }, h('label', { for: input.id, text: label }), wrap);
    fields[key] = { list, input, row, commit };
    return row;
  }

  const identities = boot.identities || [];
  const fromSel = identities.length > 1
    ? h('select', { id: `cmp-from-${Date.now()}`, onchange: () => changed() }, identities.map((i) => h('option', { value: i.id, text: i.name ? `${i.name} <${i.email}>` : i.email, selected: i.isDefault })))
    : null;
  const toRow = recipientField('to', 'To', data.to);
  const ccRow = recipientField('cc', 'Cc', data.cc);
  const bccRow = recipientField('bcc', 'Bcc', data.bcc);
  const showCc = (data.cc || []).length > 0 || (data.bcc || []).length > 0;
  ccRow.hidden = !showCc;
  bccRow.hidden = !showCc;
  const ccToggle = h('button', {
    type: 'button',
    class: 'btn ghost small cc-toggle',
    text: 'Cc/Bcc',
    'aria-expanded': showCc ? 'true' : 'false',
    hidden: showCc,
    onclick: (e) => {
      ccRow.hidden = false;
      bccRow.hidden = false;
      e.currentTarget.hidden = true;
      fields.cc.input.focus();
    },
  });
  toRow.append(ccToggle);
  const subject = h('input', { type: 'text', id: `cmp-subj-${Date.now()}`, value: data.subject || '', autocomplete: 'off', oninput: () => changed() });

  // ---- editor ----
  const editorId = `cmp-ed-${Date.now()}`;
  let editor;
  const makeEditor = (text) => {
    if (state.rich) {
      editor = h('div', { class: 'ib-editor', id: editorId, contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Message', spellcheck: 'true' });
      editor.innerHTML = textToEditorHtml(text);
    } else {
      editor = h('textarea', { class: 'ib-editor', id: editorId, 'aria-label': 'Message', spellcheck: 'true', rows: 12 });
      editor.value = text;
    }
    editor.addEventListener('input', onEditorInput);
    editor.addEventListener('keydown', onEditorKey);
    editor.addEventListener('paste', onPaste);
    return editor;
  };
  const bodyText = () => (state.rich ? editorToText(editor) : editor.value);
  const bodyHtml = () => (state.rich ? editor.innerHTML : null);
  function onPaste(e) {
    if (!state.rich) return;
    // Paste as plain text: pasted HTML could carry styles and remote images.
    const text = e.clipboardData && e.clipboardData.getData('text/plain');
    if (typeof text === 'string') {
      e.preventDefault();
      document.execCommand('insertText', false, text);
    }
  }
  const cmd = (name, value) => {
    if (!state.rich) return;
    editor.focus();
    document.execCommand(name, false, value);
    changed();
  };
  const tools = h(
    'div',
    { class: 'ib-editor-tools', role: 'toolbar', 'aria-label': 'Formatting', 'aria-controls': editorId },
    h('button', { type: 'button', class: 'btn ghost small', 'aria-label': 'Bold', title: 'Bold', onclick: () => cmd('bold') }, h('b', { text: 'B' })),
    h('button', { type: 'button', class: 'btn ghost small', 'aria-label': 'Italic', title: 'Italic', onclick: () => cmd('italic') }, h('i', { text: 'I' })),
    h('button', {
      type: 'button',
      class: 'btn ghost small',
      text: 'Link',
      onclick: () => {
        const url = window.prompt('Link address (https://…)', 'https://');
        if (url && /^(https?:|mailto:)/i.test(url.trim())) cmd('createLink', url.trim());
      },
    }),
    h('button', { type: 'button', class: 'btn ghost small', text: '• List', 'aria-label': 'Bulleted list', onclick: () => cmd('insertUnorderedList') }),
    h('button', { type: 'button', class: 'btn ghost small', text: '1. List', 'aria-label': 'Numbered list', onclick: () => cmd('insertOrderedList') }),
    h('button', {
      type: 'button',
      class: 'btn ghost small',
      'aria-pressed': state.rich ? 'false' : 'true',
      text: 'Plain text',
      onclick: (e) => {
        const text = bodyText();
        state.rich = !state.rich;
        e.currentTarget.setAttribute('aria-pressed', state.rich ? 'false' : 'true');
        const old = editor;
        old.replaceWith(makeEditor(text));
        for (const b of tools.querySelectorAll('button')) if (b !== e.currentTarget) b.disabled = !state.rich;
        editor.focus();
        changed();
      },
    }),
    h('div', { class: 'slot', 'data-slot': 'compose-toolbar', 'aria-label': 'More tools' }),
  );
  makeEditor(data.text || '');

  // ---- AI (Write with AI, rewrite, voice, autocomplete) ----
  const putCaretAtStart = () => {
    const sel = window.getSelection();
    const r = document.createRange();
    r.setStart(editor, 0);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  };
  const insertAtCaret = (text) => {
    editor.focus();
    if (!state.rich) {
      editor.setRangeText(text, editor.selectionStart, editor.selectionEnd, 'end');
      return;
    }
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !editor.contains(sel.anchorNode)) putCaretAtStart();
    // insertText keeps Ctrl+Z working (insertHTML would add inline styles the CSP blocks).
    document.execCommand('insertText', false, text);
  };
  /** Share availability: the owner's next free times as plain text, at the caret. */
  async function insertAvailability() {
    const sel = window.getSelection();
    const range = state.rich && sel && sel.rangeCount && editor.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null;
    const text = await shareAvailability(ui);
    if (!text) return;
    if (range) {
      editor.focus();
      const s2 = window.getSelection();
      s2.removeAllRanges();
      s2.addRange(range);
    }
    insertAtCaret(`${text}\n`);
    changed();
  }
  const aiTools = composeAi({
    h,
    api,
    boot,
    mode: state.mode,
    threadId: opts.threadId || null,
    subject: () => subject.value,
    bodyText: () => bodyText(),
    editor: () => editor,
    changed: () => changed(),
    selectedText: () => {
      if (!state.rich) return editor.value.slice(editor.selectionStart, editor.selectionEnd);
      const sel = window.getSelection();
      return sel && sel.rangeCount && !sel.isCollapsed && editor.contains(sel.anchorNode) ? sel.toString() : '';
    },
    setBodyText: (text) => {
      if (state.rich) editor.innerHTML = textToEditorHtml(text);
      else editor.value = text;
      editor.focus();
    },
    insertText: insertAtCaret,
  });

  // ---- snippets (";" trigger) ----
  let snip = null; // { menu, items, active, query, start }
  const closeSnip = () => {
    if (snip) snip.menu.remove();
    snip = null;
  };
  const caretQuery = () => {
    if (state.rich) {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || !editor.contains(sel.anchorNode)) return null;
      const node = sel.anchorNode;
      if (node.nodeType !== 3) return null;
      const before = node.nodeValue.slice(0, sel.anchorOffset);
      const m = /(^|\s);([a-z0-9-]*)$/i.exec(before);
      if (!m) return null;
      const range = document.createRange();
      range.setStart(node, sel.anchorOffset - m[2].length - 1);
      range.setEnd(node, sel.anchorOffset);
      return { query: m[2], range, rect: range.getBoundingClientRect() };
    }
    const pos = editor.selectionStart;
    const before = editor.value.slice(0, pos);
    const m = /(^|\s);([a-z0-9-]*)$/i.exec(before);
    if (!m) return null;
    const r = editor.getBoundingClientRect();
    return { query: m[2], start: pos - m[2].length - 1, end: pos, rect: { left: r.left + 12, bottom: r.top + 28 } };
  };
  const showSnip = (q) => {
    const items = matchSnippets(boot.snippets || [], q.query);
    if (items.length === 0) return closeSnip();
    if (!snip) {
      snip = { menu: h('ul', { class: 'snip-menu', role: 'listbox', 'aria-label': 'Snippets' }), active: 0 };
      document.body.append(snip.menu);
    }
    snip.items = items;
    snip.q = q;
    snip.active = Math.min(snip.active, items.length - 1);
    snip.menu.replaceChildren(
      ...items.map((s, i) =>
        h(
          'li',
          {
            role: 'option',
            'aria-selected': i === snip.active ? 'true' : 'false',
            onmousedown: (e) => {
              e.preventDefault();
              insertSnippet(items[i], q);
            },
          },
          s.name,
          s.shortcut ? h('span', { class: 'sc', text: `;${s.shortcut}` }) : null,
        ),
      ),
    );
    const left = Math.min(q.rect.left, window.innerWidth - 300);
    snip.menu.style.left = `${Math.max(8, left)}px`;
    snip.menu.style.top = `${Math.min(q.rect.bottom + 6, window.innerHeight - 270)}px`;
  };
  function recipientForSnippet() {
    const r = fields.to.list[0];
    if (!r) return null;
    return { email: r.email, name: r.name || state.names.get(r.email) || null };
  }
  function me() {
    const id = fromSel ? identities.find((i) => i.id === fromSel.value) : identities.find((i) => i.isDefault) || identities[0];
    return id ? { name: id.name, email: id.email } : null;
  }
  function fillWithPrompts(s) {
    const values = {};
    for (const v of customVariables(s.body)) {
      const answer = window.prompt(`Value for {${v}}`, '');
      if (answer === null) return null;
      values[v] = answer;
    }
    return fillSnippet(s.body, { recipient: recipientForSnippet(), me: me(), values }).text;
  }
  function insertSnippet(s, q) {
    closeSnip();
    const text = fillWithPrompts(s);
    if (text === null) return;
    if (s.subject && !subject.value.trim()) subject.value = fillSnippet(s.subject, { recipient: recipientForSnippet(), me: me() }).text;
    editor.focus();
    if (state.rich) {
      const sel = window.getSelection();
      if (q && q.range) {
        sel.removeAllRanges();
        sel.addRange(q.range);
      }
      document.execCommand('insertText', false, text);
    } else if (q && q.start !== undefined) {
      editor.setRangeText(text, q.start, q.end, 'end');
    } else {
      editor.setRangeText(text, editor.selectionStart, editor.selectionEnd, 'end');
    }
    changed();
  }
  /** Open the snippet list at the caret (";" key from outside the editor, or the palette). */
  root.insertSnippet = (s) => insertSnippet(s, null);
  function onEditorInput() {
    changed();
    aiTools.onInput();
    const q = caretQuery();
    if (q && (boot.snippets || []).length) showSnip(q);
    else closeSnip();
  }
  function onEditorKey(e) {
    if (!snip && aiTools.onKey(e)) return;
    if (!snip) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      snip.active = (snip.active + (e.key === 'ArrowDown' ? 1 : -1) + snip.items.length) % snip.items.length;
      showSnip(snip.q);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      insertSnippet(snip.items[snip.active], snip.q);
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      closeSnip();
    }
  }

  // ---- attachments ----
  const attList = h('div', { class: 'catts', 'aria-label': 'Attachments' });
  const fileInput = h('input', { type: 'file', multiple: true, hidden: true, onchange: (e) => upload([...e.target.files]) });
  const renderAtts = () => {
    attList.replaceChildren(
      ...state.attachments.map((a, i) =>
        h(
          'span',
          { class: `rcpt-chip${a.status === 'error' ? ' invalid' : ''}` },
          h('span', { text: `${a.name}${a.status === 'uploading' ? ' (uploading…)' : a.status === 'error' ? ' (failed)' : ` ${fmtSize(a.size)}`}` }),
          h('button', {
            type: 'button',
            text: '×',
            'aria-label': `Remove ${a.name}`,
            onclick: () => {
              state.attachments.splice(i, 1);
              renderAtts();
              changed();
            },
          }),
        ),
      ),
    );
  };
  async function upload(files) {
    if (!ctx.online()) {
      showError('You are offline. Attach files when you are back online.');
      return;
    }
    for (const f of files) {
      const item = { name: f.name, size: f.size, type: f.type || 'application/octet-stream', status: 'uploading' };
      state.attachments.push(item);
      renderAtts();
      try {
        const res = await fetch('/api/mail/upload', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': item.type, 'X-File-Name': encodeURIComponent(f.name), Accept: 'application/json' },
          body: f,
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `Upload failed (${res.status})`);
        Object.assign(item, { blobId: body.blobId, type: body.type, size: body.size, status: 'ready' });
      } catch (err) {
        item.status = 'error';
        showError(`${f.name}: ${err.message}`);
      }
      renderAtts();
      changed();
    }
    fileInput.value = '';
  }
  renderAtts();

  // ---- options ----
  // "Send later" and "Remind me" open a picker; the button then shows what was chosen.
  let sendAt = null; // ISO time, or null for now
  let remindDays = null;
  const atText = (d) => d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const laterBtn = h('button', { type: 'button', class: 'btn ghost small', 'aria-haspopup': 'dialog', text: 'Send later', onclick: () => pickLater() });
  const remindBtn = h('button', { type: 'button', class: 'btn ghost small', 'aria-haspopup': 'dialog', text: 'Remind me', onclick: () => pickReminder() });
  const setSendAt = (d) => {
    sendAt = d ? d.toISOString() : null;
    laterBtn.textContent = d ? `Send later: ${atText(d)}` : 'Send later';
    laterBtn.classList.toggle('is-set', !!d);
  };
  const setReminder = (days, label) => {
    remindDays = days;
    remindBtn.textContent = days ? `Remind me ${label}` : 'Remind me';
    remindBtn.classList.toggle('is-set', !!days);
  };
  function pickLater() {
    const at = h('input', { type: 'datetime-local', 'aria-label': 'Send at' });
    let p = null;
    const extra = h(
      'form',
      {
        class: 'custom',
        onsubmit: (e) => {
          e.preventDefault();
          if (!at.value) return at.focus();
          p.close();
          setSendAt(new Date(at.value));
        },
      },
      h('span', { class: 'small muted', text: 'Or pick a time' }),
      at,
      h('button', { type: 'submit', class: 'btn small', text: 'Set' }),
    );
    const items = laterChoices().map((c) => ({ title: c.label, hint: atText(c.at), run: () => setSendAt(c.at) }));
    if (sendAt) items.unshift({ title: 'Send now', hint: 'No delay', run: () => setSendAt(null) });
    p = openPicker({ h, isMac: ctx.isMac, title: 'Send later', items, extra });
  }
  function pickReminder() {
    const items = [[1, 'in 1 day'], [2, 'in 2 days'], [3, 'in 3 days'], [7, 'in 1 week']].map(([n, t]) => ({ title: `Remind me ${t}`, hint: 'If nobody replies', run: () => setReminder(n, t) }));
    if (remindDays) items.unshift({ title: 'No reminder', run: () => setReminder(null) });
    openPicker({ h, isMac: ctx.isMac, title: 'Remind me if nobody replies', items });
  }
  const receipt = settings.readReceipts ? h('input', { type: 'checkbox' }) : null;
  const track = settings.tracking && settings.tracking.enabled ? h('input', { type: 'checkbox' }) : null;
  const remindHint = !boot.followUps.enabled || !boot.workerRunning ? 'Reminders need follow-ups switched on and the worker running.' : null;

  const sendBtn = h(
    'button',
    { type: 'button', class: 'btn primary send-btn', 'aria-keyshortcuts': ctx.isMac ? 'Meta+Enter' : 'Control+Enter', onclick: () => send() },
    h('span', { text: 'Send' }),
    h('kbd', { class: 'kbd-hint', text: ctx.isMac ? '⌘ ↵' : 'Ctrl ↵', 'aria-hidden': 'true' }),
  );
  sendBtn.setAttribute('aria-keyshortcuts', ctx.isMac ? 'Meta+Enter' : 'Control+Enter');
  const closeBtn = h('button', { type: 'button', class: 'btn ghost small', 'aria-label': 'Close (the draft is kept)', text: 'Close', onclick: () => close(true) });
  const discardBtn = h('button', { type: 'button', class: 'btn ghost small danger', text: 'Discard', onclick: () => discard() });

  root.append(
    h('header', null, h('h2', { id: titleId, text: titleText }), h('div', { class: 'row' }, savedEl, closeBtn)),
    h(
      'div',
      { class: 'cbody' },
      fromSel ? h('div', { class: 'cfield' }, h('label', { for: fromSel.id, text: 'From' }), fromSel) : null,
      toRow,
      ccRow,
      bccRow,
      h('div', { class: 'cfield' }, h('label', { for: subject.id, text: 'Subject' }), subject),
      editor,
      attList,
      errorEl,
      offlineNote,
    ),
    h('div', { class: 'ctools' }, tools, aiTools.bar),
    h(
      'footer',
      null,
      sendBtn,
      laterBtn,
      remindBtn,
      receipt ? h('label', { class: 'check' }, receipt, 'Read receipt') : null,
      track ? h('label', { class: 'check' }, track, 'Track opens') : null,
      h(
        'div',
        { class: 'end' },
        h('button', { type: 'button', class: 'btn ghost small', text: 'Attach…', onclick: () => fileInput.click() }),
        fileInput,
        ctx.online() ? h('button', { type: 'button', class: 'btn ghost small', text: 'Share availability…', title: 'Insert your next free times', onclick: () => insertAvailability() }) : null,
        discardBtn,
      ),
      remindHint ? h('p', { class: 'hint full', text: remindHint }) : null,
    ),
  );
  document.body.append(root);

  root.addEventListener('keydown', (e) => {
    if ((ctx.isMac ? e.metaKey : e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      send();
    } else if (e.key === 'Escape' && !snip) {
      e.preventDefault();
      close(true);
    }
  });

  // ---- saving ----
  function changed() {
    state.dirty = true;
    savedEl.textContent = '';
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => void saveDraft(), AUTOSAVE_MS);
  }
  function collect() {
    for (const f of Object.values(fields)) if (f.input.value.trim()) f.commit();
    return {
      mode: state.mode,
      replyToEmailId: state.replyToEmailId,
      draftId: state.draftId,
      identityId: fromSel ? fromSel.value : undefined,
      to: fields.to.list.map((r) => r.email),
      cc: fields.cc.list.map((r) => r.email),
      bcc: fields.bcc.list.map((r) => r.email),
      subject: subject.value.trim(),
      text: bodyText(),
      html: bodyHtml(),
      attachments: state.attachments.filter((a) => a.status === 'ready').map((a) => ({ blobId: a.blobId, name: a.name, type: a.type, size: a.size })),
    };
  }
  function snapshot() {
    const c = collect();
    return { ...c, rich: state.rich, to: fields.to.list.slice(), cc: fields.cc.list.slice(), bcc: fields.bcc.list.slice() };
  }
  async function saveDraft() {
    if (state.closed && !state.dirty) return;
    if (!state.dirty || state.saving) return;
    if (!ctx.online()) {
      savedEl.textContent = 'Offline: draft kept in this window';
      return;
    }
    state.saving = true;
    state.dirty = false;
    try {
      const body = collect();
      const res = await api('POST', '/api/mail/draft', body);
      state.draftId = res.draftId;
      savedEl.textContent = 'Saved to Drafts';
    } catch (err) {
      state.dirty = true;
      savedEl.textContent = `Not saved: ${err.message}`;
    } finally {
      state.saving = false;
    }
  }
  function showError(msg) {
    errorEl.textContent = msg;
    errorEl.hidden = !msg;
  }

  async function close(keep) {
    if (state.closed) return;
    clearTimeout(state.saveTimer);
    closeSnip();
    if (keep && state.dirty) await saveDraft();
    state.closed = true;
    aiTools.destroy();
    root.remove();
    ctx.onClosed && ctx.onClosed();
  }
  async function discard() {
    clearTimeout(state.saveTimer);
    if (state.draftId && ctx.online()) {
      try {
        await api('POST', `/api/mail/draft/${encodeURIComponent(state.draftId)}/discard`, {});
      } catch {
        /* the draft may already be gone */
      }
    }
    state.dirty = false;
    state.closed = true;
    closeSnip();
    aiTools.destroy();
    root.remove();
    ctx.notify('Draft discarded (moved to Trash).');
    ctx.onClosed && ctx.onClosed();
  }

  async function send() {
    showError('');
    const body = collect();
    const all = [...body.to, ...body.cc, ...body.bcc];
    if (all.length === 0) {
      showError('Add at least one recipient.');
      fields.to.input.focus();
      return;
    }
    const bad = all.filter((e) => !EMAIL_RE.test(e));
    if (bad.length) {
      showError(`Check these addresses: ${bad.join(', ')}`);
      fields.to.input.focus();
      return;
    }
    if (state.attachments.some((a) => a.status === 'uploading')) {
      showError('Wait for the attachments to finish uploading.');
      return;
    }
    if (!ctx.online()) {
      // Never send while offline, and never later by itself.
      offlineNote.textContent = 'You are offline, so this message was NOT sent. It stays here; press Send again when you are back online.';
      offlineNote.hidden = false;
      return;
    }
    offlineNote.hidden = true;
    const payload = {
      ...body,
      ...(sendAt ? { sendAt } : {}),
      ...(remindDays ? { remindDays } : {}),
      ...(receipt && receipt.checked ? { readReceipt: true } : {}),
      ...(track && track.checked ? { track: true } : {}),
    };
    if (!payload.html) delete payload.html;
    const snap = snapshot();
    clearTimeout(state.saveTimer);
    sendBtn.disabled = true;
    sendBtn.setAttribute('aria-busy', 'true');
    try {
      const res = await api('POST', '/api/mail/send', payload);
      state.dirty = false;
      state.closed = true;
      closeSnip();
      aiTools.destroy();
      root.remove();
      ctx.onSent(res, snap);
    } catch (err) {
      showError(err.message);
    } finally {
      sendBtn.disabled = false;
      sendBtn.removeAttribute('aria-busy');
    }
  }

  root.close = close;
  root.isDirty = () => state.dirty;
  // Focus: recipients for a new message or forward, the body for replies.
  if (state.mode === 'new' || state.mode === 'forward' || fields.to.list.length === 0) fields.to.input.focus();
  else {
    editor.focus();
    if (state.rich) {
      const sel = window.getSelection();
      const r = document.createRange();
      r.setStart(editor, 0);
      r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
    } else editor.setSelectionRange(0, 0);
  }
  if (opts.openSnippets) setTimeout(() => ctx.snippetsPicker && ctx.snippetsPicker((s) => insertSnippet(s, null)), 0);
  return root;
}
