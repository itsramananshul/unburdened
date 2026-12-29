// Small helpers for the inbox pages (nothing here touches the DOM at load, so the tests can
// import them).

/**
 * Children for el.append(...) and el.replaceChildren(...): flattens lists and drops null,
 * undefined and false. The DOM turns those into text, so `append(null)` would put the word
 * "null" on the page.
 */
export function nodes(...list) {
  return list.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false);
}

/**
 * Which toolbar items to move into the "More" menu so the rest fits on one line.
 * items: [{ key, width, priority }] in display order; a higher priority stays visible longer and
 * Infinity never moves. Returns the keys to move, lowest priority first. `moreWidth` is the
 * width of the "More" button, which is shown only when something moved.
 */
export function overflowPlan(items, available, gap = 4, moreWidth = 40) {
  const total = (list) => list.reduce((s, it) => s + it.width, 0) + gap * Math.max(0, list.length - 1);
  if (total(items) <= available) return [];
  const order = items
    .map((it, i) => ({ it, i }))
    .filter((x) => x.it.priority !== Infinity)
    .sort((a, b) => a.it.priority - b.it.priority || b.i - a.i);
  const hidden = new Set();
  const out = [];
  for (const { it } of order) {
    const shown = items.filter((x) => !hidden.has(x.key));
    if (total(shown) + gap + moreWidth <= available) break;
    hidden.add(it.key);
    out.push(it.key);
  }
  return out;
}

/** The accessible name of an icon button: "Archive (E)". */
export function buttonName(label, shortcut) {
  return shortcut ? `${label} (${shortcut})` : label;
}

/**
 * The label for a keyword on a message, from the label list of the bootstrap. Mail can carry
 * a label as its full keyword ("$label:career/interviews"), by id, or (from other clients) by
 * its last part only ("$label:interviews"); all of them show the label's display name. A
 * keyword no label matches shows its last part, never the raw keyword.
 * Returns { name, color, label } where label is the matching entry or null.
 */
export function labelFor(keyword, labels) {
  const list = Array.isArray(labels) ? labels : [];
  const kw = String(keyword || '');
  let l = list.find((x) => x.keyword === kw);
  const bare = kw.replace(/^\$label:/i, '').replace(/^\$/, '');
  if (!l) l = list.find((x) => x.id === bare || x.id === bare.toLowerCase());
  if (!l) {
    const leaf = bare.toLowerCase();
    const byLeaf = list.filter((x) => typeof x.id === 'string' && x.id.split('/').pop() === leaf);
    if (byLeaf.length === 1) l = byLeaf[0];
  }
  if (l) return { name: l.name, color: l.color || null, label: l };
  const last = bare.split(/[/:]/).pop() || bare || kw;
  return { name: last.charAt(0).toUpperCase() + last.slice(1).replace(/[-_]+/g, ' '), color: null, label: null };
}

const TINTS = ['violet', 'blue', 'teal', 'pink', 'amber', 'green', 'salmon'];
/** The pastel a label without a colour of its own gets: always the same one for a name. */
export function tintFor(name) {
  let sum = 0;
  for (const ch of String(name || '').toLowerCase()) sum = (sum * 31 + ch.codePointAt(0)) % 9973;
  return `var(--tint-${TINTS[sum % TINTS.length]})`;
}

/** A small tinted label ("needs reply") from a labelFor() result; h is the element helper. */
export function labelPill(h, l) {
  const el = h('span', { class: 'label-pill', text: l.name });
  el.style.setProperty('--tint', l.color || tintFor(l.name));
  return el;
}
