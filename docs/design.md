# Design guide

How the dashboard looks and how to build with it. It is plain HTML, CSS and JavaScript in
`src/dashboard/static/`: no build step, no packages.

The idea: mail is the content, everything else stays quiet. White space instead of boxes, plain text
instead of buttons, one accent colour, and a keyboard shortcut for everything.

| File | What it holds |
| --- | --- |
| `tokens.css` | Colours, type, space, radius, shadow, motion. Light and dark. Loaded first. |
| `app.css` | Base elements, the shell, and every shared class below |
| `theme.js` | Light, dark or system theme. Loaded in `<head>` so nothing flashes. |
| `picker.js` | The command palette and every picker: `openPicker()`, `keyCaps()` |
| `inbox.css`, `calendar.css` | Only what those pages need. Start with `app.css`. |

A new file in `static/` also goes in the list in `sw.js`, with a new cache name.

## Tokens

The comment at the top of `tokens.css` lists all of them. The ones you need most:

| Use | Token |
| --- | --- |
| Page, card, well, dialog | `--bg` `--surface` `--surface-2` `--raised` |
| Text: normal, secondary, faint | `--text` `--muted` `--faint` |
| Icons and dots only, never text | `--decor` |
| Hairline, input border, calendar gridlines | `--line` `--line-strong` `--line-faint` |
| Filled button and the text on it | `--accent` `--accent-text` |
| Accent-coloured text, tint | `--accent-ink` `--accent-soft` |
| Selected tab or row | `--select` `--select-soft` |
| Status | `--ok` `--warn` `--bad`, each with `-soft` |
| Text size | `--fs-small` `--fs-ui` `--fs-body` `--fs-read` `--fs-tab` `--fs-title` `--fs-page` |
| Weight | `--w-body` 460, `--w-medium` 540, `--w-strong` 600 |
| Space | `--s-1` 4 px to `--s-8` 64 px |
| Radius | `--r-xs` pills, `--r-md` buttons, `--r-lg` cards, `--r-xl` dialogs |

Each colour holds both themes: `light-dark(light, dark)`. Use the token and dark mode works by
itself. If you need a new colour, add a token; don't write a hex value or `prefers-color-scheme` in
another file.

## Classes

- **Page:** `.page` (centred column, the router adds it), `.page-head`, `.grid-2`, `.stack`, `.row`
- **Settings page:** `.page.settings` (760 px column, display title), `.group` + `.group-head` (hairline-
  separated section, no box), `.set-row` with `.set-text` and `.set-control` (label left, control right),
  `.rows` (borderless list rows), `.inline-form` (a field and a button on one line)
- **Surface:** `.card`, `.card-head`, `.banner` + `.ok` `.warn` `.bad`, `.empty`, `.skeleton`, `.savebar`
- **Button:** `.btn` + `.primary` `.ghost` `.danger` `.small`; `.icon-btn`; `.linklike`; `.tip` with
  `data-tip="Text"` for a tooltip
- **Form:** `.field`, `.form-grid`, `.hint`, `.error-text`, `.check`, `.choice-group` + `.choice`,
  `.switch`, `.toggle-row`, `select.quiet`
- **List:** `.list` + `.item` (`.item-top`, `.item-title`, `.item-sub`, `.item-time`), `.kv` (name and
  value pairs), `.table-wrap` + `table`
- **Small things:** `.pill` + status, `.chip`, `.label-pill` (set `--tint`), `.dot`, `kbd` in `.keys`
- **Text:** `.muted`, `.small`, `.sr-only`
- **Shell:** `.topbar`, `#topbar-slot`, `.drawer`, `.nav`, `.nav-title`, `.nav-list`

## Patterns

All examples use `h(tag, props, ...children)` from `app.js`. Inline styles are blocked by the
content security policy, so use classes.

### A page

```js
async function pageThings(root) {
  const data = await api('GET', '/api/things');
  root.append(
    pageHead('Things', 'One plain sentence about this page.', h('button', { class: 'btn primary', type: 'button', text: 'New thing' })),
    h('section', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', { text: 'Your things' })), list(data)),
  );
}
```

Add it to `PAGES` in `app.js` (it then shows up in Ctrl+K) and as a link in the drawer in
`app.html`. `pageHead` makes the `h1` the router moves focus to. Return `{ update, cleanup }` when
the page changes in place or has timers to stop.

A page that needs its own controls in the top bar puts them in `shell.bar`, and lists for the drawer
in `shell.drawer`, and removes both in `cleanup`. See the end of `mountInbox` in `inbox.js`.

### A settings page

Add the `settings` class to the page root (`root.classList.add('settings')`). The title comes from
`pageHead` and grows into the display style; each section is a `.group`, not a card.

```js
h('section', { class: 'group', 'aria-labelledby': 'set-thing' },
  h('div', { class: 'group-head' }, h('h2', { id: 'set-thing', text: 'Thing' }), pill('ok', 'On')),
  h('div', { class: 'set-row' },
    h('div', { class: 'set-text' }, h('span', { class: 'label', text: 'Do the thing' }), h('p', { class: 'hint', text: 'What it does.' })),
    h('div', { class: 'set-control' }, button)),
)
```

A settings page is one column and one primary button ("Save …"). Lists inside use `.list` + `.item`
or `.rows`; editor rows lose their boxes and are separated by hairlines.

### A list

```js
h('div', { class: 'list' }, items.map((it) =>
  h('div', { class: 'item' },
    h('div', { class: 'item-top' }, h('span', { class: 'item-title', text: it.name }), h('span', { class: 'item-time', text: when(it.at) })),
    h('div', { class: 'item-sub', text: it.note }))));
```

No items: `h('div', { class: 'empty', text: 'Nothing yet. New things show up here.' })`.
Mail rows (`.ib-row`) are 40 px, one line, without dividing lines: sender, labels, subject, preview,
date. Actions take the place of the date on hover, and each also has a key.

### A dialog

For yes or no: `if (await confirmDialog('Delete this?', 'What happens next.', 'Delete'))`.

To choose from a list, use the picker:

```js
openPicker({ h, isMac, title: 'Move to', items: [{ title: 'Archive', hint: 'Folder', keys: 'e', run: archive }] });
```

For anything else use a native `<dialog>` with `showModal()`: it keeps focus inside, and Escape
closes it. Label it (`aria-labelledby`), end with a `.row` of buttons, primary last, and give focus
back to the button that opened it.

### Messages

`toast('Saved.')` for things that worked, `toast(message, 'bad')` for errors. Anything that can be
undone gets an Undo button. A problem that stays on the page is a `.banner`.

## Do

- One `.btn.primary` per view. The rest are `.btn` or `.btn.ghost`.
- Leave space before you add a line, and a line before you add a box.
- Give every icon button an `aria-label`, and a `.tip` when the icon is not obvious.
- Check light, dark, 1440 px and 390 px. Text needs a contrast of 4.5:1, touch targets 40 px.
- Keep the keyboard working: visible focus, Escape closes, focus goes back where it came from.
- Write short, plain labels: "Send later", not "Schedule message delivery".

## Don't

- No pill-shaped buttons, gradients or coloured panels. The sky (`--sky`) belongs to an empty inbox
  and the sign-in page.
- No bold black for emphasis: `--w-medium` is enough.
- No animation except on hover and focus and when something opens, 120 to 160 ms.
- No dividing lines between mail rows, and no second accent colour.
- No pure black or white backgrounds in the dark theme. A nearer surface is lighter.
- Don't change the envelope mark, its green, or "Less email. More human."

## Restyle an existing page

1. Take screenshots first: light, dark, 1440 px and 390 px
   (`node scripts/dev/inbox-fake.ts --port 18090`).
2. Remove cards that hold one thing. A heading and space often do the same job.
3. Use the classes above and delete the page's own rules that repeat them.
4. Replace fixed colours, sizes and radii with tokens.
5. Move rare actions into `.btn.ghost`, or into the command palette.
6. Keep ids, labels, roles and shortcuts. Tests check some of them.
7. Compare with the first screenshots, then run `node --test`.
