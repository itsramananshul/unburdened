// Small DOM-free helpers for the inbox pages (no DOM access, so the tests can import them).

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
