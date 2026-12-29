// Workflows page: "when new mail matches a label or rule, do these steps".
// Every text from the server or from mail goes on the page with textContent, never as HTML.

const TYPE_WORDS = {
  label: 'Add a label',
  move: 'Move to a folder',
  copy: 'Copy to a folder',
  archive: 'Archive',
  mark_read: 'Mark as read',
  star: 'Star',
  snooze: 'Snooze',
  draft: 'Write a reply draft with AI',
  forward: 'Forward to an address',
  reply: 'Reply with a snippet',
};

const STATUS_WORDS = { done: 'done', would: 'would do', skipped: 'skipped', failed: 'failed', held: 'held for undo' };

function blankStep(type) {
  switch (type) {
    case 'label':
      return { type, label: '' };
    case 'move':
    case 'copy':
      return { type, folder: '' };
    case 'snooze':
      return { type, option: '' };
    case 'draft':
      return { type, instructions: '', template: '' };
    case 'forward':
      return { type, to: [], note: '' };
    case 'reply':
      return { type, to: [], body: '', snippet: '' };
    default:
      return { type };
  }
}

export async function mountWorkflows(root, u) {
  root.classList.add('settings');
  const { h, api, toast, busy, confirmDialog, when, banner, pageHead, field, textInput, choiceGroup, pill, setDirty } = u;
  const data = await api('GET', '/api/workflows');
  const opts = data.options;
  let snippets = null;
  const loadSnippets = async () => {
    if (snippets) return snippets;
    try {
      const res = await api('GET', '/api/mail/snippets');
      snippets = Array.isArray(res) ? res : Array.isArray(res.snippets) ? res.snippets : [];
    } catch {
      snippets = [];
    }
    return snippets;
  };
  const names = new Map(data.workflows.map((w) => [w.id, w.name]));
  const labelName = (id) => (opts.labels.find((l) => l.id === id) || {}).name || id;

  const reload = async () => {
    setDirty(false);
    const next = h('div', { class: 'page settings' });
    await mountWorkflows(next, u);
    root.replaceChildren(...next.childNodes);
  };

  const newBtn = h('button', { class: 'btn primary', type: 'button', text: 'New workflow' });
  root.append(pageHead('Workflows', 'When new mail matches one of your labels or rules, do these steps. A new workflow only writes down what it would do, until you approve it.', newBtn));
  if (!opts.workerRunning) root.append(banner('warn', 'The worker is off.', 'Workflows run on new mail only while the worker runs. Switch it on under AI features.'));

  const editorSlot = h('div');
  root.append(editorSlot);

  // ---------------------------------------------------------------- editor

  function stepEditor(step, onChange) {
    const wrap = h('div', { class: 'form-grid' });
    const set = (k, v) => {
      step[k] = v;
      onChange();
    };
    if (step.type === 'label') {
      const sel = h('select', { onchange: (e) => set('label', e.target.value) }, h('option', { value: '', text: 'Pick a label' }), opts.labels.map((l) => h('option', { value: l.id, text: l.name, selected: l.id === step.label })));
      wrap.append(field({ label: 'Label', input: sel }));
    } else if (step.type === 'move' || step.type === 'copy') {
      wrap.append(field({ label: 'Folder', hint: 'For example Receipts or Work/Clients. Made when it does not exist yet.', input: textInput({ value: step.folder, maxlength: 300, oninput: (e) => set('folder', e.target.value) }) }));
    } else if (step.type === 'snooze') {
      if (!opts.snooze.enabled) wrap.append(h('p', { class: 'hint', text: 'Snooze is switched off in Inbox settings, so this step is skipped until you turn it on.' }));
      const sel = h('select', { onchange: (e) => set('option', e.target.value) }, h('option', { value: '', text: 'Pick a time' }), opts.snooze.options.map((o) => h('option', { value: o.id, text: o.name, selected: o.id === step.option })));
      wrap.append(field({ label: 'Snooze until', input: sel }));
    } else if (step.type === 'draft') {
      wrap.append(
        field({ label: 'Instructions for the AI (optional)', hint: 'For example: thank them and say I reply within two days.', input: h('textarea', { rows: 3, maxlength: 2000, value: step.instructions, oninput: (e) => set('instructions', e.target.value) }) }),
        field({ label: 'Template (optional)', hint: 'The AI fills it in. The draft is saved in Drafts and never sent.', input: h('textarea', { rows: 3, maxlength: 5000, value: step.template, oninput: (e) => set('template', e.target.value) }) }),
      );
    } else if (step.type === 'forward' || step.type === 'reply') {
      const to = field({
        label: step.type === 'forward' ? 'Forward to' : 'Reply to',
        hint: 'Type the address. Workflows only ever send to addresses you type here, never to one taken from the email.',
        input: textInput({ type: 'email', multiple: true, autocomplete: 'off', value: (step.to || []).join(', '), oninput: (e) => set('to', e.target.value.split(/[\s,;]+/).filter(Boolean)) }),
      });
      wrap.append(to);
      if (step.type === 'forward') {
        wrap.append(field({ label: 'Note above the forwarded email (optional)', input: h('textarea', { rows: 2, maxlength: 2000, value: step.note, oninput: (e) => set('note', e.target.value) }) }));
      } else {
        const body = h('textarea', { rows: 4, maxlength: 10000, value: step.body, oninput: (e) => set('body', e.target.value) });
        const pick = h('select', { 'aria-label': 'Use a snippet' }, h('option', { value: '', text: 'Use a snippet…' }));
        loadSnippets().then((list) => {
          for (const s of list) pick.append(h('option', { value: String(s.id), text: s.name }));
          if (list.length === 0) pick.disabled = true;
        });
        pick.addEventListener('change', () => {
          const s = (snippets || []).find((x) => String(x.id) === pick.value);
          if (!s) return;
          body.value = s.body;
          step.body = s.body;
          step.snippet = s.name;
          onChange();
        });
        wrap.append(field({ label: 'Reply text', hint: 'Sent as written. Pick a snippet to fill it in.', input: body }), h('div', { class: 'field' }, pick));
      }
    }
    return wrap;
  }

  function openEditor(existing) {
    setDirty(true);
    const wf = existing
      ? { id: existing.id, name: existing.name, trigger: structuredClone(existing.trigger), steps: structuredClone(existing.steps), approved: existing.approved }
      : { id: null, name: '', trigger: { labels: [], rules: [] }, steps: [blankStep('label')], approved: false };
    const errorBox = h('div');
    const nameField = field({ label: 'Name', input: textInput({ value: wf.name, maxlength: 100, oninput: (e) => (wf.name = e.target.value) }) });
    const labelsGroup = choiceGroup('When it gets one of these labels', opts.labels.map((l) => ({ value: l.id, label: l.name })), wf.trigger.labels, (v) => (wf.trigger.labels = v));
    const rulesGroup = choiceGroup('Or matches one of these rules', opts.rules.map((r) => ({ value: r.id, label: r.note ? `${r.id} (${r.note})` : r.id })), wf.trigger.rules, (v) => (wf.trigger.rules = v));
    const stepsList = h('div', { class: 'editor-list' });
    const drawSteps = () => {
      stepsList.replaceChildren(
        ...wf.steps.map((step, i) => {
          const typeSel = h(
            'select',
            {
              class: 'wf-type',
              'aria-label': `Step ${i + 1}`,
              onchange: (e) => {
                wf.steps[i] = blankStep(e.target.value);
                drawSteps();
              },
            },
            opts.stepTypes.map((t) => h('option', { value: t, text: TYPE_WORDS[t] || t, selected: t === step.type })),
          );
          const move = (d) => {
            const j = i + d;
            if (j < 0 || j >= wf.steps.length) return;
            [wf.steps[i], wf.steps[j]] = [wf.steps[j], wf.steps[i]];
            drawSteps();
          };
          return h(
            'div',
            { class: 'editor-row' },
            h(
              'div',
              { class: 'row-head' },
              h('strong', { text: `Step ${i + 1}` }),
              typeSel,
              h(
                'div',
                { class: 'row' },
                h('button', { class: 'btn small icon-btn', type: 'button', text: '↑', 'aria-label': `Move step ${i + 1} up`, disabled: i === 0, onclick: () => move(-1) }),
                h('button', { class: 'btn small icon-btn', type: 'button', text: '↓', 'aria-label': `Move step ${i + 1} down`, disabled: i === wf.steps.length - 1, onclick: () => move(1) }),
                h('button', {
                  class: 'btn small',
                  type: 'button',
                  text: 'Remove',
                  'aria-label': `Remove step ${i + 1}`,
                  disabled: wf.steps.length === 1,
                  onclick: () => {
                    wf.steps.splice(i, 1);
                    drawSteps();
                  },
                }),
              ),
            ),
            stepEditor(step, () => undefined),
          );
        }),
      );
    };
    drawSteps();
    const addStep = h('button', {
      class: 'btn',
      type: 'button',
      text: 'Add step',
      onclick: () => {
        wf.steps.push(blankStep('archive'));
        drawSteps();
      },
    });
    const payload = () => ({ name: wf.name, trigger: wf.trigger, steps: wf.steps });
    const save = h('button', { class: 'btn primary', type: 'button', text: existing ? 'Save changes' : 'Create workflow' });
    save.addEventListener('click', () =>
      busy(save, async () => {
        errorBox.replaceChildren();
        try {
          const res = await api('POST', wf.id ? `/api/workflows/${wf.id}` : '/api/workflows', payload());
          const lost = Boolean(existing && existing.approved && !res.workflow.approved);
          toast(!wf.id ? 'Workflow created. It only writes down what it would do until you approve it.' : lost ? 'Saved. The steps changed, so approve it again before it acts.' : 'Saved.');
          await reload();
        } catch (err) {
          errorBox.replaceChildren(banner('bad', 'Not saved.', err.message));
        }
      }),
    );
    const cancel = h('button', {
      class: 'btn',
      type: 'button',
      text: 'Cancel',
      onclick: () => {
        setDirty(false);
        editorSlot.replaceChildren();
      },
    });
    const dry = dryRunPanel(() => payload(), wf.id, wf.approved);
    editorSlot.replaceChildren(
      h(
        'section',
        { class: 'group', 'aria-labelledby': 'wf-edit' },
        h('div', { class: 'group-head' }, h('h2', { id: 'wf-edit', text: existing ? `Edit ${existing.name}` : 'New workflow' })),
        existing && existing.approved ? h('p', { class: 'hint', text: 'Changing the trigger or the steps takes the approval away, so you approve exactly what runs.' }) : null,
        nameField,
        labelsGroup,
        rulesGroup,
        h('h3', { text: 'Then do these steps' }),
        stepsList,
        h('div', { class: 'row' }, addStep),
        errorBox,
        h('div', { class: 'row' }, save, cancel),
        dry,
      ),
    );
    nameField.input.focus();
  }

  // ---------------------------------------------------------------- dry run

  function dryRunPanel(getWorkflow, id, approved) {
    const n = h('input', { type: 'number', min: 1, max: opts.dryRunMax, value: 20, inputmode: 'numeric' });
    const out = h('div', { 'aria-live': 'polite' });
    const run = h('button', { class: 'btn', type: 'button', text: 'Dry run' });
    run.addEventListener('click', () =>
      busy(run, async () => {
        out.replaceChildren(h('p', { class: 'muted', text: 'Looking at your newest emails…' }));
        try {
          const res = await api('POST', '/api/workflows/dry-run', { workflow: getWorkflow(), limit: Number(n.value) || 20, ...(id ? { id } : {}) });
          const matched = res.items.filter((i) => i.matched);
          out.replaceChildren(
            h('p', null, h('strong', { text: `${res.matched} of ${res.items.length} emails would match.` })),
            h('ul', { class: 'small' }, res.notes.map((t) => h('li', { text: t }))),
            matched.length
              ? h(
                  'div',
                  { class: 'list' },
                  matched.map((i) =>
                    h(
                      'div',
                      { class: 'item' },
                      h('div', { class: 'item-top' }, h('span', { class: 'item-title', text: i.subject || '(no subject)' }), h('span', { class: 'item-time' }, when(i.receivedAt))),
                      h('div', { class: 'item-sub', text: i.from }),
                      h('div', { class: 'chips' }, i.hits.labels.map((l) => h('span', { class: 'chip', text: labelName(l) })), i.hits.rules.map((r) => h('span', { class: 'chip', text: `rule ${r}` })), i.alreadyRan ? pill('', 'Already ran') : null),
                      h('ol', { class: 'small' }, i.steps.map((s) => h('li', null, s.text, s.note ? h('span', { class: 'muted', text: ` (${s.note})` }) : null))),
                    ),
                  ),
                )
              : h('p', { class: 'hint', text: 'None of these emails would start this workflow.' }),
          );
        } catch (err) {
          out.replaceChildren(banner('bad', 'The dry run did not work.', err.message));
        }
      }),
    );
    return h(
      'div',
      { class: 'stack' },
      h('h3', { text: 'What would it do to my last emails?' }),
      h('p', { class: 'hint', text: approved ? 'Nothing is changed or sent.' : 'Nothing is changed or sent. Try it before you approve the workflow.' }),
      h('div', { class: 'wf-dry' }, field({ label: 'Newest emails in Inbox', input: n }), run),
      out,
    );
  }

  newBtn.addEventListener('click', () => openEditor(null));

  // ---------------------------------------------------------------- list

  const list = h('div', { class: 'editor-list' });
  for (const w of data.workflows) {
    const sends = w.steps.filter((s) => s.type === 'forward' || s.type === 'reply');
    const approve = h('button', { class: `btn small${w.approved ? '' : ' primary'}`, type: 'button', text: w.approved ? 'Remove approval' : 'Approve' });
    approve.addEventListener('click', async () => {
      if (!w.approved) {
        const sendText = sends.length
          ? ` It will also send mail by itself: ${sends.map((s) => `${s.type === 'forward' ? 'forward to' : 'reply to'} ${s.to.join(', ')}`).join('; ')}. Each message waits ${opts.undoSendSeconds} seconds first, so you can still undo it.`
          : '';
        const ok = await confirmDialog(`Approve ${w.name}?`, `From now on it acts on new mail that matches.${sendText}`, 'Approve');
        if (!ok) return;
      }
      await busy(approve, async () => {
        try {
          await api('POST', `/api/workflows/${w.id}/approve`, { approved: !w.approved });
          toast(w.approved ? 'Approval removed. It only writes down what it would do now.' : 'Approved.');
          await reload();
        } catch (err) {
          toast(err.message, 'bad');
        }
      });
    });
    const enable = h('button', { class: 'btn small', type: 'button', text: w.enabled ? 'Turn off' : 'Turn on' });
    enable.addEventListener('click', () =>
      busy(enable, async () => {
        try {
          await api('POST', `/api/workflows/${w.id}/enable`, { enabled: !w.enabled });
          await reload();
        } catch (err) {
          toast(err.message, 'bad');
        }
      }),
    );
    const del = h('button', { class: 'btn small', type: 'button', text: 'Delete' });
    del.addEventListener('click', async () => {
      if (!(await confirmDialog(`Delete ${w.name}?`, 'Past runs stay in the list below and can still be undone.', 'Delete'))) return;
      await busy(del, async () => {
        try {
          await api('POST', `/api/workflows/${w.id}/delete`, {});
          await reload();
        } catch (err) {
          toast(err.message, 'bad');
        }
      });
    });
    const dryBox = h('div');
    const dryBtn = h('button', {
      class: 'btn small',
      type: 'button',
      text: 'Dry run',
      onclick: () => {
        if (dryBox.childNodes.length) dryBox.replaceChildren();
        else dryBox.replaceChildren(dryRunPanel(() => ({ name: w.name, trigger: w.trigger, steps: w.steps }), w.id, w.approved));
      },
    });
    const when_ = [...w.trigger.labels.map((l) => `label ${labelName(l)}`), ...w.trigger.rules.map((r) => `rule ${r}`)].join(' or ');
    list.append(
      h(
        'div',
        { class: 'editor-row' },
        h('div', { class: 'row-head' }, h('strong', { text: w.name }), h('div', { class: 'chips' }, w.approved ? pill('ok', 'Approved') : pill('warn', 'Not approved: only logs'), w.enabled ? pill('', 'On') : pill('', 'Off'))),
        h('p', { class: 'small', text: `When new mail gets ${when_}:` }),
        h('ol', { class: 'small' }, w.stepTexts.map((t) => h('li', { text: t }))),
        sends.length && !opts.sending ? h('p', { class: 'hint', text: 'Sending is not available right now (the inbox part is not running), so forwards and replies are skipped.' }) : null,
        h('div', { class: 'row' }, h('button', { class: 'btn small', type: 'button', text: 'Edit', onclick: () => openEditor(w) }), approve, enable, dryBtn, del),
        dryBox,
      ),
    );
  }
  root.append(
    h(
      'section',
      { class: 'group', 'aria-labelledby': 'wf-list' },
      h('h2', { id: 'wf-list', text: 'Your workflows' }),
      data.workflows.length ? list : h('p', { class: 'hint', text: 'No workflows yet. Make one with New workflow.' }),
    ),
  );

  // ---------------------------------------------------------------- runs

  const rows = data.runs.map((r) => {
    let undoCell = null;
    if (r.mode === 'applied' && r.undoneAt === null && r.status !== 'running') {
      const b = h('button', { class: 'btn small', type: 'button', text: 'Undo', 'aria-label': `Undo workflow run ${r.id}` });
      b.addEventListener('click', async () => {
        const ok = await confirmDialog('Undo this run?', 'Messages still waiting are cancelled, and the email is put back as the run found it. Mail already sent cannot be called back.', 'Undo');
        if (!ok) return;
        await busy(b, async () => {
          try {
            const res = await api('POST', `/api/workflows/runs/${r.id}/undo`, {});
            const parts = [res.cancelledSends ? `${res.cancelledSends} send${res.cancelledSends === 1 ? '' : 's'} cancelled` : '', res.restored ? 'email put back' : '', ...res.notes].filter(Boolean);
            toast(`Undone${parts.length ? `: ${parts.join('; ')}` : '.'}`, res.ok ? '' : 'bad');
            await reload();
          } catch (err) {
            toast(err.message, 'bad');
          }
        });
      });
      undoCell = b;
    } else if (r.undoneAt !== null) undoCell = h('span', { class: 'muted small', text: 'Undone' });
    const [kind, text] = r.mode === 'would' ? ['warn', 'Would do'] : r.status === 'done' ? ['ok', 'Ran'] : r.status === 'failed' ? ['bad', 'Failed'] : r.status === 'running' ? ['warn', 'Running'] : ['warn', 'Partly'];
    return h(
      'tr',
      null,
      h('td', null, when(r.createdAt)),
      h('td', { text: names.get(r.workflowId) || `#${r.workflowId}` }),
      h('td', { class: 'clip', text: r.subject || '(no subject)' }),
      h('td', null, pill(kind, text), h('ul', { class: 'small' }, r.steps.map((s) => h('li', null, `${s.text}: ${STATUS_WORDS[s.status] || s.status}`, s.note ? h('span', { class: 'muted', text: ` (${s.note})` }) : null)))),
      h('td', null, undoCell),
    );
  });
  root.append(
    h(
      'section',
      { class: 'group', 'aria-labelledby': 'wf-runs' },
      h('h2', { id: 'wf-runs', text: 'Recent runs' }),
      rows.length
        ? h('div', { class: 'table-wrap' }, h('table', null, h('thead', null, h('tr', null, ['When', 'Workflow', 'Email', 'What happened', ''].map((t, i) => h('th', { scope: 'col', text: t, 'aria-label': i === 4 ? 'Undo' : null })))), h('tbody', null, rows)))
        : h('p', { class: 'hint', text: 'Nothing yet. Runs show up here when new mail starts a workflow.' }),
    ),
  );
  return null;
}
