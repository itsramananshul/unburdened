// The command palette and every picker built on it (labels, folders, snooze, send later): a
// search box over a list, in a modal dialog. Used by the inbox, compose and the app shell.

import { displayKeys } from './inbox-keys.js';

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

/** A shortcut as key caps, one per key: "mod+k" shows [Ctrl] [K], "g i" shows [G] [I]. */
export function keyCaps(h, keys, isMac) {
  const steps = displayKeys(keys, isMac).split(' then ');
  return h(
    'span',
    { class: 'keys' },
    steps.map((step, i) => [i ? h('span', { class: 'sr-only', text: ' then ' }) : null, step.split(' ').map((k) => h('kbd', { text: k }))]),
  );
}

let current = null;
/** Close the open picker, if there is one. */
export function closePicker() {
  if (current) current.close();
}

/**
 * Open a picker. items: [{ title, hint, keys, dot, run }]. opts: { h, isMac, title, items,
 * placeholder, extra (a node below the list), create(query) -> item for a new entry }.
 * Returns { close }.
 */
export function openPicker({ h, isMac, title, items, placeholder, extra, create }) {
  closePicker();
  const listId = `pal-list-${Date.now()}`;
  const input = h('input', { type: 'text', 'aria-label': title, placeholder: placeholder || `${title}…`, autocomplete: 'off', spellcheck: 'false', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': listId, 'aria-autocomplete': 'list' });
  const ul = h('ul', { id: listId, role: 'listbox', 'aria-label': title });
  const dlg = h('dialog', { class: 'palette', 'aria-label': title }, input, ul, extra || null);
  let shown = [];
  let active = 0;
  /** Mark the active row; `scroll` keeps it in view when the keys moved it. */
  const mark = (scroll) => {
    [...ul.children].forEach((li, i) => li.setAttribute('aria-selected', shown.length && i === active ? 'true' : 'false'));
    if (shown.length) input.setAttribute('aria-activedescendant', `${listId}-${active}`);
    else input.removeAttribute('aria-activedescendant');
    if (scroll && ul.children[active]) ul.children[active].scrollIntoView({ block: 'nearest' });
  };
  const draw = () => {
    const q = input.value;
    shown = items
      .map((it) => ({ it, s: fuzzyScore(`${it.title} ${it.hint || ''}`, q) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 60)
      .map((x) => x.it);
    if (create && q.trim() && !items.some((it) => it.title.toLowerCase() === q.trim().toLowerCase())) shown.push(create(q.trim()));
    active = 0;
    ul.replaceChildren(
      ...shown.map((it, i) =>
        h(
          'li',
          { role: 'option', id: `${listId}-${i}`, onclick: () => choose(i), onmousemove: () => { if (active !== i) { active = i; mark(false); } } },
          it.dot || null,
          h('span', { class: 't', text: it.title }),
          it.hint ? h('span', { class: 'k', text: it.hint }) : null,
          it.keys ? keyCaps(h, it.keys, isMac) : null,
        ),
      ),
    );
    if (!shown.length) ul.append(h('li', { class: 'empty', role: 'presentation', text: 'No matches.' }));
    mark(true);
  };
  const opener = document.activeElement;
  const close = () => {
    if (dlg.open) dlg.close();
    dlg.remove();
    if (current && current.dlg === dlg) current = null;
    if (opener && opener.isConnected && opener.focus) opener.focus({ preventScroll: true });
  };
  const choose = (i) => {
    const it = shown[i];
    if (!it) return;
    close();
    it.run();
  };
  input.addEventListener('input', draw);
  input.addEventListener('keydown', (e) => {
    const down = e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey);
    const up = e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey);
    if (down || up) {
      e.preventDefault();
      const n = Math.max(1, shown.length);
      active = (active + (down ? 1 : n - 1)) % n;
      mark(true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(active);
    }
  });
  dlg.addEventListener('close', () => {
    dlg.remove();
    if (current && current.dlg === dlg) current = null;
  });
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) close();
  });
  document.body.append(dlg);
  dlg.showModal();
  draw();
  input.focus();
  current = { dlg, close };
  return { close };
}
