// Snippet filling for the compose window. Pure module (no DOM), tested directly.
//
// Variables are written in braces: {first_name}, {my_name}, or any other name, e.g. {date}.
// Known ones are filled from the message; the rest are asked for when the snippet is used.

export const BUILTIN_VARIABLES = Object.freeze(['first_name', 'last_name', 'name', 'email', 'my_name', 'my_first_name', 'my_email']);

const VAR_RE = /\{([a-z][a-z0-9_]{0,40})\}/gi;

/** Variable names used in a text, each once, in order. */
export function snippetVariables(text) {
  const out = [];
  for (const m of String(text || '').matchAll(VAR_RE)) {
    const name = m[1].toLowerCase();
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** The variables a person must type in (not filled from the message). */
export function customVariables(text) {
  return snippetVariables(text).filter((v) => !BUILTIN_VARIABLES.includes(v));
}

function splitName(name, email) {
  const clean = String(name || '').trim().replace(/^["']|["']$/g, '');
  if (clean) {
    if (clean.includes(',')) {
      const [last, first] = clean.split(',').map((s) => s.trim());
      return { first: (first || '').split(/\s+/)[0] || '', last: last || '', full: `${first} ${last}`.trim() };
    }
    const parts = clean.split(/\s+/);
    return { first: parts[0], last: parts.length > 1 ? parts[parts.length - 1] : '', full: clean };
  }
  const local = String(email || '').split('@')[0] || '';
  const word = local.split(/[._+-]/)[0] || '';
  const first = word ? word[0].toUpperCase() + word.slice(1) : '';
  return { first, last: '', full: first };
}

/**
 * Fill a snippet. `ctx` = { recipient: {name, email}, me: {name, email}, values: {custom: value} }.
 * Returns { text, missing } where missing lists variables that had no value (left as typed).
 */
export function fillSnippet(text, ctx = {}) {
  const r = splitName(ctx.recipient?.name, ctx.recipient?.email);
  const me = splitName(ctx.me?.name, ctx.me?.email);
  const known = {
    first_name: r.first,
    last_name: r.last,
    name: r.full,
    email: ctx.recipient?.email || '',
    my_name: me.full,
    my_first_name: me.first,
    my_email: ctx.me?.email || '',
  };
  const values = ctx.values || {};
  const missing = [];
  const out = String(text || '').replace(VAR_RE, (whole, rawName) => {
    const name = rawName.toLowerCase();
    let v = Object.prototype.hasOwnProperty.call(values, name) ? values[name] : known[name];
    if (typeof v !== 'string' || v === '') {
      if (!missing.includes(name)) missing.push(name);
      return whole;
    }
    return v;
  });
  return { text: out, missing };
}

/** Snippets that match what was typed after ";" (shortcut first, then name). */
export function matchSnippets(snippets, query) {
  const q = String(query || '').trim().toLowerCase();
  const list = Array.isArray(snippets) ? snippets : [];
  if (!q) return list.slice(0, 20);
  const scored = [];
  for (const s of list) {
    const sc = (s.shortcut || '').toLowerCase();
    const nm = (s.name || '').toLowerCase();
    let score = -1;
    if (sc === q) score = 100;
    else if (sc.startsWith(q)) score = 80;
    else if (nm.startsWith(q)) score = 60;
    else if (nm.includes(q) || sc.includes(q)) score = 40;
    if (score >= 0) scored.push({ s, score });
  }
  return scored.sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name)).map((x) => x.s).slice(0, 20);
}
