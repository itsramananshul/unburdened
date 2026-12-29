// Checks for the web inbox's layout and markup fixes: no "null" text in the reading pane, rows
// sized to the text, the toolbar overflow menu with tooltips, one "Inbox settings" link, focus on
// the active row and the Send button's shortcut hint. No browser: the pure helpers are imported,
// and the page scripts and styles are read as text.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buttonName, labelFor, nodes, overflowPlan } from '../src/dashboard/static/inbox-dom.js';
import { REWRITES, reasonText, splitOwnText, voiceMode } from '../src/dashboard/static/inbox-ai.js';
import { BINDINGS, findDuplicates } from '../src/dashboard/static/inbox-keys.js';

const staticDir = fileURLToPath(new URL('../src/dashboard/static/', import.meta.url));
const read = (name: string) => readFileSync(staticDir + name, 'utf8').replace(/\r\n/g, '\n');

/** The argument text of every `.method(` call in `src`, with nested brackets kept whole. */
function callArgs(src: string, method: string): string[] {
  const out: string[] = [];
  const needle = `.${method}(`;
  let at = src.indexOf(needle);
  while (at !== -1) {
    let i = at + needle.length;
    let depth = 1;
    let quote = '';
    const start = i;
    for (; i < src.length && depth > 0; i++) {
      const c = src[i];
      if (quote) {
        if (c === '\\') i++;
        else if (c === quote) quote = '';
        continue;
      }
      if (c === "'" || c === '"' || c === '`') quote = c;
      else if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') depth--;
    }
    out.push(src.slice(start, i - 1));
    at = src.indexOf(needle, i);
  }
  return out;
}

/** `args` with the contents of nested brackets and strings blanked out, so only top-level text is left. */
function topLevel(args: string): string {
  let out = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < args.length; i++) {
    const c = args[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      if (depth === 0) out += 'S';
    } else if (c === '(' || c === '[' || c === '{') {
      if (depth === 0) out += c;
      depth++;
    } else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) out += c;
    } else if (depth === 0) out += c;
  }
  return out;
}

test('nodes() drops null, undefined and false and flattens lists', () => {
  const a = { n: 'a' };
  const b = { n: 'b' };
  assert.deepEqual(nodes(a, null, [b, undefined, [false]], 'text'), [a, b, 'text']);
  assert.deepEqual(nodes(), []);
});

test('reading pane: no append/replaceChildren call can put "null" on the page', () => {
  for (const file of ['inbox.js', 'inbox-compose.js']) {
    const src = read(file);
    for (const method of ['append', 'replaceChildren']) {
      for (const args of callArgs(src, method)) {
        // Only what is passed directly counts: a null inside h(...) props or kids is dropped by h().
        const top = topLevel(args);
        const mayBeNull = /(^|[,?:]\s*)null\b/.test(top);
        if (!mayBeNull) continue;
        assert.match(args.trim(), /^\.\.\.nodes\(/, `${file}: .${method}(${args.slice(0, 80)}...) can pass null; wrap it in nodes()`);
      }
    }
  }
  // The two spots that printed "null" under a plain-text message.
  const inbox = read('inbox.js');
  assert.match(inbox, /article\.append\(\.\.\.nodes\(headEl, invite, body, atts, foot\)\)/);
  assert.match(inbox, /body\.replaceChildren\(\s*\.\.\.nodes\(\s*h\('div', \{ class: 'ib-text' \}/);
});

test('thread rows: height comes from a measured row, and the text lines have room', () => {
  const css = read('inbox.css');
  const js = read('inbox.js');
  assert.match(js, /class: 'ib-row unread probe'/, 'row height is measured from a hidden sample row');
  assert.match(js, /setProperty\('--ib-row'/);
  assert.match(css, /\.ib-row\.probe \{[^}]*visibility: hidden/);
  assert.doesNotMatch(css, /--ib-row:\s*84px/, 'no fixed mobile row height that ignores the text size');
  const row = /\.ib-row \{([^}]*)\}/.exec(css);
  assert.ok(row && /line-height:/.test(row[1]), '.ib-row sets a line height');
});

test('toolbar overflow: what does not fit moves to More, lowest priority first', () => {
  const items = [
    { key: 'back', width: 34, priority: Infinity },
    { key: 'archive', width: 34, priority: 100 },
    { key: 'spam', width: 34, priority: 30 },
    { key: 'mute', width: 34, priority: 10 },
    { key: 'reply', width: 34, priority: 95 },
  ];
  // Everything fits: 5 x 34 + 4 gaps of 4 = 186.
  assert.deepEqual(overflowPlan(items, 186, 4, 34), []);
  // One px short: mute goes, and the More button needs room too.
  assert.deepEqual(overflowPlan(items, 185, 4, 34), ['mute', 'spam']);
  // Never moves an Infinity item, even with no room at all.
  const moved = overflowPlan(items, 10, 4, 34);
  assert.ok(!moved.includes('back'));
  assert.deepEqual(moved, ['mute', 'spam', 'reply', 'archive']);
});

test('toolbar: one line, a More menu, visible tooltips and names with the shortcut', () => {
  assert.equal(buttonName('Archive', 'E'), 'Archive (E)');
  assert.equal(buttonName('More actions', ''), 'More actions');
  const js = read('inbox.js');
  const css = read('inbox.css');
  const start = js.indexOf('function buildToolbar(');
  const body = js.slice(start, js.indexOf('\n  function renderThread(', start));
  assert.ok(start > 0 && body.length > 0);
  assert.match(body, /'aria-label': buttonName\(d\.label, shortcut\)/);
  assert.match(body, /'data-tip':/);
  assert.match(body, /'aria-haspopup': 'menu'/);
  assert.match(body, /role: 'menuitem'/);
  assert.match(body, /ResizeObserver/);
  assert.doesNotMatch(body, /title:/, 'tooltips are drawn by CSS, not the slow native title');
  // Every toolbar action has a shortcut, so every tooltip and name shows one.
  const defs = /buildToolbar\(\[([\s\S]*?)\]\);/.exec(js);
  assert.ok(defs);
  for (const line of defs[1].split('\n').filter((l) => /icon: '/.test(l))) assert.match(line, /keys: '[^']+'/, line.trim());
  assert.match(css, /\.ib-toolbar \{[^}]*flex-wrap: nowrap/);
  // The tooltips are shared with the top bar of every page.
  const base = read('app.css');
  assert.match(base, /\.tip::after \{[^}]*content: attr\(data-tip\)/);
  assert.match(base, /\.tip:hover::after, \.tip:focus-visible::after \{ opacity: 1; \}/);
});

test('"Inbox settings" is linked once, from the main menu, not again in the folder column', () => {
  const html = read('app.html');
  assert.equal(html.match(/href="#\/mail-settings"/g)?.length, 1);
  const js = read('inbox.js');
  const start = js.indexOf('function renderFolders(');
  const body = js.slice(start, js.indexOf('\n  function ', start + 10));
  assert.ok(start > 0);
  assert.doesNotMatch(body, /mail-settings/);
});

test('thread list focus: the active row is outlined, not the whole list', () => {
  const css = read('inbox.css');
  assert.match(css, /\.ib-list:focus-visible \{ outline: none; \}/);
  assert.match(css, /\.ib-list:focus-visible \.ib-row\[aria-selected="true"\] \{[^}]*outline: 2px solid var\(--focus\)/);
});

test('Send button: the shortcut is a small hint next to the label', () => {
  const js = read('inbox-compose.js');
  const css = read('inbox.css');
  assert.match(js, /h\('span', \{ text: 'Send' \}\)/);
  assert.match(js, /h\('kbd', \{ class: 'kbd-hint'/);
  assert.match(js, /'aria-keyshortcuts': ctx\.isMac \? 'Meta\+Enter' : 'Control\+Enter'/);
  assert.match(css, /\.kbd-hint \{[^}]*font-size: 0\.72rem/);
  assert.match(css, /\.send-btn \{ gap: 10px; \}/);
});

test('the service worker precaches the new inbox helper module', () => {
  assert.match(read('sw.js'), /'\/assets\/inbox-dom\.js'/);
});

// ---------------------------------------------------------------- AI in the page

test('design: both pages load the tokens and the theme before app.css, and the worker caches them', () => {
  for (const file of ['app.html', 'login.html']) {
    const html = read(file);
    const at = (name) => html.indexOf(`/assets/${name}`);
    assert.ok(at('theme.js') > 0, file);
    assert.ok(at('tokens.css') > 0 && at('tokens.css') < at('app.css'), file);
  }
  for (const name of ['tokens.css', 'theme.js', 'picker.js', 'fonts/inter-variable.woff2']) assert.ok(read('sw.js').includes(`'/assets/${name}'`), name);
  // Colours live in tokens.css: the stylesheets do not reach for the system theme on their own.
  for (const name of ['app.css', 'inbox.css', 'calendar.css']) assert.doesNotMatch(read(name), /prefers-color-scheme/, name);
});

test('rewrite without a selection only touches the owner\'s own text', () => {
  const body = 'Thanks Ann, Monday works.\n\n-- \nOwner\n\nOn Mon, 1 Jan 2026, Ann wrote:\n> Can we meet?';
  const { own, rest } = splitOwnText(body);
  assert.equal(own, 'Thanks Ann, Monday works.\n');
  assert.ok(rest.startsWith('\n-- \nOwner'));
  assert.deepEqual(splitOwnText('Just text'), { own: 'Just text', rest: '' });
  const fwd = splitOwnText('FYI\n---------- Forwarded message ---------\nFrom: x');
  assert.equal(fwd.own, 'FYI');
  assert.deepEqual(REWRITES.map((r) => r.style), ['shorter', 'friendlier', 'formal', 'grammar']);
});

test('Write with Voice: server transcription when set up, else browser speech, else no button', () => {
  const rec = { MediaRecorder: class {}, navigator: { mediaDevices: { getUserMedia() {} } } };
  assert.equal(voiceMode(rec, true), 'server');
  assert.equal(voiceMode({ ...rec, webkitSpeechRecognition: class {} }, false), 'browser');
  assert.equal(voiceMode({ ...rec }, false), null, 'no speech recognition and no server model: hidden');
  assert.equal(voiceMode({ SpeechRecognition: class {}, navigator: {} }, true), 'browser', 'cannot record: falls back to the browser');
  const src = read('inbox-ai.js');
  assert.match(src, /In Chrome and Edge the audio is sent to the browser maker's speech service/);
});

test('the AI page code never calls the send endpoints, and Ask AI uses Allow/Decline', () => {
  const src = read('inbox-ai.js');
  assert.doesNotMatch(src, /\/api\/mail\/send\b/);
  assert.doesNotMatch(src, /\/api\/mail\/action\b/);
  assert.match(src, /\/api\/mail\/ai\/actions\/\$\{encodeURIComponent\(a\.id\)\}\/\$\{verb\}/);
  assert.match(src, /role: 'log'/);
  assert.equal(reasonText('not_requested_by_user'), 'You did not ask for this in your message.');
  assert.equal(reasonText('some_new_code'), 'some new code');
  assert.ok(BINDINGS.some((b) => b.keys === 'mod+j' && b.action === 'ask-ai'));
  assert.deepEqual(findDuplicates(BINDINGS), []);
  assert.match(read('sw.js'), /'\/assets\/inbox-ai\.js'/);
});

test('label chips show the label name for every keyword form, in the list and in the reading pane', () => {
  const labels = [
    { keyword: '$label:career', id: 'career', name: 'Career', color: '#ff0000', source: 'label' },
    { keyword: '$label:career/interviews', id: 'career/interviews', name: 'Career/Interviews', color: null, source: 'label' },
    { keyword: '$label:newsletters', id: 'newsletters', name: 'Newsletters', color: null, source: 'label' },
  ];
  assert.equal(labelFor('$label:career/interviews', labels).name, 'Career/Interviews');
  // The bug: mail tagged with the last part only showed "$label:interviews" in the reading pane.
  assert.equal(labelFor('$label:interviews', labels).name, 'Career/Interviews');
  assert.equal(labelFor('$label:career', labels).color, '#ff0000');
  assert.equal(labelFor('career', labels).name, 'Career');
  // Unknown keywords never show the raw "$label:" form.
  assert.equal(labelFor('$label:side-projects', labels).name, 'Side projects');
  assert.equal(labelFor('$label:a/b', []).name, 'B');
  // Both places use the helper; neither falls back to the raw keyword.
  const js = read('inbox.js');
  assert.equal((js.match(/labelFor\(kw, state\.boot\.labels\)/g) ?? []).length, 2);
  assert.doesNotMatch(js, /l \? l\.name : kw\)/);
});

test('page headings keep focus after navigation without a focus box, unless the owner uses Tab', () => {
  const css = read('app.css');
  assert.match(css, /h1\[tabindex="-1"\]:focus \{ outline: none; \}/);
  assert.match(css, /html\[data-input="tab"\] h1\[tabindex="-1"\]:focus-visible \{ outline: 2px solid var\(--focus\)/);
  const app = read('app.js');
  assert.match(app, /heading\.focus\(\{ preventScroll: true \}\)/, 'the heading still gets focus');
  assert.match(app, /e\.key === 'Tab'\) document\.documentElement\.dataset\.input = 'tab'/);
  assert.match(app, /addEventListener\('pointerdown'/);
});
