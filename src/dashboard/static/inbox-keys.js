// Keyboard map for the inbox. One table drives the key handler, the "?" help overlay and the
// command palette, so a shortcut is shown exactly as it works. Pure module (no DOM), so the
// tests can check it for duplicate bindings.
//
// keys: a single key ("j"), a sequence ("g i"), or a chord ("mod+enter", "shift+u").
// "mod" is Cmd on a Mac and Ctrl elsewhere.
// scope: where the binding works. "global" works everywhere except while typing;
// "list" and "thread" work in that view; "compose" works inside the compose window.

export const BINDINGS = [
  { keys: 'j', action: 'next', label: 'Next conversation', scope: 'global', group: 'Move around' },
  { keys: 'k', action: 'prev', label: 'Previous conversation', scope: 'global', group: 'Move around' },
  { keys: 'enter', action: 'open', label: 'Open conversation', scope: 'list', group: 'Move around' },
  { keys: 'o', action: 'open', label: 'Open conversation', scope: 'list', group: 'Move around' },
  { keys: 'u', action: 'back', label: 'Back to the list', scope: 'thread', group: 'Move around' },
  { keys: 'escape', action: 'back', label: 'Back / close', scope: 'global', group: 'Move around' },
  { keys: 'g i', action: 'go-inbox', label: 'Go to Inbox', scope: 'global', group: 'Move around' },
  { keys: 'g s', action: 'go-sent', label: 'Go to Sent', scope: 'global', group: 'Move around' },
  { keys: 'g d', action: 'go-drafts', label: 'Go to Drafts', scope: 'global', group: 'Move around' },
  { keys: 'g c', action: 'go-calendar', label: 'Go to Calendar', scope: 'global', group: 'Move around' },
  { keys: '/', action: 'search', label: 'Search', scope: 'global', group: 'Move around' },
  { keys: 'mod+k', action: 'palette', label: 'Command palette', scope: 'any', group: 'Move around' },
  { keys: '?', action: 'help', label: 'Keyboard shortcuts', scope: 'global', group: 'Move around' },
  { keys: 'x', action: 'select', label: 'Select conversation', scope: 'list', group: 'Organize' },
  { keys: 'e', action: 'archive', label: 'Archive', scope: 'global', group: 'Organize' },
  { keys: '#', action: 'trash', label: 'Move to Trash', scope: 'global', group: 'Organize' },
  { keys: 'l', action: 'label', label: 'Label…', scope: 'global', group: 'Organize' },
  { keys: 'v', action: 'move', label: 'Move to folder…', scope: 'global', group: 'Organize' },
  { keys: 's', action: 'star', label: 'Star / unstar', scope: 'global', group: 'Organize' },
  { keys: 'shift+u', action: 'unread', label: 'Mark unread', scope: 'global', group: 'Organize' },
  { keys: 'shift+i', action: 'read', label: 'Mark read', scope: 'global', group: 'Organize' },
  { keys: 'h', action: 'snooze', label: 'Snooze…', scope: 'global', group: 'Organize' },
  { keys: '!', action: 'spam', label: 'Mark as spam', scope: 'global', group: 'Organize' },
  { keys: 'm', action: 'mute', label: 'Mute conversation', scope: 'global', group: 'Organize' },
  { keys: 'mod+z', action: 'undo', label: 'Undo last action', scope: 'global', group: 'Organize' },
  { keys: 'c', action: 'compose', label: 'New message', scope: 'global', group: 'Write' },
  { keys: 'r', action: 'reply', label: 'Reply', scope: 'global', group: 'Write' },
  { keys: 'a', action: 'reply-all', label: 'Reply all', scope: 'global', group: 'Write' },
  { keys: 'f', action: 'forward', label: 'Forward', scope: 'global', group: 'Write' },
  { keys: 'q', action: 'quick-quote', label: 'Reply quoting the selected text', scope: 'thread', group: 'Write' },
  { keys: 'shift+e', action: 'instant-event', label: 'Instant Event (make a calendar event from this email)', scope: 'thread', group: 'Write' },
  { keys: 'i', action: 'intro', label: 'Instant Intro (move the introducer to Bcc)', scope: 'thread', group: 'Write' },
  { keys: ';', action: 'snippets', label: 'Insert snippet…', scope: 'global', group: 'Write' },
  { keys: 'mod+enter', action: 'send', label: 'Send', scope: 'compose', group: 'Write' },
  { keys: 'mod+j', action: 'ask-ai', label: 'Ask AI', scope: 'any', group: 'AI' },
  { keys: 'escape', action: 'close-compose', label: 'Close the compose window (draft is kept)', scope: 'compose', group: 'Write' },
];

/** Scopes that are active at the same time and so must not share a key. */
const OVERLAP = {
  global: ['global', 'list', 'thread', 'any'],
  list: ['global', 'list', 'any'],
  thread: ['global', 'thread', 'any'],
  compose: ['compose', 'any'],
  any: ['global', 'list', 'thread', 'compose', 'any'],
};

/** Normalize a key description: lower case, single spaces, modifiers sorted. */
export function normalizeKeys(keys) {
  return String(keys)
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((step) => {
      const parts = step.split('+');
      const key = parts.pop();
      const mods = parts.sort();
      return [...mods, key].join('+');
    })
    .join(' ');
}

/**
 * Bindings that clash: the same keys in scopes that are active together, or a single key that
 * is also the first key of a sequence in an overlapping scope (it would make the sequence
 * unreachable). Returns a list of human-readable problems; empty when the map is clean.
 */
export function findDuplicates(bindings = BINDINGS) {
  const problems = [];
  const list = bindings.map((b) => ({ ...b, norm: normalizeKeys(b.keys) }));
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      const overlap = (OVERLAP[a.scope] || [a.scope]).includes(b.scope);
      if (!overlap) continue;
      if (a.norm === b.norm && a.action !== b.action) problems.push(`"${a.keys}" is bound to both ${a.action} and ${b.action}`);
      if (a.norm === b.norm && a.action === b.action && a.scope === b.scope) problems.push(`"${a.keys}" is listed twice for ${a.action}`);
      const [as, bs] = [a.norm.split(' '), b.norm.split(' ')];
      if (as.length === 1 && bs.length > 1 && bs[0] === as[0]) problems.push(`"${a.keys}" (${a.action}) hides the sequence "${b.keys}"`);
      if (bs.length === 1 && as.length > 1 && as[0] === bs[0]) problems.push(`"${b.keys}" (${b.action}) hides the sequence "${a.keys}"`);
    }
  }
  return problems;
}

/** The key step for a keyboard event, e.g. "j", "shift+u", "mod+k", "#". */
export function eventStep(e, isMac) {
  let key = e.key;
  if (!key) return '';
  if (key === ' ') key = 'space';
  key = key.toLowerCase();
  if (key === 'esc') key = 'escape';
  const mods = [];
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (mod) mods.push('mod');
  if (e.altKey) mods.push('alt');
  // Shift is part of symbols like "#", "?" and "!" already; only keep it for letters and enter.
  if (e.shiftKey && (/^[a-z]$/.test(key) || key === 'enter')) mods.push('shift');
  return [...mods.sort(), key].join('+');
}

/** Find the binding for a key sequence in the given scope. Returns { binding } or { pending: true }. */
export function lookup(sequence, scope, bindings = BINDINGS) {
  const seq = normalizeKeys(sequence);
  const active = bindings.filter((b) => b.scope === scope || b.scope === 'any' || (b.scope === 'global' && scope !== 'compose'));
  // A scope-specific binding wins over a global one with the same keys.
  const exact = active.filter((b) => normalizeKeys(b.keys) === seq).sort((a, b) => (a.scope === scope ? -1 : 0) - (b.scope === scope ? -1 : 0));
  if (exact.length > 0) return { binding: exact[0] };
  if (active.some((b) => normalizeKeys(b.keys).startsWith(seq + ' '))) return { pending: true };
  return {};
}

/** How a shortcut is shown to the person, e.g. "⌘ K" on a Mac, "Ctrl K" elsewhere. */
export function displayKeys(keys, isMac) {
  return normalizeKeys(keys)
    .split(' ')
    .map((step) =>
      step
        .split('+')
        .map((p) => ({ mod: isMac ? '⌘' : 'Ctrl', shift: 'Shift', alt: isMac ? '⌥' : 'Alt', enter: 'Enter', escape: 'Esc', space: 'Space' })[p] || (p.length === 1 ? p.toUpperCase() : p))
        .join(' '),
    )
    .join(' then ');
}
