// Unit tests for the web inbox's pure parts: the search query parser, the keyboard map, the
// offline queue, snippet variables, the HTML sanitizer, Instant Intro and Quick Quote.
// No network, no mail server, no AI.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSearch, searchToFilter, isEmptySearch, SearchError, type SearchResolver } from '../src/inbox/search.ts';
import { sanitizeEmailHtml, mailBodyCsp, mailBodyDocument, safeLinkHref } from '../src/inbox/sanitize.ts';
import { composeDefaults, replyQuote, ComposeError, type ComposeSource } from '../src/inbox/compose.ts';
import { BINDINGS, findDuplicates, lookup, normalizeKeys, eventStep } from '../src/dashboard/static/inbox-keys.js';
import { enqueue, replayPlan, requestFor, SAFE_ACTIONS, MAX_QUEUE } from '../src/dashboard/static/inbox-queue.js';
import { fillSnippet, customVariables, matchSnippets } from '../src/dashboard/static/inbox-snippets.js';

// ---------------------------------------------------------------- search parser

const resolver: SearchResolver = {
  mailbox: (name) => ({ inbox: 'mbInbox', receipts: 'mbReceipts', 'clients/acme': 'mbAcme' })[name.toLowerCase()] ?? null,
  label: (name) => ({ travel: '$label:travel', 'work clients': '$label:work/clients' })[name.toLowerCase()] ?? null,
};

test('search: plain words become text conditions; empty query is empty', () => {
  assert.equal(isEmptySearch(parseSearch('')), true);
  assert.equal(isEmptySearch(parseSearch('   ')), true);
  assert.equal(searchToFilter(parseSearch(''), resolver), null);
  assert.deepEqual(searchToFilter(parseSearch('invoice'), resolver), { text: 'invoice' });
  assert.deepEqual(searchToFilter(parseSearch('quarterly invoice'), resolver), { operator: 'AND', conditions: [{ text: 'quarterly' }, { text: 'invoice' }] });
});

test('search: operators map to JMAP filter conditions', () => {
  const f = searchToFilter(
    parseSearch('from:ann@example.test to:bob cc:carol subject:"weekly report" in:receipts label:travel has:attachment is:unread is:starred before:2026-03-01 after:2026-01-15'),
    resolver,
  );
  assert.deepEqual(f, {
    operator: 'AND',
    conditions: [
      { from: 'ann@example.test' },
      { to: 'bob' },
      { cc: 'carol' },
      { subject: 'weekly report' },
      { hasAttachment: true },
      { inMailbox: 'mbReceipts' },
      { hasKeyword: '$label:travel' },
      { before: '2026-03-01T00:00:00.000Z' },
      { after: '2026-01-15T00:00:00.000Z' },
      { notKeyword: '$seen' },
      { hasKeyword: '$flagged' },
    ],
  });
});

test('search: quoted values, folder paths, labels with spaces and aliases', () => {
  assert.deepEqual(searchToFilter(parseSearch('folder:Clients/Acme'), resolver), { inMailbox: 'mbAcme' });
  assert.deepEqual(searchToFilter(parseSearch('tag:"work clients"'), resolver), { hasKeyword: '$label:work/clients' });
  assert.deepEqual(searchToFilter(parseSearch('"exact phrase here"'), resolver), { text: 'exact phrase here' });
  assert.deepEqual(searchToFilter(parseSearch('is:read'), resolver), { hasKeyword: '$seen' });
  assert.deepEqual(searchToFilter(parseSearch('is:flagged'), resolver), { hasKeyword: '$flagged' });
});

test('search: negation with a leading minus', () => {
  assert.deepEqual(searchToFilter(parseSearch('-newsletter'), resolver), { operator: 'NOT', conditions: [{ text: 'newsletter' }] });
  assert.deepEqual(searchToFilter(parseSearch('-has:attachment'), resolver), { hasAttachment: false });
  assert.deepEqual(searchToFilter(parseSearch('-is:unread'), resolver), { hasKeyword: '$seen' });
  assert.deepEqual(searchToFilter(parseSearch('-is:starred'), resolver), { notKeyword: '$flagged' });
  assert.deepEqual(searchToFilter(parseSearch('-from:ann'), resolver), { operator: 'NOT', conditions: [{ from: 'ann' }] });
  assert.deepEqual(searchToFilter(parseSearch('-subject:"weekly report"'), resolver), { operator: 'NOT', conditions: [{ subject: 'weekly report' }] });
  assert.deepEqual(searchToFilter(parseSearch('-in:receipts'), resolver), { operator: 'NOT', conditions: [{ inMailbox: 'mbReceipts' }] });
  assert.deepEqual(searchToFilter(parseSearch('-label:travel'), resolver), { notKeyword: '$label:travel' });
  assert.deepEqual(searchToFilter(parseSearch('-before:2026-03-01'), resolver), { after: '2026-03-01T00:00:00.000Z' });
  assert.deepEqual(searchToFilter(parseSearch('-after:2026-03-01'), resolver), { before: '2026-03-01T00:00:00.000Z' });
  assert.equal(isEmptySearch(parseSearch('-from:ann')), false);
});

test('search: text: searches the whole message, -text: excludes', () => {
  assert.deepEqual(searchToFilter(parseSearch('text:budget'), resolver), { text: 'budget' });
  assert.deepEqual(searchToFilter(parseSearch('text:"budget review"'), resolver), { text: 'budget review' });
  assert.deepEqual(searchToFilter(parseSearch('-text:draft'), resolver), { operator: 'NOT', conditions: [{ text: 'draft' }] });
});

test('search: unknown operators and odd tokens stay plain text', () => {
  assert.deepEqual(searchToFilter(parseSearch('foo:bar'), resolver), { text: 'foo:bar' });
  assert.deepEqual(searchToFilter(parseSearch('has:pdf'), resolver), { text: 'has:pdf' });
  assert.deepEqual(searchToFilter(parseSearch('http://example.test/x'), resolver), { text: 'http://example.test/x' });
  assert.deepEqual(searchToFilter(parseSearch('ratio 3:2'), resolver), { operator: 'AND', conditions: [{ text: 'ratio' }, { text: '3:2' }] });
});

test('search: bad dates and unknown folders or labels are clear errors', () => {
  assert.throws(() => parseSearch('before:2026-13-01'), SearchError);
  assert.throws(() => parseSearch('after:yesterday'), SearchError);
  assert.throws(() => searchToFilter(parseSearch('in:nowhere'), resolver), /no folder called "nowhere"/);
  assert.throws(() => searchToFilter(parseSearch('label:missing'), resolver), /no label called "missing"/);
});

test('search: very long input is cut, not crashed on', () => {
  const p = parseSearch('word '.repeat(1000));
  assert.ok(p.text.length <= 100);
});

// ---------------------------------------------------------------- keyboard map

test('keyboard: no two bindings share keys in the same scope, and no key hides a sequence', () => {
  assert.deepEqual(findDuplicates(), []);
  // The checker itself catches both kinds of clash.
  const clash = [...BINDINGS, { keys: 'E', action: 'other', label: 'x', scope: 'list', group: 'x' }];
  assert.ok(findDuplicates(clash).length > 0);
  const prefix = [...BINDINGS, { keys: 'g', action: 'other', label: 'x', scope: 'global', group: 'x' }];
  assert.ok(findDuplicates(prefix).length > 0);
});

test('keyboard: the shortcuts from the brief are all there', () => {
  const want: Record<string, string> = {
    j: 'next', k: 'prev', o: 'open', enter: 'open', u: 'back', escape: 'back', e: 'archive', '#': 'trash', l: 'label', v: 'move',
    r: 'reply', a: 'reply-all', f: 'forward', c: 'compose', '/': 'search', s: 'star', 'shift+u': 'unread', h: 'snooze', ';': 'snippets',
    'g i': 'go-inbox', 'g s': 'go-sent', 'g d': 'go-drafts', x: 'select', 'mod+enter': 'send', 'mod+z': 'undo', 'mod+k': 'palette', '?': 'help',
  };
  for (const [keys, action] of Object.entries(want)) {
    assert.ok(BINDINGS.some((b: { keys: string; action: string }) => normalizeKeys(b.keys) === normalizeKeys(keys) && b.action === action), `${keys} -> ${action}`);
  }
  assert.equal(lookup('g', 'list').pending, true);
  assert.equal(lookup('g i', 'list').binding.action, 'go-inbox');
  assert.equal(lookup('u', 'thread').binding.action, 'back');
  assert.equal(lookup('mod+enter', 'compose').binding.action, 'send');
  // Plain letters do nothing while composing (the compose window owns typing).
  assert.equal(lookup('e', 'compose').binding, undefined);
  assert.equal(eventStep({ key: 'U', shiftKey: true, metaKey: false, ctrlKey: false, altKey: false }, false), 'shift+u');
  assert.equal(eventStep({ key: 'k', shiftKey: false, metaKey: true, ctrlKey: false, altKey: false }, true), 'mod+k');
  assert.equal(eventStep({ key: '#', shiftKey: true, metaKey: false, ctrlKey: false, altKey: false }, false), '#');
});

// ---------------------------------------------------------------- offline queue

test('offline queue: a send is never queued', () => {
  const r = enqueue([], { kind: 'send', to: ['a@example.test'], subject: 'x', text: 'y' });
  assert.equal(r.queued, false);
  assert.deepEqual(r.queue, []);
  assert.match(r.reason, /not sent/);
});

test('offline queue: only safe actions queue; anything else is refused', () => {
  let q: unknown[] = [];
  for (const action of SAFE_ACTIONS) {
    const r = enqueue(q, { kind: 'action', action, threadIds: ['T1'] });
    assert.equal(r.queued, true, action);
    q = r.queue;
  }
  for (const action of ['trash', 'spam', 'move', 'snooze', 'mute', 'unsubscribe', 'send']) {
    const r = enqueue(q, { kind: 'action', action, threadIds: ['T1'] });
    assert.equal(r.queued, false, action);
  }
  assert.equal(q.length, SAFE_ACTIONS.length);
});

test('offline queue: replay never sends, even if storage was tampered with', () => {
  const stored = [
    { kind: 'action', action: 'archive', threadIds: ['T1'] },
    { kind: 'send', to: ['x@example.test'], subject: 's', text: 't' },
    { kind: 'action', action: 'send', threadIds: ['T2'] },
    { kind: 'action', action: 'trash', threadIds: ['T3'] },
    { kind: 'action', action: 'label_add', threadIds: ['T4'], label: 'travel' },
  ];
  const plan = replayPlan(stored);
  assert.deepEqual(plan.map((p: { action: string }) => p.action), ['archive', 'label_add']);
  for (const item of plan) {
    const r = requestFor(item);
    assert.equal(r.method, 'POST');
    assert.equal(r.path, '/api/mail/action');
    assert.ok(SAFE_ACTIONS.includes(r.body.action));
  }
  assert.throws(() => requestFor({ kind: 'send', to: ['x@example.test'] }));
  assert.throws(() => requestFor({ kind: 'action', action: 'trash', threadIds: ['T1'] }));
});

test('offline queue: the queue is capped', () => {
  let q: unknown[] = [];
  for (let i = 0; i < MAX_QUEUE + 25; i++) q = enqueue(q, { kind: 'action', action: 'read', threadIds: [`T${i}`] }).queue;
  assert.equal(q.length, MAX_QUEUE);
  assert.deepEqual((q[0] as { threadIds: string[] }).threadIds, ['T25']);
});

// ---------------------------------------------------------------- snippets

test('snippets: built-in variables fill from the recipient and from me', () => {
  const r = fillSnippet('Hi {first_name}, thanks! {my_name} <{my_email}> wrote to {email} ({name}, {last_name})', {
    recipient: { name: 'Ada Lovelace', email: 'ada@example.test' },
    me: { name: 'Owner Example', email: 'owner@example.test' },
  });
  assert.equal(r.text, 'Hi Ada, thanks! Owner Example <owner@example.test> wrote to ada@example.test (Ada Lovelace, Lovelace)');
  assert.deepEqual(r.missing, []);
});

test('snippets: custom variables use given values; missing ones are reported and left as typed', () => {
  assert.deepEqual(customVariables('See {Link} by {date} or {first_name}'), ['link', 'date']);
  const r = fillSnippet('See {link} by {date}, {first_name}', { values: { link: 'https://example.test/doc' }, recipient: { email: 'bo@example.test' } });
  assert.equal(r.text, 'See https://example.test/doc by {date}, Bo');
  assert.deepEqual(r.missing, ['date']);
});

test('snippets: the ; menu matches shortcut first, then name', () => {
  const list = [
    { name: 'Thanks', shortcut: 'ty', body: 'Thank you!' },
    { name: 'Meeting times', shortcut: 'mt', body: 'How about…' },
    { name: 'Typo fix', shortcut: 'typo', body: 'Sorry' },
  ];
  assert.deepEqual(matchSnippets(list, 'ty').map((s: { name: string }) => s.name), ['Thanks', 'Typo fix']);
  assert.deepEqual(matchSnippets(list, 'meet').map((s: { name: string }) => s.name), ['Meeting times']);
  assert.equal(matchSnippets(list, '').length, 3);
});

// ---------------------------------------------------------------- HTML sanitizer

const HOSTILE = [
  '<p onclick="steal()" onmouseover=\'x()\'>Hello <b>there</b><script>alert(1)</script></p>',
  '<a href="javascript:alert(1)">a</a><a href="JaVa&#x53;cript:alert(2)">b</a><a href=" java\tscript:alert(3)">c</a><a href="vbscript:x">d</a><a href="data:text/html,<script>x</script>">e</a>',
  '<a href="https://ok.example/path">ok</a><a href="mailto:hi@example.test">mail</a>',
  '<img src="https://tracker.example/p.gif" width="1" height="1"><img src="http://tracker.example/q.gif">',
  '<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="><img src="data:image/png;base64,iVBORw0KGgo=">',
  '<iframe src="https://evil.example"></iframe><object data="x"></object><embed src="y"><form action="https://evil.example"><input name="p"></form>',
  '<svg onload="x()"><script>y()</script></svg><math><mi xlink:href="javascript:z()">m</mi></math>',
  '<div style="background:url(https://tracker.example/bg.png);color:red;behavior:url(x.htc)">styled</div>',
  '<style>@import url(https://tracker.example/s.css); body{background:url("https://tracker.example/b.png")}</style>',
  '<meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/"><link rel="stylesheet" href="https://tracker.example/l.css">',
  '<table background="https://tracker.example/t.png"><tr><td>cell</td></tr></table>',
].join('\n');

test('sanitizer: scripts, event handlers and dangerous elements are removed', () => {
  const { html } = sanitizeEmailHtml(HOSTILE);
  assert.ok(!/<script/i.test(html), 'no script element');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'no on* handler');
  for (const tag of ['iframe', 'object', 'embed', 'form', 'input', 'svg', 'math', 'meta', 'base', 'link']) assert.ok(!new RegExp(`<${tag}\\b`, 'i').test(html), `no <${tag}>`);
  assert.ok(!/alert\(|steal\(|y\(\)/.test(html), 'script bodies are dropped too');
  assert.ok(html.includes('Hello <b>there</b>'), 'normal content stays');
  assert.ok(html.includes('<td>cell</td>'));
});

test('sanitizer: only http, https and mailto links survive, and they open safely', () => {
  const { html } = sanitizeEmailHtml(HOSTILE);
  assert.ok(!/javascript:|vbscript:|data:text/i.test(html), 'no script links');
  assert.match(html, /<a href="https:\/\/ok\.example\/path" target="_blank" rel="noopener noreferrer">ok<\/a>/);
  assert.match(html, /<a href="mailto:hi@example\.test" target="_blank" rel="noopener noreferrer">mail<\/a>/);
  assert.equal(safeLinkHref('JAVASCRIPT:alert(1)'), null);
  assert.equal(safeLinkHref('java&#x0A;script:alert(1)'), null);
});

test('sanitizer: remote images and remote CSS are blocked by default and counted', () => {
  const res = sanitizeEmailHtml(HOSTILE);
  // Two <img> tags and one table background= attribute.
  assert.equal(res.blockedImages, 3);
  assert.ok(!/tracker\.example/.test(res.html), 'nothing from the tracker host is left');
  assert.ok(!/data:image\/svg/i.test(res.html), 'SVG data images are dropped');
  assert.match(res.html, /src="data:image\/png;base64,iVBORw0KGgo="/);
  // With "show images" the remote images load, still without a referrer.
  const shown = sanitizeEmailHtml(HOSTILE, { allowRemote: true });
  assert.equal(shown.blockedImages, 0);
  assert.match(shown.html, /<img src="https:\/\/tracker\.example\/p\.gif"[^>]*referrerpolicy="no-referrer"/);
  assert.ok(!/<script/i.test(shown.html));
});

test('sanitizer: cid: images map to the email’s own attachment; quotes collapse', () => {
  const res = sanitizeEmailHtml('<p>Logo <img src="cid:logo@x"></p><blockquote>earlier mail</blockquote>', {
    resolveCid: (cid) => (cid === 'logo@x' ? '/api/mail/blob/E1/B1?inline=1' : null),
  });
  assert.match(res.html, /<img src="\/api\/mail\/blob\/E1\/B1\?inline=1"/);
  assert.match(res.html, /<details class="ub-quote"><summary>Show quoted text<\/summary><blockquote>earlier mail<\/blockquote><\/details>/);
});

test('sanitizer: the body document and its CSP allow no scripts and run sandboxed', () => {
  for (const remote of [false, true]) {
    const csp = mailBodyCsp(remote);
    assert.match(csp, /script-src 'none'/);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /form-action 'none'/);
    assert.match(csp, /\bsandbox\b/);
    assert.ok(!/allow-scripts/.test(csp));
    assert.equal(/img-src[^;]*https:/.test(csp), remote);
  }
  const doc = mailBodyDocument('<p>x</p>', 3);
  assert.match(doc, /data-blocked-images="3"/);
  assert.match(doc, /<meta name="referrer" content="no-referrer">/);
  assert.ok(!/<script/i.test(doc));
});

// ---------------------------------------------------------------- Instant Intro + Quick Quote

const ME = [{ id: 'id1', name: 'Owner Example', email: 'owner@example.test', replyTo: [], bcc: [], isDefault: true }];
function source(over: Partial<ComposeSource> = {}): ComposeSource {
  return {
    id: 'M1',
    threadId: 'T1',
    messageId: ['<m1@example.test>'],
    references: [],
    from: [{ name: 'Ivy Introducer', email: 'ivy@example.test' }],
    to: [{ name: 'Owner Example', email: 'owner@example.test' }, { name: 'Neil New', email: 'neil@example.test' }],
    cc: [{ email: 'cara@example.test' }],
    subject: 'Intro: Owner <> Neil',
    sentAt: '2026-01-02T10:00:00Z',
    receivedAt: '2026-01-02T10:00:00Z',
    text: 'Owner, meet Neil. Neil, meet Owner.\nYou two should talk about the launch.',
    attachments: [],
    ...over,
  };
}

test('instant intro: the introducer moves to Bcc, everyone else stays, and a thanks line is added', () => {
  const d = composeDefaults('intro', source(), ME, { signature: 'Owner' });
  assert.deepEqual(d.bcc, ['ivy@example.test']);
  assert.ok(!d.to.includes('ivy@example.test') && !d.cc.includes('ivy@example.test'));
  assert.deepEqual([...d.to].sort(), ['cara@example.test', 'neil@example.test']);
  assert.ok(!d.to.includes('owner@example.test'), 'never to myself');
  assert.match(d.text, /^Thanks Ivy, moving you to Bcc\./);
  assert.match(d.text, /\n-- \nOwner/);
  assert.match(d.subject, /^Re: Intro/);
  assert.deepEqual(d.inReplyTo, ['<m1@example.test>']);
});

test('instant intro: refuses when there is nobody to introduce or I sent it', () => {
  assert.throws(() => composeDefaults('intro', source({ to: [{ email: 'owner@example.test' }], cc: [] }), ME), ComposeError);
  assert.throws(() => composeDefaults('intro', source({ from: [{ email: 'owner@example.test' }] }), ME), ComposeError);
});

test('quick quote: the reply quotes only the selected text', () => {
  const src = source({ text: 'First paragraph about pricing.\n\nSecond paragraph about the launch date.\n\nThird paragraph.' });
  const d = composeDefaults('reply', src, ME, { quote: 'Second paragraph about the launch date.' });
  assert.match(d.text, /> Second paragraph about the launch date\./);
  assert.ok(!d.text.includes('First paragraph'), 'nothing outside the selection');
  assert.ok(!d.text.includes('Third paragraph'));
  assert.deepEqual(d.to, ['ivy@example.test']);
  // Without a selection the whole message is quoted.
  const full = replyQuote(src, null);
  assert.ok(full.includes('> First paragraph') && full.includes('> Third paragraph'));
  const sel = replyQuote(src, '  launch date  ');
  assert.ok(sel.includes('> launch date') && !sel.includes('pricing'));
});
