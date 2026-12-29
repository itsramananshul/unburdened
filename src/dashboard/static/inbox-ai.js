// The AI parts of the web inbox: the compose AI bar (Write with AI, rewrite, voice, autocomplete),
// an open thread's summary, worker draft and quick replies, and the Ask AI panel.
// Everything the AI writes lands in the compose window or the panel for the owner to read and
// edit. Nothing here sends mail; Ask AI changes wait for the owner's Allow.

const ASK_KEY = 'ub-ask-conversation';

// ---------------------------------------------------------------- pure helpers (tested)

/**
 * Split a compose body into the owner's own text and the rest (signature, quoted message or
 * forwarded block), so "rewrite" without a selection only touches what the owner wrote.
 */
export function splitOwnText(text) {
  const marks = [/\n-- \n/, /\nOn [^\n]{1,300} wrote:\n/, /\n-{2,} ?Forwarded message ?-{2,}/i];
  let at = text.length;
  for (const re of marks) {
    const m = re.exec(text);
    if (m && m.index < at) at = m.index;
  }
  return { own: text.slice(0, at), rest: text.slice(at) };
}

/** Which voice input this browser can offer: "server" (recording sent to the AI endpoint), "browser" or null. */
export function voiceMode(win, serverTranscription) {
  const canRecord = !!(win.MediaRecorder && win.navigator && win.navigator.mediaDevices && win.navigator.mediaDevices.getUserMedia);
  if (serverTranscription && canRecord) return 'server';
  if (win.SpeechRecognition || win.webkitSpeechRecognition) return 'browser';
  return null;
}

/** Plain words for why an Ask AI action waits for the owner. */
export function reasonText(reason) {
  const words = {
    requires_approval: 'This kind of change always needs your OK.',
    not_requested_by_user: 'You did not ask for this in your message.',
    recipient_not_allowed: 'It would write to an address you did not name.',
  };
  if (!reason) return '';
  return words[reason] || String(reason).replace(/_/g, ' ');
}

export const REWRITES = [
  { style: 'shorter', label: 'Shorter' },
  { style: 'friendlier', label: 'Friendlier' },
  { style: 'formal', label: 'More formal' },
  { style: 'grammar', label: 'Fix spelling & grammar' },
];

// ---------------------------------------------------------------- compose

/**
 * The AI bar of a compose window. deps: { h, api, boot, notify, mode, threadId, subject(),
 * bodyText(), setBodyText(text), selectedText(), insertText(text), changed(), editor() }.
 * Returns { bar, onInput(), onKey(e) -> handled, destroy() }.
 */
export function composeAi(deps) {
  const { h, api, boot } = deps;
  const ai = boot.ai || {};
  const voice = voiceMode(window, !!ai.transcription);
  const status = h('p', { class: 'ai-status', role: 'status', 'aria-live': 'polite' });
  const say = (text) => (status.textContent = text || '');

  // ---- Write with AI ----
  const promptId = `ai-prompt-${Date.now()}`;
  const prompt = h('textarea', { id: promptId, rows: 2, maxlength: 4000, placeholder: 'What should it say? e.g. "Say yes to Tuesday, ask for the agenda"' });
  const writeBtn = h('button', { type: 'button', class: 'btn small primary', text: 'Write', onclick: () => void write() });
  const micBtn = voice
    ? h('button', {
        type: 'button',
        class: 'btn small ghost mic tip',
        'aria-pressed': 'false',
        'aria-label': 'Speak instead of typing',
        'data-tip': 'Speak instead of typing',
        onclick: () => void toggleVoice(),
      })
    : null;
  if (micBtn) micBtn.append(micIcon());
  const voiceNote = voice
    ? h('p', {
        class: 'hint',
        text:
          voice === 'server'
            ? 'Voice: your recording goes to your configured AI endpoint to be turned into text.'
            : "Voice uses your browser's speech recognition. In Chrome and Edge the audio is sent to the browser maker's speech service to be turned into text.",
      })
    : null;
  const panel = h(
    'div',
    { class: 'ai-write', hidden: true },
    h('label', { for: promptId, text: 'Write with AI' }),
    h('div', { class: 'ai-write-row' }, prompt, micBtn, writeBtn),
    voiceNote,
  );
  prompt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void write();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      togglePanel(false);
    }
  });
  const writeToggle = h('button', { type: 'button', class: 'btn ghost small', 'aria-expanded': 'false', text: 'Write with AI', onclick: () => togglePanel() });
  function togglePanel(force) {
    const open = force === undefined ? panel.hidden : force;
    panel.hidden = !open;
    writeToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) prompt.focus();
    else deps.editor().focus();
  }
  let busy = false;
  async function write() {
    const text = prompt.value.trim();
    if (!text || busy) return;
    const selected = deps.selectedText();
    busy = true;
    writeBtn.disabled = true;
    say('Writing…');
    try {
      const parts = splitOwnText(deps.bodyText());
      const res = await api('POST', '/api/mail/ai/write', { prompt: text, mode: deps.mode, threadId: deps.threadId, subject: deps.subject(), draft: parts.own });
      // A selection is replaced; otherwise the draft replaces what the owner wrote above the
      // signature and quote (the model saw that text and builds on it).
      if (selected) deps.insertText(res.text);
      else deps.setBodyText(res.text.replace(/\s+$/, '') + (parts.rest ? (parts.rest.startsWith('\n') ? `\n${parts.rest}` : `\n\n${parts.rest}`) : ''));
      deps.changed();
      prompt.value = '';
      say('Draft written. Read it over before you send it.');
      togglePanel(false);
    } catch (err) {
      say(`Could not write: ${err.message}`);
    } finally {
      busy = false;
      writeBtn.disabled = false;
    }
  }

  // ---- rewrite ----
  const rewriteSel = h(
    'select',
    {
      class: 'ai-rewrite quiet',
      'aria-label': 'Rewrite the selection or your text',
      onchange: (e) => {
        const style = e.target.value;
        e.target.value = '';
        if (style) void rewrite(style);
      },
    },
    h('option', { value: '', text: 'Rewrite…' }),
    ...REWRITES.map((r) => h('option', { value: r.style, text: r.label })),
  );
  async function rewrite(style) {
    if (busy) return;
    const selected = deps.selectedText();
    const body = deps.bodyText();
    const parts = splitOwnText(body);
    const source = selected || parts.own;
    if (!source.trim()) return say('Write something first, or select the text to rewrite.');
    busy = true;
    say(style === 'grammar' ? 'Fixing spelling and grammar…' : 'Rewriting…');
    try {
      const res = await api('POST', '/api/mail/ai/rewrite', { text: source, style });
      if (selected) deps.insertText(res.text);
      else deps.setBodyText(res.text.replace(/\s+$/, '') + (parts.rest.startsWith('\n') ? parts.rest : `\n${parts.rest}`));
      deps.changed();
      say('Rewritten. Press Ctrl+Z in the message to undo a rewrite of a selection.');
    } catch (err) {
      say(`Could not rewrite: ${err.message}`);
    } finally {
      busy = false;
    }
  }

  // ---- voice ----
  let rec = null;
  let recorder = null;
  async function toggleVoice() {
    if (rec || recorder) return stopVoice();
    if (voice === 'browser') {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      rec = new SR();
      rec.lang = navigator.language || 'en-US';
      rec.interimResults = true;
      rec.continuous = true;
      const base = prompt.value ? `${prompt.value.trim()} ` : '';
      let finalText = '';
      rec.onresult = (e) => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) finalText += e.results[i][0].transcript;
          else interim += e.results[i][0].transcript;
        }
        prompt.value = `${base}${finalText}${interim}`;
      };
      rec.onerror = (e) => say(e.error === 'not-allowed' ? 'The microphone is blocked for this page.' : `Voice input stopped: ${e.error}`);
      rec.onend = () => {
        rec = null;
        setMic(false);
        if (finalText.trim()) void write();
      };
      rec.start();
      setMic(true);
      say('Listening… press the microphone again to stop.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks = [];
      recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (e) => e.data && e.data.size && chunks.push(e.data);
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const type = (recorder.mimeType || 'audio/webm').split(';')[0];
        recorder = null;
        setMic(false);
        say('Turning your recording into text…');
        try {
          const res = await fetch('/api/mail/ai/transcribe', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': type, Accept: 'application/json' }, body: new Blob(chunks, { type }) });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          prompt.value = `${prompt.value ? `${prompt.value.trim()} ` : ''}${data.text}`.trim();
          if (data.text) void write();
          else say('Nothing was heard.');
        } catch (err) {
          say(`Could not turn the recording into text: ${err.message}`);
        }
      };
      recorder.start();
      setMic(true);
      say('Recording… press the microphone again to stop.');
    } catch {
      recorder = null;
      say('The microphone is not available or was blocked.');
    }
  }
  function stopVoice() {
    if (rec) rec.stop();
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  }
  function setMic(on) {
    if (!micBtn) return;
    micBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    micBtn.setAttribute('aria-label', on ? 'Stop listening' : 'Speak instead of typing');
    micBtn.dataset.tip = on ? 'Stop listening' : 'Speak instead of typing';
  }

  // ---- autocomplete (ghost text) ----
  const ghost = h('span', { class: 'ib-ghost', 'aria-hidden': 'true', hidden: true });
  const ghostHint = h('span', { class: 'sr-only', 'aria-live': 'polite' });
  document.body.append(ghost);
  let suggestion = '';
  let timer = null;
  let seq = 0;
  function hideGhost() {
    suggestion = '';
    ghost.hidden = true;
    ghostHint.textContent = '';
  }
  function caretInfo() {
    const ed = deps.editor();
    if (ed.tagName === 'TEXTAREA') {
      if (ed.selectionStart !== ed.selectionEnd) return null;
      const after = ed.value.slice(ed.selectionStart).split('\n')[0];
      if (after.trim()) return null;
      const r = ed.getBoundingClientRect();
      return { before: ed.value.slice(0, ed.selectionStart), rect: { left: r.left + 12, top: r.bottom - 26 } };
    }
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !sel.isCollapsed || !ed.contains(sel.anchorNode)) return null;
    const range = sel.getRangeAt(0);
    // Only at the end of a line: nothing may follow the caret in its block.
    let block = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    while (block && block !== ed && !/^(DIV|P|LI|BLOCKQUOTE)$/.test(block.tagName)) block = block.parentElement;
    const rest = document.createRange();
    rest.setStart(range.startContainer, range.startOffset);
    rest.setEnd(block || ed, (block || ed).childNodes.length);
    if (rest.toString().trim()) return null;
    const pre = document.createRange();
    pre.selectNodeContents(ed);
    pre.setEnd(range.startContainer, range.startOffset);
    const rects = range.getClientRects();
    const box = rects.length ? rects[rects.length - 1] : ed.getBoundingClientRect();
    return { before: pre.toString(), rect: { left: box.right, top: box.top } };
  }
  function onInput() {
    hideGhost();
    if (!ai.autocomplete) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const info = caretInfo();
      if (!info || info.before.trim().length < 8) return;
      const mine = ++seq;
      try {
        const res = await api('POST', '/api/mail/ai/autocomplete', { text: splitOwnText(info.before).own, subject: deps.subject() });
        if (mine !== seq || !res.completion) return;
        const now = caretInfo();
        if (!now || now.before !== info.before) return;
        suggestion = res.completion;
        ghost.textContent = suggestion;
        ghost.style.left = `${Math.round(now.rect.left)}px`;
        ghost.style.top = `${Math.round(now.rect.top)}px`;
        // It ends at the edge of the message, so it can never make the page scroll sideways.
        ghost.style.maxWidth = `${Math.max(0, Math.round(deps.editor().getBoundingClientRect().right - now.rect.left))}px`;
        ghost.hidden = false;
        ghostHint.textContent = `Suggestion: ${suggestion.trim()}. Tab to accept, Escape to dismiss.`;
      } catch {
        /* suggestions are optional */
      }
    }, 650);
  }
  function onKey(e) {
    if (!suggestion) return false;
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      const text = suggestion;
      hideGhost();
      deps.insertText(text);
      deps.changed();
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      hideGhost();
      return true;
    }
    hideGhost();
    return false;
  }

  const bar = h(
    'div',
    { class: 'ai-bar' },
    h('div', { class: 'ai-tools', role: 'group', 'aria-label': 'AI' }, writeToggle, rewriteSel, ai.autocomplete ? h('span', { class: 'hint', text: 'Tab accepts suggestions' }) : null),
    panel,
    status,
    ghostHint,
  );
  return {
    bar,
    onInput,
    onKey,
    destroy() {
      clearTimeout(timer);
      stopVoice();
      ghost.remove();
    },
  };
}

function micIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'M12 3a3 3 0 00-3 3v6a3 3 0 006 0V6a3 3 0 00-3-3zM5 11a7 7 0 0014 0M12 18v3');
  svg.append(p);
  return svg;
}

// ---------------------------------------------------------------- the open thread

/**
 * The AI parts of an open thread: above the messages the summary (or a Summarize button) and the
 * worker's reply draft, below them the quick replies. deps: { h, api, thread, online(), reply(text),
 * editDraft(id), discardDraft(id) }. Returns { el, replies, summarize() }.
 */
export function threadAi(deps) {
  const { h, api, thread } = deps;
  const el = h('section', { class: 'ib-ai-strip', 'aria-label': 'AI help for this conversation' });
  const summaryEl = h('div', { class: 'ai-summary' });
  const draftEl = h('div', { class: 'ai-draft', hidden: true });
  const repliesEl = h('section', { class: 'ai-replies', 'aria-label': 'Quick replies', hidden: true });

  function renderSummaryButton() {
    summaryEl.replaceChildren(
      h('button', { type: 'button', class: 'btn ghost small', text: 'Summarize', onclick: () => void summarize() }),
    );
  }
  if (thread.summary) {
    summaryEl.replaceChildren(
      h('span', { class: 'ai-label', text: 'Summary' }),
      h('span', { class: 'ai-text', text: thread.summary }),
      h('button', { type: 'button', class: 'btn ghost small', text: 'Summarize thread', onclick: () => void summarize() }),
    );
  } else renderSummaryButton();

  async function summarize() {
    if (!deps.online()) return;
    summaryEl.replaceChildren(h('span', { class: 'ai-label', text: 'Summary' }), h('span', { class: 'ai-text muted', text: 'Summarizing the whole conversation…', role: 'status' }));
    try {
      const s = await api('POST', '/api/mail/ai/summarize', { threadId: thread.threadId });
      const list = (title, items) => (items.length ? h('div', { class: 'ai-list' }, h('h3', { text: title }), h('ul', null, ...items.map((t) => h('li', { text: t })))) : null);
      const lists = [list('Asked', s.asked), list('Decided', s.decisions), list('Deadlines', s.deadlines)].filter(Boolean);
      summaryEl.replaceChildren(h('span', { class: 'ai-label', text: 'Summary' }), ...(lists.length ? lists : [h('span', { class: 'ai-text', text: 'Nothing asked, decided or due in this conversation.' })]));
    } catch (err) {
      summaryEl.replaceChildren(h('span', { class: 'ai-text bad', text: `Could not summarize: ${err.message}` }));
      setTimeout(renderSummaryButton, 4000);
    }
  }

  if (thread.autoDraft && thread.autoDraft.draftId) {
    const id = thread.autoDraft.draftId;
    draftEl.hidden = false;
    draftEl.append(
      h('span', { class: 'ai-label', text: 'Draft ready' }),
      h('span', { class: 'ai-text', text: 'A reply draft was written for this conversation. Nothing has been sent.' }),
      h('button', { type: 'button', class: 'btn small', text: 'Edit', onclick: () => deps.editDraft(id) }),
      h('button', { type: 'button', class: 'btn ghost small', text: 'Discard', onclick: () => deps.discardDraft(id) }),
    );
  }

  const last = thread.messages[thread.messages.length - 1];
  if (last && !last.fromMe && deps.online()) {
    repliesEl.hidden = false;
    repliesEl.replaceChildren(h('span', { class: 'ai-label', text: 'Quick replies' }), h('span', { class: 'ai-text muted', text: 'Thinking of replies…', role: 'status' }));
    api('POST', '/api/mail/ai/replies', { threadId: thread.threadId })
      .then((res) => {
        if (!res.suggestions || res.suggestions.length === 0) {
          repliesEl.hidden = true;
          return;
        }
        repliesEl.replaceChildren(
          h('span', { class: 'ai-label', id: `ai-qr-${thread.threadId}`, text: 'Quick replies' }),
          h(
            'div',
            { class: 'ai-chips', role: 'group', 'aria-labelledby': `ai-qr-${thread.threadId}` },
            ...res.suggestions.map((s) => h('button', { type: 'button', class: 'ai-chip', title: s, text: s, onclick: () => deps.reply(s) })),
          ),
        );
      })
      .catch(() => {
        repliesEl.hidden = true;
      });
  }

  el.append(summaryEl, draftEl);
  return { el, replies: repliesEl, summarize };
}

// ---------------------------------------------------------------- Ask AI panel

/**
 * The Ask AI side panel. deps: { h, api, isMac, openThread(threadId) }. Returns
 * { el, toggle(), open(question?), close(), isOpen() }.
 */
export function askPanel(deps) {
  const { h, api } = deps;
  const titleId = 'ask-ai-title';
  const log = h('div', { class: 'ask-log', role: 'log', 'aria-live': 'polite', 'aria-relevant': 'additions' });
  const input = h('textarea', { rows: 3, maxlength: 4000, 'aria-label': 'Your question', placeholder: 'Ask about your mail, e.g. "What did Ann ask me this week?"' });
  const askBtn = h('button', { type: 'submit', class: 'btn primary small', text: 'Ask' });
  const progress = h('p', { class: 'ask-progress', role: 'status', hidden: true });
  const form = h(
    'form',
    {
      class: 'ask-form',
      onsubmit: (e) => {
        e.preventDefault();
        void ask();
      },
    },
    input,
    h('div', { class: 'row' }, h('span', { class: 'hint', text: deps.isMac ? '⌘ ↵ to ask' : 'Ctrl ↵ to ask' }), askBtn),
  );
  input.addEventListener('keydown', (e) => {
    if ((deps.isMac ? e.metaKey : e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void ask();
    }
  });
  const el = h(
    'aside',
    { class: 'ib-ask', role: 'complementary', 'aria-labelledby': titleId, hidden: true },
    h(
      'header',
      null,
      h('h2', { id: titleId, text: 'Ask AI' }),
      h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn ghost small', text: 'New chat', onclick: () => reset() }), h('button', { type: 'button', class: 'btn ghost small', 'aria-label': 'Close Ask AI', text: 'Close', onclick: () => close() })),
    ),
    h('p', { class: 'hint', text: 'Answers come from your mail, read by your agent. Changes it suggests wait for your Allow.' }),
    log,
    progress,
    form,
  );
  let conversationId = sessionStorage.getItem(ASK_KEY) || null;
  let loaded = false;

  function bubble(role, text) {
    return h('div', { class: `ask-msg ${role}` }, h('span', { class: 'sr-only', text: role === 'user' ? 'You: ' : 'AI: ' }), h('p', { text }));
  }
  function citationsEl(list) {
    if (!list || list.length === 0) return null;
    return h(
      'ul',
      { class: 'ask-cites', 'aria-label': 'Emails used' },
      ...list.map((c) =>
        h('li', null, h('a', { href: `#/inbox?thread=${encodeURIComponent(c.threadId)}`, text: c.subject || '(no subject)', onclick: (e) => (e.preventDefault(), deps.openThread(c.threadId)) })),
      ),
    );
  }
  function actionEl(a) {
    const state = h('span', { class: 'ask-act-state', text: a.status === 'pending' ? 'Waiting for your OK' : a.status });
    const allow = h('button', { type: 'button', class: 'btn small primary', text: 'Allow' });
    const decline = h('button', { type: 'button', class: 'btn small', text: 'Decline' });
    const box = h('div', { class: 'ask-act', role: 'group', 'aria-label': `Suggested action: ${a.summary}` }, h('p', { text: a.summary }), a.reason ? h('p', { class: 'hint', text: reasonText(a.reason) }) : null, h('div', { class: 'row' }, state, a.status === 'pending' ? allow : null, a.status === 'pending' ? decline : null));
    const decide = async (verb) => {
      allow.disabled = decline.disabled = true;
      state.textContent = verb === 'allow' ? 'Running…' : 'Declining…';
      try {
        const res = await api('POST', `/api/mail/ai/actions/${encodeURIComponent(a.id)}/${verb}`, {});
        const s = res.action.status;
        state.textContent = s === 'executed' ? 'Done' : s === 'rejected' ? 'Declined' : s === 'failed' ? `Failed: ${res.action.error || 'unknown error'}` : s;
        allow.remove();
        decline.remove();
      } catch (err) {
        state.textContent = `Could not ${verb}: ${err.message}`;
        allow.disabled = decline.disabled = false;
      }
    };
    allow.addEventListener('click', () => void decide('allow'));
    decline.addEventListener('click', () => void decide('decline'));
    return box;
  }
  async function load() {
    loaded = true;
    if (!conversationId) return;
    try {
      const conv = await api('GET', `/api/mail/ai/conversation/${encodeURIComponent(conversationId)}`);
      for (const m of conv.messages || []) if (m.role === 'user' || m.role === 'assistant') log.append(bubble(m.role, m.content));
      for (const a of (conv.actions || []).filter((x) => x.status === 'pending')) log.append(actionEl(a));
    } catch {
      reset();
    }
  }
  let asking = false;
  async function ask() {
    const question = input.value.trim();
    if (!question || asking) return;
    asking = true;
    askBtn.disabled = true;
    log.append(bubble('user', question));
    input.value = '';
    const started = Date.now();
    progress.hidden = false;
    progress.textContent = 'Working: reading your mail…';
    log.setAttribute('aria-busy', 'true');
    const tick = setInterval(() => (progress.textContent = `Working: reading your mail… ${Math.round((Date.now() - started) / 1000)}s`), 1000);
    try {
      const res = await api('POST', '/api/mail/ai/ask', { question, conversationId });
      conversationId = res.conversationId;
      sessionStorage.setItem(ASK_KEY, conversationId);
      const msg = bubble('assistant', res.answer || '(no answer)');
      const cites = citationsEl(res.citations);
      if (cites) msg.append(cites);
      log.append(msg);
      for (const a of res.pendingActions || []) log.append(actionEl(a));
    } catch (err) {
      log.append(h('div', { class: 'ask-msg error', role: 'alert' }, h('p', { text: `Could not answer: ${err.message}` })));
    } finally {
      clearInterval(tick);
      progress.hidden = true;
      log.removeAttribute('aria-busy');
      asking = false;
      askBtn.disabled = false;
      log.scrollTop = log.scrollHeight;
      input.focus();
    }
  }
  function reset() {
    conversationId = null;
    sessionStorage.removeItem(ASK_KEY);
    log.replaceChildren();
    input.focus();
  }
  let returnFocus = null;
  function open(question) {
    if (el.hidden) returnFocus = document.activeElement;
    el.hidden = false;
    document.body.classList.add('ask-open');
    if (!loaded) void load();
    if (question) input.value = question;
    input.focus();
  }
  function close() {
    el.hidden = true;
    document.body.classList.remove('ask-open');
    if (returnFocus && returnFocus.isConnected) returnFocus.focus();
  }
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });
  return { el, open, close, toggle: () => (el.hidden ? open() : close()), isOpen: () => !el.hidden };
}
