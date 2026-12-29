// Inbox settings: split tabs, undo send, signature, snooze, read status, scheduled sends,
// snippets, label colours, image senders, muted conversations and the keyboard shortcuts.

import { BINDINGS, displayKeys } from './inbox-keys.js';
import { nodes } from './inbox-dom.js';
import { BUILTIN_VARIABLES } from './inbox-snippets.js';
import { forgetCalendarBoot } from './calendar-ui.js';

const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');
const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const fullDate = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : fullFmt.format(d);
};

export async function mountMailSettings(root, params, ui) {
  const { h, api, toast, busy, field, textInput, switchControl, pageHead, banner } = ui;
  const [settings, boot] = await Promise.all([
    api('GET', '/api/settings'),
    api('GET', '/api/mail/bootstrap').catch((err) => ({ unavailable: err.message })),
  ]);
  const raw = (settings.sections && settings.sections.inbox) || {};
  const rawSnooze = (settings.sections && settings.sections.snooze) || {};
  const mailOk = !boot.unavailable;

  async function save(sections, button, okText) {
    await busy(button, async () => {
      try {
        await api('POST', '/api/settings', { sections });
        toast(okText || 'Saved.');
      } catch (err) {
        const extra = err.data && Array.isArray(err.data.errors) && err.data.errors.length ? ` ${err.data.errors.join(' ')}` : '';
        toast(`${err.message}${extra}`, 'bad');
      }
    });
  }
  const card = (id, title, intro, ...kids) =>
    h(
      'section',
      { class: 'group', id: `ms-${id}`, 'aria-labelledby': `ms-${id}-h` },
      h('div', { class: 'group-head' }, h('div', null, h('h2', { id: `ms-${id}-h`, text: title }), intro ? h('p', { text: intro }) : null)),
      ...kids,
    );

  // ---------- split tabs ----------
  const tabsCard = (() => {
    const custom = Array.isArray(raw.splitTabs);
    let rows = custom
      ? raw.splitTabs.map((t) => ({ name: t.name || '', type: t.type || 'folder', folder: Array.isArray(t.folder) ? t.folder.join('/') : t.folder || '', label: t.label || '' }))
      : (boot.tabs || []).map((t) => ({ name: t.name, type: t.type, folder: Array.isArray(t.folder) ? t.folder.join('/') : t.folder || '', label: t.label || '' }));
    if (rows.length === 0) rows = [{ name: 'Inbox', type: 'other', folder: '', label: '' }];
    const mode = h(
      'fieldset',
      { class: 'choice-group' },
      h('legend', { text: 'Tabs' }),
      h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'ms-tabmode', value: 'auto', checked: !custom, onchange: () => draw() }), h('span', { text: 'Automatic: Important and Other (when priority sorting is on), plus each folder that filing copies mail into' })),
      h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'ms-tabmode', value: 'custom', checked: custom, onchange: () => draw() }), h('span', { text: 'Choose my own tabs' })),
    );
    const editor = h('div', { class: 'stack' });
    const folders = (boot.mailboxes || []).filter((m) => !['drafts', 'sent', 'trash', 'junk'].includes(m.role)).map((m) => m.path);
    const labels = boot.labels || [];
    const isCustom = () => mode.querySelector('input[value="custom"]').checked;
    function draw() {
      editor.hidden = !isCustom();
      editor.replaceChildren(
        ...rows.map((r, i) => {
          const name = textInput({ value: r.name, 'aria-label': `Tab ${i + 1} name`, maxlength: 40, oninput: (e) => (r.name = e.target.value) });
          const type = h(
            'select',
            { 'aria-label': `Tab ${i + 1} shows`, onchange: (e) => { r.type = e.target.value; draw(); } },
            [['important', 'Important mail'], ['other', 'Everything else in the Inbox'], ['folder', 'A folder'], ['label', 'A label']].map(([v, t]) => h('option', { value: v, text: t, selected: r.type === v })),
          );
          let target = null;
          if (r.type === 'folder') {
            target = folders.length
              ? h('select', { 'aria-label': `Tab ${i + 1} folder`, onchange: (e) => (r.folder = e.target.value) }, h('option', { value: '', text: 'Pick a folder…' }), folders.map((f) => h('option', { value: f, text: f, selected: r.folder === f })))
              : textInput({ value: r.folder, 'aria-label': `Tab ${i + 1} folder path`, placeholder: 'Folder/Path', oninput: (e) => (r.folder = e.target.value) });
          } else if (r.type === 'label') {
            target = h('select', { 'aria-label': `Tab ${i + 1} label`, onchange: (e) => (r.label = e.target.value) }, h('option', { value: '', text: 'Pick a label…' }), labels.map((l) => h('option', { value: l.id, text: l.name, selected: r.label === l.id })));
          }
          return h(
            'div',
            { class: 'row' },
            name,
            type,
            target,
            h('button', { type: 'button', class: 'btn ghost small', text: 'Up', disabled: i === 0, 'aria-label': `Move tab ${i + 1} up`, onclick: () => { [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]]; draw(); } }),
            h('button', { type: 'button', class: 'btn ghost small', text: 'Remove', 'aria-label': `Remove tab ${i + 1}`, disabled: rows.length === 1, onclick: () => { rows.splice(i, 1); draw(); } }),
          );
        }),
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn small', text: 'Add a tab', disabled: rows.length >= 12, onclick: () => { rows.push({ name: '', type: 'folder', folder: '', label: '' }); draw(); } })),
      );
    }
    draw();
    const saveBtn = h('button', {
      type: 'button',
      class: 'btn primary',
      text: 'Save tabs',
      onclick: (e) => {
        let value = 'auto';
        if (isCustom()) {
          value = rows.map((r) => {
            const t = { name: r.name.trim(), type: r.type };
            if (r.type === 'folder') t.folder = r.folder.split('/').map((p) => p.trim()).filter(Boolean);
            if (r.type === 'label') t.label = r.label;
            return t;
          });
        }
        void save({ inbox: { splitTabs: value } }, e.currentTarget, 'Tabs saved.');
      },
    });
    return card('tabs', 'Split inbox tabs', 'The tabs across the top of the Inbox. "Everything else" shows Inbox mail that no other tab shows.', mode, editor, h('div', { class: 'row' }, saveBtn));
  })();

  // ---------- sending ----------
  const sendingCard = (() => {
    const undo = field({ label: 'Undo send (seconds)', hint: 'How long a sent message waits so you can still undo it. 0 sends at once; up to 120.', input: h('input', { type: 'number', min: 0, max: 120, step: 1, inputmode: 'numeric', value: String(raw.undoSendSeconds ?? 10) }) });
    const sig = field({ label: 'Signature', hint: 'Plain text, added below new messages and replies. Leave empty for none.', input: h('textarea', { rows: 4, maxlength: 2000, text: raw.signature || '' }) });
    const btn = h('button', {
      type: 'button',
      class: 'btn primary',
      text: 'Save',
      onclick: (e) => {
        const n = Number(undo.input.value);
        if (!Number.isInteger(n) || n < 0 || n > 120) {
          undo.setError('Use a whole number from 0 to 120.');
          undo.input.focus();
          return;
        }
        undo.setError('');
        void save({ inbox: { undoSendSeconds: n, signature: sig.input.value } }, e.currentTarget);
      },
    });
    return card('sending', 'Sending', null, undo, sig, h('div', { class: 'row' }, btn));
  })();

  // ---------- snooze ----------
  const snoozeCard = (() => {
    let enabled = rawSnooze.enabled === true;
    const btn = h('button', { type: 'button', class: 'btn primary', text: 'Save', onclick: (e) => void save({ snooze: { enabled } }, e.currentTarget) });
    return card(
      'snooze',
      'Snooze',
      'Snoozed mail moves to a "Snoozed" folder and comes back to the Inbox at the chosen time. It comes back only while the worker is running.',
      switchControl('Allow snoozing', enabled, (v) => (enabled = v), 'Uses the snooze times from your settings: later today, tomorrow, the weekend, next week, or a time you pick.'),
      h('div', { class: 'row' }, btn),
    );
  })();

  // ---------- AI ----------
  const aiCard = (() => {
    const a = raw.ai || {};
    let autocomplete = a.autocomplete === true;
    const instructions = field({
      label: 'Your instructions for Write with AI',
      hint: 'Optional. For example: "Keep it short. Sign off with Best, Sam." Added on top of the style learned from your sent mail.',
      input: h('textarea', { rows: 3, maxlength: 2000, text: a.customInstructions || '' }),
    });
    const model = field({
      label: 'Transcription model',
      hint: 'Optional, e.g. whisper-1. When set, Write with Voice records in the browser and sends the audio to your AI endpoint (/audio/transcriptions) to turn it into text. Leave empty to use the browser’s own speech recognition where there is one: in Chrome and Edge that audio goes to the browser maker’s speech service.',
      input: textInput({ value: a.transcriptionModel || '', autocomplete: 'off', spellcheck: 'false', placeholder: 'whisper-1' }),
    });
    const btn = h('button', {
      type: 'button',
      class: 'btn primary',
      text: 'Save',
      onclick: (e) => {
        const m = model.input.value.trim();
        if (/\s/.test(m)) {
          model.setError('A model name has no spaces.');
          model.input.focus();
          return;
        }
        model.setError('');
        void save({ inbox: { ai: { customInstructions: instructions.input.value, autocomplete, transcriptionModel: m } } }, e.currentTarget, 'AI settings saved.');
      },
    });
    const styleOut = h('pre', { class: 'ai-style', hidden: true });
    const styleBtn = h('button', {
      type: 'button',
      class: 'btn',
      text: 'Learn my style again from sent mail',
      onclick: (e) =>
        void busy(e.currentTarget, async () => {
          try {
            const res = await api('POST', '/api/mail/ai/style', { refresh: true });
            styleOut.hidden = false;
            styleOut.textContent = res.guide ? `${res.guide}\n\n(from ${res.samples} sent messages)` : 'No sent mail to learn from yet.';
          } catch (err) {
            toast(err.message, 'bad');
          }
        }),
    });
    return card(
      'ai',
      'AI',
      'Write with AI, Instant Reply, summaries and Ask AI use the AI model set up for the agent. Email text is sent to that model; nothing is sent as mail unless you send it.',
      instructions,
      switchControl('Suggest the next words while I type', autocomplete, (v) => (autocomplete = v), 'Grey suggestion text in compose. Tab accepts, Escape dismisses. Each pause sends the text before the cursor to the AI.'),
      model,
      h('div', { class: 'row' }, btn),
      h('h3', { text: 'Your writing style' }),
      h('p', { class: 'muted', text: 'Write with AI learns how you write from a sample of your recent sent mail and keeps it until you refresh it.' }),
      h('div', { class: 'row' }, mailOk ? styleBtn : null),
      styleOut,
    );
  })();

  // ---------- read status ----------
  const readCard = (() => {
    const tr = raw.tracking || {};
    let receipts = raw.readReceipts === true;
    let tracking = tr.enabled === true;
    const url = field({ label: 'Public https address of this dashboard', hint: 'Needed for open tracking, because the recipient’s mail program has to fetch the image from it. Example: https://mail.example.com', input: textInput({ value: tr.publicBaseUrl || '', type: 'url', inputmode: 'url', placeholder: 'https://mail.example.com', autocomplete: 'off' }) });
    const btn = h('button', {
      type: 'button',
      class: 'btn primary',
      text: 'Save',
      onclick: (e) => {
        const base = url.input.value.trim();
        if (tracking && !/^https:\/\//i.test(base)) {
          url.setError('Open tracking needs an address that starts with https://');
          url.input.focus();
          return;
        }
        url.setError('');
        void save({ inbox: { readReceipts: receipts, tracking: { enabled: tracking, publicBaseUrl: base } } }, e.currentTarget);
      },
    });
    const list = h('div', { class: 'stack', 'aria-live': 'polite' });
    async function loadStatus() {
      if (!mailOk) return;
      try {
        const [rs, op] = await Promise.all([api('GET', '/api/mail/read-status'), api('GET', '/api/mail/opens')]);
        list.replaceChildren(
          h('h3', { text: 'Messages you asked about' }),
          rs.messages.length
            ? h('div', { class: 'table-wrap' }, h('table', null, h('thead', null, h('tr', null, ['Subject', 'To', 'Read receipt', 'Opens'].map((t) => h('th', { scope: 'col', text: t })))), h('tbody', null, rs.messages.map((m) => h('tr', null, h('td', { class: 'clip', text: m.subject || '(no subject)' }), h('td', { class: 'clip', text: m.to }), h('td', { text: m.receiptRequested ? (m.readAt ? `Read ${fullDate(m.readAt)}` : 'No receipt yet') : '—' }), h('td', { text: m.tracked ? (m.opens.length ? `${m.opens.length}, last ${fullDate(m.opens[0])}` : 'Not opened yet') : '—' }))))))
            : h('p', { class: 'hint', text: 'None yet. Tick "Read receipt" or "Track opens" when you send a message.' }),
          h('h3', { text: 'Recent opens' }),
          op.opens.length ? h('ul', null, op.opens.slice(0, 30).map((o) => h('li', null, h('strong', { text: o.subject || '(no subject)' }), ` to ${o.to || '?'}, ${fullDate(o.at)}`))) : h('p', { class: 'hint', text: 'No opens recorded.' }),
        );
      } catch (err) {
        list.replaceChildren(banner('bad', 'Read status could not be loaded.', err.message));
      }
    }
    void loadStatus();
    return card(
      'read-status',
      'Read status',
      'Both are off by default. Each one tells you something about the people you write to, so think about whether they would expect it.',
      switchControl('Offer read receipts', receipts, (v) => (receipts = v), 'Adds a "Read receipt" box to the compose window. A receipt asks the recipient’s mail program to tell you when the message is opened. Many programs ask the recipient first or ignore it, so no receipt does not mean unread.'),
      switchControl('Offer open tracking (tracking pixel)', tracking, (v) => (tracking = v), 'Adds a "Track opens" box. A tracked message carries a tiny invisible image with a random code; when the recipient’s mail program loads it, this server records the time. The recipient is not asked. Image proxies (Gmail, Apple Mail Privacy Protection) can record opens that did not happen or hide real ones. Nothing else about the reader is stored.'),
      url,
      h('div', { class: 'row' }, btn),
      list,
    );
  })();

  // ---------- scheduled sends ----------
  const scheduledCard = (() => {
    const body = h('div', { class: 'stack' });
    async function load() {
      if (!mailOk) return body.replaceChildren(h('p', { class: 'muted', text: boot.unavailable }));
      try {
        const res = await api('GET', '/api/mail/scheduled');
        const upcoming = res.sends.filter((s) => s.sendAt && Date.parse(s.sendAt) > Date.now() && s.status !== 'canceled');
        body.replaceChildren(
          upcoming.length
            ? h('ul', { class: 'stack' }, upcoming.map((s) =>
                h(
                  'li',
                  { class: 'row' },
                  h('span', { class: 'grow' }, h('strong', { text: s.subject || '(no subject)' }), ` to ${s.to.join(', ')}, ${fullDate(s.sendAt)} `, h('span', { class: 'muted small', text: `(held by ${s.heldBy})` })),
                  h('button', {
                    type: 'button',
                    class: 'btn small danger',
                    text: 'Cancel',
                    'aria-label': `Cancel the scheduled send "${s.subject || 'no subject'}"`,
                    onclick: (e) =>
                      busy(e.currentTarget, async () => {
                        try {
                          await api('POST', `/api/mail/sends/${encodeURIComponent(s.sendId)}/cancel`, {});
                          toast('Scheduled send cancelled.');
                          await load();
                        } catch (err) {
                          toast(err.message, 'bad');
                        }
                      }),
                  }),
                ),
              ))
            : h('p', { class: 'hint', text: 'Nothing scheduled. Use "Send later" in the compose window.' }),
        );
      } catch (err) {
        body.replaceChildren(banner('bad', 'Scheduled sends could not be loaded.', err.message));
      }
    }
    void load();
    return card('scheduled', 'Scheduled sends', 'Messages waiting to go out later. The mail server holds them when it can; otherwise Unburdened does, and sends them even after a restart.', body);
  })();

  // ---------- snippets ----------
  const snippetsCard = (() => {
    const list = h('div', { class: 'stack' });
    let snippets = (boot.snippets || []).slice();
    let editing = null;
    const name = field({ label: 'Name', input: textInput({ maxlength: 80 }) });
    const shortcut = field({ label: 'Shortcut (optional)', hint: 'Type ; and this word in a message to insert the snippet, e.g. ;thanks', input: textInput({ maxlength: 30, pattern: '[a-z0-9-]*' }) });
    const subject = field({ label: 'Subject (optional)', hint: 'Used when the message has no subject yet.', input: textInput({ maxlength: 200 }) });
    const bodyF = field({ label: 'Text', hint: `Variables: ${BUILTIN_VARIABLES.map((v) => `{${v}}`).join(' ')}. Any other {word} is asked for when you insert it.`, input: h('textarea', { rows: 5, maxlength: 20000 }) });
    const formTitle = h('h3', { text: 'New snippet' });
    const cancelEdit = h('button', { type: 'button', class: 'btn ghost', text: 'Cancel edit', hidden: true, onclick: () => setForm(null) });
    function setForm(s) {
      editing = s;
      formTitle.textContent = s ? `Edit “${s.name}”` : 'New snippet';
      name.input.value = s ? s.name : '';
      shortcut.input.value = s ? s.shortcut : '';
      subject.input.value = s ? s.subject : '';
      bodyF.input.value = s ? s.body : '';
      cancelEdit.hidden = !s;
      saveBtn.textContent = s ? 'Save snippet' : 'Add snippet';
    }
    const saveBtn = h('button', {
      type: 'button',
      class: 'btn primary',
      text: 'Add snippet',
      onclick: (e) =>
        busy(e.currentTarget, async () => {
          const input = { name: name.input.value.trim(), shortcut: shortcut.input.value.trim().toLowerCase(), subject: subject.input.value, body: bodyF.input.value };
          name.setError(input.name ? '' : 'Give the snippet a name.');
          bodyF.setError(input.body.trim() ? '' : 'Write the snippet text.');
          shortcut.setError(/^[a-z0-9-]*$/.test(input.shortcut) ? '' : 'Use only a-z, 0-9 and hyphens.');
          if (!input.name || !input.body.trim() || !/^[a-z0-9-]*$/.test(input.shortcut)) return;
          try {
            const res = editing ? await api('POST', `/api/mail/snippets/${editing.id}`, input) : await api('POST', '/api/mail/snippets', input);
            snippets = editing ? snippets.map((s) => (s.id === res.snippet.id ? res.snippet : s)) : [...snippets, res.snippet];
            toast(editing ? 'Snippet saved.' : 'Snippet added.');
            setForm(null);
            draw();
          } catch (err) {
            toast(err.message, 'bad');
          }
        }),
    });
    function draw() {
      list.replaceChildren(
        snippets.length
          ? h('ul', { class: 'stack' }, snippets.map((s) =>
              h(
                'li',
                { class: 'row' },
                h('span', { class: 'grow' }, h('strong', { text: s.name }), s.shortcut ? h('code', { text: ` ;${s.shortcut}` }) : null, h('span', { class: 'muted small', text: ` ${s.body.slice(0, 80)}${s.body.length > 80 ? '…' : ''}` })),
                h('button', { type: 'button', class: 'btn small', text: 'Edit', 'aria-label': `Edit ${s.name}`, onclick: () => { setForm(s); name.input.focus(); } }),
                h('button', {
                  type: 'button',
                  class: 'btn small danger',
                  text: 'Delete',
                  'aria-label': `Delete ${s.name}`,
                  onclick: async (e) => {
                    if (!(await ui.confirmDialog(`Delete the snippet “${s.name}”?`, 'This cannot be undone.', 'Delete'))) return;
                    await busy(e.currentTarget, async () => {
                      try {
                        await api('POST', `/api/mail/snippets/${s.id}/delete`, {});
                        snippets = snippets.filter((x) => x.id !== s.id);
                        if (editing && editing.id === s.id) setForm(null);
                        toast('Snippet deleted.');
                        draw();
                      } catch (err) {
                        toast(err.message, 'bad');
                      }
                    });
                  },
                }),
              ),
            ))
          : h('p', { class: 'hint', text: 'No snippets yet.' }),
      );
    }
    draw();
    if (!mailOk) return card('snippets', 'Snippets', boot.unavailable);
    return card('snippets', 'Snippets', 'Reusable text. Insert one with ; in a message, or from the command palette (Ctrl/⌘ K).', list, formTitle, name, shortcut, subject, bodyF, h('div', { class: 'row' }, saveBtn, cancelEdit));
  })();

  // ---------- label colours ----------
  const colorsCard = (() => {
    const labels = boot.labels || [];
    if (!labels.length) return card('labels', 'Label colours', mailOk ? 'No labels yet.' : boot.unavailable);
    return card(
      'labels',
      'Label colours',
      'The dot shown next to each label in the list.',
      h('ul', { class: 'stack' }, labels.map((l) => {
        const input = h('input', { type: 'color', value: l.color || '#888888', 'aria-label': `Colour for ${l.name}` });
        return h(
          'li',
          { class: 'row' },
          input,
          h('span', { class: 'grow', text: l.name }),
          h('button', {
            type: 'button',
            class: 'btn small',
            text: 'Save',
            'aria-label': `Save colour for ${l.name}`,
            onclick: (e) => busy(e.currentTarget, async () => {
              try {
                await api('POST', '/api/mail/label-color', { keyword: l.keyword, color: input.value });
                toast('Colour saved.');
              } catch (err) {
                toast(err.message, 'bad');
              }
            }),
          }),
          h('button', {
            type: 'button',
            class: 'btn small ghost',
            text: 'Reset',
            'aria-label': `Reset colour for ${l.name}`,
            onclick: (e) => busy(e.currentTarget, async () => {
              try {
                await api('POST', '/api/mail/label-color', { keyword: l.keyword, color: null });
                input.value = '#888888';
                toast('Colour reset.');
              } catch (err) {
                toast(err.message, 'bad');
              }
            }),
          }),
        );
      })),
    );
  })();

  // ---------- images + mutes ----------
  const privacyCard = (() => {
    const imgList = h('div');
    const muteList = h('div');
    let senders = (boot.imageSenders || []).slice();
    const drawImages = () =>
      imgList.replaceChildren(
        senders.length
          ? h('ul', { class: 'stack' }, senders.map((s) => h('li', { class: 'row' }, h('span', { class: 'grow', text: s }), h('button', {
              type: 'button',
              class: 'btn small',
              text: 'Block again',
              'aria-label': `Block remote images from ${s} again`,
              onclick: (e) => busy(e.currentTarget, async () => {
                try {
                  await api('POST', '/api/mail/images', { sender: s, allow: false });
                  senders = senders.filter((x) => x !== s);
                  drawImages();
                } catch (err) {
                  toast(err.message, 'bad');
                }
              }),
            }))))
          : h('p', { class: 'hint', text: 'Remote images are blocked for every sender.' }),
      );
    async function loadMutes() {
      if (!mailOk) return;
      try {
        const res = await api('GET', '/api/mail/mutes');
        muteList.replaceChildren(
          res.mutes.length
            ? h('ul', { class: 'stack' }, res.mutes.map((m) => h('li', { class: 'row' }, h('span', { class: 'grow' }, h('a', { href: `#/inbox?thread=${encodeURIComponent(m.threadId)}`, text: m.subject || '(no subject)' }), h('span', { class: 'muted small', text: ` muted ${fullDate(new Date(m.createdAt).toISOString())}` })), h('button', {
                type: 'button',
                class: 'btn small',
                text: 'Unmute',
                onclick: (e) => busy(e.currentTarget, async () => {
                  try {
                    await api('POST', '/api/mail/unmute', { threadId: m.threadId });
                    await loadMutes();
                  } catch (err) {
                    toast(err.message, 'bad');
                  }
                }),
              }))))
            : h('p', { class: 'hint', text: 'No muted conversations.' }),
        );
      } catch (err) {
        muteList.replaceChildren(banner('bad', 'Muted conversations could not be loaded.', err.message));
      }
    }
    drawImages();
    void loadMutes();
    return card('privacy', 'Images and muted conversations', null, h('h3', { text: 'Senders whose remote images always load' }), imgList, h('h3', { text: 'Muted conversations' }), h('p', { class: 'muted small', text: 'New mail in a muted conversation is archived as it arrives.' }), muteList);
  })();

  // ---------- calendar ----------
  const calendarCard = (() => {
    const c = raw.calendar && typeof raw.calendar === 'object' ? raw.calendar : {};
    const jit = c.jitsi && typeof c.jitsi === 'object' ? c.jitsi : {};
    const workDays = Array.isArray(c.workDays) ? c.workDays : [1, 2, 3, 4, 5];
    const dayNames = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [7, 'Sun']];
    const dayBoxes = dayNames.map(([n, t]) => h('label', { class: 'check' }, h('input', { type: 'checkbox', value: String(n), checked: workDays.includes(n) }), t));
    const days = h('fieldset', { class: 'choice-group' }, h('legend', { text: 'Working days' }), h('div', { class: 'row' }, dayBoxes));
    const num = (label, hint, value, min, max) => field({ label, hint, input: h('input', { type: 'number', min, max, step: 1, inputmode: 'numeric', value: String(value) }) });
    const start = field({ label: 'Working hours start', input: h('input', { type: 'time', step: 300, value: c.workStart || '09:00' }) });
    const end = field({ label: 'Working hours end', input: h('input', { type: 'time', step: 300, value: c.workEnd || '17:00' }) });
    const minutes = num('Meeting length (minutes)', 'For Share availability and Find time.', c.meetingMinutes ?? 30, 5, 480);
    const buffer = num('Buffer (minutes)', 'Free time kept before and after other events.', c.bufferMinutes ?? 10, 0, 120);
    const ahead = num('Days ahead', 'How many working days Share availability looks at.', c.daysAhead ?? 5, 1, 30);
    const slots = num('Most times to offer', null, c.maxSlots ?? 6, 1, 20);
    let links = Array.isArray(c.meetingLinks) ? c.meetingLinks.map((l) => ({ name: l.name || '', url: l.url || '' })) : [];
    const linkList = h('div', { class: 'stack' });
    const linkErr = h('p', { class: 'error-text', role: 'alert', hidden: true });
    function drawLinks() {
      linkList.replaceChildren(
        ...links.map((l, i) =>
          h(
            'div',
            { class: 'row cal-link-row' },
            h('input', { type: 'text', 'aria-label': `Name of link ${i + 1}`, placeholder: 'Zoom…', maxlength: 40, value: l.name, autocomplete: 'off', oninput: (e) => (links[i].name = e.currentTarget.value) }),
            h('input', { type: 'url', 'aria-label': `Address of link ${i + 1}`, placeholder: 'https://zoom.us/j/…', maxlength: 500, value: l.url, autocomplete: 'off', spellcheck: 'false', oninput: (e) => (links[i].url = e.currentTarget.value) }),
            h('button', { type: 'button', class: 'btn small ghost danger', text: 'Remove', 'aria-label': `Remove link ${i + 1}`, onclick: () => { links.splice(i, 1); drawLinks(); } }),
          ),
        ),
      );
    }
    drawLinks();
    const addLink = h('button', { type: 'button', class: 'btn small', text: 'Add a meeting link', onclick: () => { if (links.length < 10) { links.push({ name: '', url: '' }); drawLinks(); linkList.lastElementChild.querySelector('input').focus(); } } });
    let jitsiOn = jit.enabled === true;
    const jitsiSwitch = switchControl('New Jitsi link for each meeting', jitsiOn, (v) => (jitsiOn = v), 'Adds a "New Jitsi link" choice: a random meeting room address on the server below. Nothing is sent to that server until someone opens the link.');
    const jitsiUrl = field({ label: 'Jitsi server', hint: 'https:// address of the Jitsi server.', input: h('input', { type: 'url', value: jit.serverUrl || 'https://meet.jit.si', spellcheck: 'false', autocomplete: 'off' }) });
    const btn = h('button', {
      type: 'button',
      class: 'btn primary',
      text: 'Save',
      onclick: (e) => {
        const ints = [[minutes, 5, 480], [buffer, 0, 120], [ahead, 1, 30], [slots, 1, 20]];
        for (const [f, lo, hi] of ints) {
          const n = Number(f.input.value);
          if (!Number.isInteger(n) || n < lo || n > hi) {
            f.setError(`Use a whole number from ${lo} to ${hi}.`);
            f.input.focus();
            return;
          }
          f.setError('');
        }
        const wd = dayBoxes.map((l) => l.querySelector('input')).filter((x) => x.checked).map((x) => Number(x.value));
        if (!wd.length) {
          toast('Pick at least one working day.', 'bad');
          dayBoxes[0].querySelector('input').focus();
          return;
        }
        if (!start.input.value || !end.input.value || end.input.value <= start.input.value) {
          end.setError('The end must be later than the start.');
          end.input.focus();
          return;
        }
        end.setError('');
        const cleaned = links.map((l) => ({ name: l.name.trim(), url: l.url.trim() })).filter((l) => l.name || l.url);
        const bad = cleaned.find((l) => !l.name || !/^https:\/\/\S+$/i.test(l.url));
        linkErr.hidden = !bad;
        if (bad) {
          linkErr.textContent = 'Each meeting link needs a name and an https:// address.';
          return;
        }
        if (jitsiOn && !/^https:\/\/\S+$/i.test(jitsiUrl.input.value.trim())) {
          jitsiUrl.setError('Use an https:// address.');
          jitsiUrl.input.focus();
          return;
        }
        jitsiUrl.setError('');
        const calendar = {
          workDays: wd,
          workStart: start.input.value,
          workEnd: end.input.value,
          meetingMinutes: Number(minutes.input.value),
          bufferMinutes: Number(buffer.input.value),
          daysAhead: Number(ahead.input.value),
          maxSlots: Number(slots.input.value),
          meetingLinks: cleaned,
          jitsi: { enabled: jitsiOn, serverUrl: jitsiUrl.input.value.trim() || 'https://meet.jit.si' },
        };
        void save({ inbox: { calendar } }, e.currentTarget).then(() => forgetCalendarBoot());
      },
    });
    return card(
      'calendar',
      'Calendar',
      'Working hours for Share availability and Find time (in your time zone), and the meeting links you can add to events and messages.',
      days,
      h('div', { class: 'form-grid' }, start, end, minutes, buffer, ahead, slots),
      h('h3', { text: 'Meeting links' }),
      linkList,
      linkErr,
      h('div', { class: 'row' }, addLink),
      jitsiSwitch,
      jitsiUrl,
      h('div', { class: 'row' }, btn),
    );
  })();

  // ---------- keyboard ----------
  const keysCard = card(
    'keys',
    'Keyboard shortcuts',
    'Press ? in the Inbox to see these at any time.',
    h('div', { class: 'table-wrap' }, h('table', null, h('thead', null, h('tr', null, h('th', { scope: 'col', text: 'Action' }), h('th', { scope: 'col', text: 'Keys' }))), h('tbody', null, BINDINGS.map((b) => h('tr', null, h('td', { text: b.label }), h('td', null, h('kbd', { text: displayKeys(b.keys, isMac) }))))))),
  );

  root.append(...nodes(
    pageHead('Inbox settings', 'How the Inbox looks and behaves.', h('a', { class: 'btn', href: '#/inbox', text: 'Back to the Inbox' })),
    !mailOk ? banner('warn', 'The inbox is not connected right now.', boot.unavailable) : null,
    tabsCard,
    sendingCard,
    calendarCard,
    aiCard,
    snoozeCard,
    readCard,
    scheduledCard,
    snippetsCard,
    colorsCard,
    privacyCard,
    keysCard,
  ));
  const section = params.get('section');
  if (section) {
    requestAnimationFrame(() => {
      const el = document.getElementById(`ms-${section}`);
      if (el) el.scrollIntoView({ block: 'start' });
    });
  }
}
