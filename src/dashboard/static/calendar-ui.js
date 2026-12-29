// Calendar pieces shared by the Calendar page and the Inbox: the event editor, the event
// details, Find time, Share availability, the invitation card in the reading pane, the
// "Today" agenda strip and the undo toast for invitations and replies.
//
// Text from the server or from mail always goes on the page with textContent. Nothing here
// sends anything without the owner's click: invitations ("Send invites"), replies (Accept,
// Maybe, Decline) and cancellations ("Delete and tell guests") each wait in the undo window.

import { ALERT_CHOICES, REPEAT_LABELS, dayText, nowLocal, parseGuests, timeText, whenText } from './calendar-util.js';
import { nodes } from './inbox-dom.js';

const STATUS_WORDS = { accepted: 'Going', tentative: 'Maybe', declined: 'Not going', 'needs-action': 'No answer yet', delegated: 'Delegated' };

let bootCache = null;
/** The calendar bootstrap (cached for a minute). */
export async function calendarBoot(api, force = false) {
  if (!force && bootCache && Date.now() - bootCache.at < 60_000) return bootCache.value;
  const value = await api('GET', '/api/calendar/bootstrap');
  bootCache = { at: Date.now(), value };
  return value;
}

/** Forget the cached bootstrap (after the calendar settings change). */
export function forgetCalendarBoot() {
  bootCache = null;
}

/** A toast with buttons (the dashboard's own toast has none). Returns { set, close }. */
export function notify(h, text, opts = {}) {
  const box = document.getElementById('toasts');
  const span = h('span', { text });
  const row = h('div', { class: 'toast-row' }, span);
  let timer = null;
  const el = h('div', { class: `toast${opts.kind === 'bad' ? ' bad' : ''}` }, row);
  const close = () => {
    clearTimeout(timer);
    el.remove();
  };
  for (const a of opts.actions || []) {
    row.append(h('button', { type: 'button', text: a.label, onclick: () => { close(); a.run(); } }));
  }
  if (box) box.append(el);
  if (opts.sticky !== true) timer = setTimeout(close, opts.ms || (opts.kind === 'bad' ? 9000 : opts.actions ? 8000 : 4000));
  return { el, close, set: (t) => (span.textContent = t) };
}

/** "Sending in 10s… Undo" for a message the calendar queued (invites, replies, cancellations). */
export function sendToast(ctx, send, what) {
  const { h, api } = ctx;
  if (!send) return;
  if (send.status !== 'held') {
    notify(h, send.status === 'failed' ? `${what} could not be sent: ${send.error || 'unknown error'}` : `${what} sent.`, { kind: send.status === 'failed' ? 'bad' : undefined });
    return;
  }
  const release = Date.parse(send.releaseAt);
  const left = () => Math.max(0, Math.ceil((release - Date.now()) / 1000));
  let timer = null;
  const t = notify(h, `${what}: sending in ${left()}s…`, {
    sticky: true,
    actions: [
      {
        label: 'Undo',
        run: async () => {
          clearInterval(timer);
          try {
            await api('POST', `/api/mail/sends/${encodeURIComponent(send.sendId)}/cancel`, {});
            notify(h, `${what} not sent.`);
          } catch (err) {
            notify(h, `Too late to undo: ${err.message}`, { kind: 'bad' });
          }
        },
      },
    ],
  });
  timer = setInterval(() => {
    const s = left();
    if (s > 0) t.set(`${what}: sending in ${s}s…`);
    else {
      clearInterval(timer);
      t.close();
      notify(h, `${what} sent.`);
    }
  }, 500);
}

/** A modal dialog that returns focus to where it was opened. */
function modal(h, title, cls) {
  const titleId = `cal-dlg-${Math.random().toString(36).slice(2, 8)}`;
  const dlg = h('dialog', { class: `cal-dialog ${cls || ''}`, 'aria-labelledby': titleId });
  const heading = h('h2', { id: titleId, text: title });
  const opener = document.activeElement;
  let done = null;
  const closed = new Promise((resolve) => (done = resolve));
  dlg.addEventListener('close', () => {
    dlg.remove();
    if (opener && opener.isConnected && opener.focus) opener.focus({ preventScroll: true });
    done(dlg.returnValue);
  });
  return {
    dlg,
    heading,
    closed,
    open() {
      document.body.append(dlg);
      dlg.showModal();
    },
    close(value = '') {
      if (dlg.open) dlg.close(value);
    },
  };
}

function linkOrText(h, text) {
  const t = String(text || '');
  if (/^https:\/\/\S+$/.test(t)) return h('a', { href: t, target: '_blank', rel: 'noopener noreferrer', text: t });
  return h('span', { text: t });
}

// ---------------------------------------------------------------- meeting links

/** Buttons for the owner's meeting links and a new Jitsi link; onLink(url, name). */
export function meetingLinkButtons(ctx, cal, onLink) {
  const { h, api } = ctx;
  const s = cal.settings || {};
  const out = (s.meetingLinks || []).map((l) => h('button', { type: 'button', class: 'btn small', text: `Add ${l.name} link`, onclick: () => onLink(l.url, l.name) }));
  if (s.jitsi && s.jitsi.enabled) {
    out.push(
      h('button', {
        type: 'button',
        class: 'btn small',
        text: 'Add new Jitsi link',
        onclick: async (e) => {
          const b = e.currentTarget;
          b.disabled = true;
          try {
            const r = await api('POST', '/api/calendar/jitsi', {});
            onLink(r.url, 'Jitsi');
          } catch (err) {
            notify(h, err.message, { kind: 'bad' });
          } finally {
            b.disabled = false;
          }
        },
      }),
    );
  }
  return out;
}

// ---------------------------------------------------------------- editor

/**
 * The event editor. `initial` has the editor fields ({ title, allDay, start, end, location,
 * description, attendees, alerts, repeat, calendarId }); `eventId` edits an existing event.
 * Nothing is saved until the owner presses Save. Resolves with the saved event or null.
 */
export async function openEditor(ctx, opts = {}) {
  const { h, api, busy } = ctx;
  const cal = opts.cal || (await calendarBoot(api));
  const initial = { title: '', allDay: false, location: '', description: '', attendees: [], alerts: [], repeat: 'none', calendarId: null, ...(opts.initial || {}) };
  const m = modal(h, opts.heading || (opts.eventId ? 'Edit event' : 'New event'), 'cal-editor');
  const writable = (cal.calendars || []).filter((c) => c.mayWrite);
  const fld = (label, input, hint) => {
    const id = `cal-f-${Math.random().toString(36).slice(2, 8)}`;
    input.id = id;
    const err = h('p', { class: 'error-text', hidden: true, id: `${id}-err` });
    input.setAttribute('aria-describedby', `${id}-err`);
    const wrap = h('div', { class: 'field' }, h('label', { for: id, text: label }), input, hint ? h('p', { class: 'hint', text: hint }) : null, err);
    wrap.setError = (msg) => {
      err.textContent = msg || '';
      err.hidden = !msg;
      if (msg) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    };
    return wrap;
  };
  const title = h('input', { type: 'text', name: 'title', autocomplete: 'off', maxlength: 300, value: initial.title, placeholder: 'Coffee with Ann…' });
  const allDay = h('input', { type: 'checkbox', name: 'allDay', checked: !!initial.allDay });
  const startDate = h('input', { type: 'date', name: 'startDate', value: String(initial.start || '').slice(0, 10) });
  const startTime = h('input', { type: 'time', name: 'startTime', step: 300, value: String(initial.start || '').slice(11, 16) || '09:00' });
  const endDate = h('input', { type: 'date', name: 'endDate', value: String(initial.end || initial.start || '').slice(0, 10) });
  const endTime = h('input', { type: 'time', name: 'endTime', step: 300, value: String(initial.end || '').slice(11, 16) || '09:30' });
  const repeat = h(
    'select',
    { name: 'repeat' },
    REPEAT_LABELS.map(([v, t]) => h('option', { value: v, text: t, selected: initial.repeat === v })),
    initial.repeat === 'custom' ? h('option', { value: 'keep', text: 'Custom (keep as it is)', selected: true }) : null,
  );
  const calSel = writable.length > 1 ? h('select', { name: 'calendar' }, writable.map((c) => h('option', { value: c.id, text: c.name, selected: initial.calendarId ? initial.calendarId === c.id : c.isDefault }))) : null;
  const location = h('input', { type: 'text', name: 'location', autocomplete: 'off', maxlength: 500, value: initial.location || '', placeholder: 'Room, address or meeting link…' });
  const description = h('textarea', { name: 'description', rows: 3, maxlength: 10000 });
  description.value = initial.description || '';
  const guests = h('input', { type: 'text', name: 'guests', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', inputmode: 'email', value: (initial.attendees || []).map((a) => (typeof a === 'string' ? a : a.email)).join(', '), placeholder: 'ann@example.com, bob@example.com…' });
  const alert = h('select', { name: 'alert' }, ALERT_CHOICES.map(([v, t]) => h('option', { value: v === null ? '' : String(v), text: t, selected: (initial.alerts && initial.alerts.length ? initial.alerts[0] : null) === v })));

  const titleF = fld('Title', title);
  const whenErr = h('p', { class: 'error-text', hidden: true, role: 'alert' });
  const timeRow = h(
    'div',
    { class: 'cal-when' },
    h('label', { class: 'check' }, allDay, 'All day'),
    h('div', { class: 'cal-when-row' }, h('span', { class: 'cal-lbl', text: 'Starts' }), h('label', { class: 'sr-only', text: 'Start date', for: 'x' }), startDate, startTime),
    h('div', { class: 'cal-when-row' }, h('span', { class: 'cal-lbl', text: 'Ends' }), endDate, endTime),
    whenErr,
  );
  startDate.setAttribute('aria-label', 'Start date');
  startTime.setAttribute('aria-label', 'Start time');
  endDate.setAttribute('aria-label', 'End date');
  endTime.setAttribute('aria-label', 'End time');
  timeRow.querySelector('label.sr-only').remove();
  const syncAllDay = () => {
    startTime.hidden = allDay.checked;
    endTime.hidden = allDay.checked;
  };
  allDay.addEventListener('change', syncAllDay);
  syncAllDay();
  // Moving the start keeps the length.
  let lastStart = `${startDate.value}T${startTime.value}`;
  const onStart = () => {
    const prev = Date.parse(`${lastStart}:00Z`);
    const next = Date.parse(`${startDate.value}T${startTime.value || '00:00'}:00Z`);
    const end = Date.parse(`${endDate.value}T${endTime.value || '00:00'}:00Z`);
    if (!Number.isNaN(prev) && !Number.isNaN(next) && !Number.isNaN(end)) {
      const moved = new Date(end + (next - prev)).toISOString();
      endDate.value = moved.slice(0, 10);
      endTime.value = moved.slice(11, 16);
    }
    lastStart = `${startDate.value}T${startTime.value}`;
  };
  startDate.addEventListener('change', onStart);
  startTime.addEventListener('change', onStart);

  const addLink = (url) => {
    if (!location.value.trim()) location.value = url;
    else description.value = `${description.value.trim() ? `${description.value.trim()}\n\n` : ''}Join: ${url}`;
  };
  const linkBtns = meetingLinkButtons(ctx, cal, addLink);
  const findBtn = h('button', {
    type: 'button',
    class: 'btn small',
    text: 'Find a time…',
    onclick: async () => {
      const slot = await findTime(ctx, { guests: parseGuests(guests.value), minutes: lengthMinutes() || (cal.settings && cal.settings.meetingMinutes) || 30 });
      if (!slot) return;
      allDay.checked = false;
      syncAllDay();
      startDate.value = slot.startLocal.slice(0, 10);
      startTime.value = slot.startLocal.slice(11, 16);
      endDate.value = slot.endLocal.slice(0, 10);
      endTime.value = slot.endLocal.slice(11, 16);
      lastStart = `${startDate.value}T${startTime.value}`;
    },
  });
  const lengthMinutes = () => {
    const s = Date.parse(`${startDate.value}T${startTime.value || '00:00'}:00Z`);
    const e = Date.parse(`${endDate.value}T${endTime.value || '00:00'}:00Z`);
    return Number.isNaN(s) || Number.isNaN(e) || e <= s ? 0 : Math.round((e - s) / 60_000);
  };

  const error = h('p', { class: 'error-text', role: 'alert', hidden: true });
  const cancel = h('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => m.close('') });
  const save = h('button', { type: 'submit', class: 'btn primary', text: 'Save' });
  const saveInvite = h('button', { type: 'button', class: 'btn', text: 'Save and send invites' });
  const syncInvite = () => {
    saveInvite.hidden = parseGuests(guests.value).length === 0;
  };
  guests.addEventListener('input', syncInvite);
  syncInvite();

  function payload() {
    const body = {
      title: title.value.trim(),
      allDay: allDay.checked,
      start: allDay.checked ? startDate.value : `${startDate.value}T${startTime.value}`,
      end: allDay.checked ? endDate.value : `${endDate.value}T${endTime.value}`,
      location: location.value.trim(),
      description: description.value,
      attendees: parseGuests(guests.value),
      alerts: alert.value === '' ? [] : [Number(alert.value)],
      repeat: repeat.value,
    };
    if (calSel) body.calendarId = calSel.value;
    return body;
  }
  function validate(body) {
    titleF.setError('');
    whenErr.hidden = true;
    if (!body.title) {
      titleF.setError('Give the event a title.');
      title.focus();
      return false;
    }
    const bad = (msg, el) => {
      whenErr.textContent = msg;
      whenErr.hidden = false;
      el.focus();
      return false;
    };
    if (!startDate.value) return bad('Pick a start date.', startDate);
    if (!endDate.value) return bad('Pick an end date.', endDate);
    if (body.allDay ? body.end < body.start : body.end <= body.start) return bad('The end must be after the start.', endDate);
    const raw = guests.value.split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);
    if (raw.length !== body.attendees.length) return bad('One of the guests is not an email address.', guests);
    return true;
  }
  let result = null;
  async function submit(button, invite) {
    const body = payload();
    if (!validate(body)) return;
    error.hidden = true;
    await busy(button, async () => {
      try {
        const r = opts.eventId ? await api('POST', `/api/calendar/events/${encodeURIComponent(opts.eventId)}`, body) : await api('POST', '/api/calendar/events', body);
        result = r.event;
        if (invite && r.event) {
          const sent = await api('POST', `/api/calendar/events/${encodeURIComponent(r.event.id)}/invite`, {});
          sendToast(ctx, sent.send, 'Invitations');
        } else notify(h, opts.eventId ? 'Event saved.' : 'Event added to your calendar.');
        m.close('saved');
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      }
    });
  }
  saveInvite.addEventListener('click', () => submit(saveInvite, true));
  const form = h(
    'form',
    {
      class: 'stack',
      novalidate: true,
      onsubmit: (e) => {
        e.preventDefault();
        void submit(save, false);
      },
    },
    m.heading,
    opts.note ? h('p', { class: 'muted small', text: opts.note }) : null,
    titleF,
    timeRow,
    h('div', { class: 'form-grid' }, fld('Repeat', repeat), calSel ? fld('Calendar', calSel) : null, fld('Reminder', alert)),
    fld('Location', location),
    linkBtns.length ? h('div', { class: 'row cal-left', role: 'group', 'aria-label': 'Meeting links' }, linkBtns) : null,
    fld('Guests', guests, 'Nobody is told until you press "Send invites".'),
    h('div', { class: 'row cal-left' }, findBtn),
    fld('Description', description),
    error,
    h('div', { class: 'row' }, cancel, saveInvite, save),
  );
  form.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void submit(save, false);
    }
  });
  m.dlg.append(form);
  m.open();
  title.focus();
  await m.closed;
  if (result && opts.onSaved) opts.onSaved(result);
  return result;
}

// ---------------------------------------------------------------- details

/** The details of one event, with Edit, Send invites and Delete for the owner's own events. */
export function openDetails(ctx, ev, opts = {}) {
  const { h, api, busy } = ctx;
  const cal = opts.cal || {};
  const calInfo = (cal.calendars || []).find((c) => c.id === ev.calendarId);
  const m = modal(h, ev.title || '(no title)', 'cal-details');
  const guests = (ev.attendees || []).filter((a) => !a.organizer);
  const others = guests.filter((a) => !a.isOwner);
  const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
  if (calInfo && calInfo.color) dot.style.background = calInfo.color;
  const rows = nodes(
    h('p', { class: 'cal-when-text', text: whenText(ev) }),
    ev.recurring ? h('p', { class: 'muted small', text: 'Repeats. Changes apply to every time; Delete can remove only this one.' }) : null,
    ev.location ? h('p', null, h('span', { class: 'muted', text: 'Where: ' }), linkOrText(h, ev.location)) : null,
    calInfo ? h('p', { class: 'cal-calname small' }, dot, h('span', { text: calInfo.name })) : null,
    ev.organizer && !ev.own ? h('p', { class: 'small' }, h('span', { class: 'muted', text: 'Organizer: ' }), h('span', { text: ev.organizer.name ? `${ev.organizer.name} <${ev.organizer.email}>` : ev.organizer.email })) : null,
    guests.length
      ? h('div', null, h('h3', { class: 'small muted', text: `Guests (${guests.length})` }), h('ul', { class: 'cal-guests' }, guests.map((a) => h('li', null, h('span', { text: a.name || a.email }), h('span', { class: `pill ${a.status === 'accepted' ? 'ok' : a.status === 'declined' ? 'bad' : ''}`, text: STATUS_WORDS[a.status] || a.status })))))
      : null,
    ev.description ? h('div', { class: 'cal-desc', text: ev.description }) : null,
    ev.myStatus ? h('p', { class: 'small' }, h('span', { class: 'muted', text: 'Your answer: ' }), h('span', { text: STATUS_WORDS[ev.myStatus] || ev.myStatus })) : null,
  );
  const actions = [];
  if (ev.canEdit) {
    actions.push(
      h('button', {
        type: 'button',
        class: 'btn',
        text: 'Edit…',
        onclick: async () => {
          m.close('edit');
          try {
            const full = await api('GET', `/api/calendar/events/${encodeURIComponent(ev.id)}`);
            await openEditor(ctx, {
              cal,
              eventId: ev.id,
              initial: { ...full.editor, title: ev.title, location: ev.location, description: ev.description, attendees: others, alerts: ev.alerts, calendarId: ev.calendarId },
              onSaved: opts.onChanged,
            });
          } catch (err) {
            notify(h, err.message, { kind: 'bad' });
          }
        },
      }),
    );
  }
  if (ev.own && others.length) {
    actions.push(
      h('button', {
        type: 'button',
        class: 'btn',
        text: `Send invites (${others.length})`,
        onclick: (e) =>
          busy(e.currentTarget, async () => {
            try {
              const r = await api('POST', `/api/calendar/events/${encodeURIComponent(ev.id)}/invite`, {});
              sendToast(ctx, r.send, 'Invitations');
              m.close('invited');
            } catch (err) {
              notify(h, err.message, { kind: 'bad' });
            }
          }),
      }),
    );
  }
  if (ev.own) {
    actions.push(h('button', { type: 'button', class: 'btn danger', text: 'Delete…', onclick: () => { m.close('delete'); void deleteDialog(ctx, ev, others.length, opts.onChanged); } }));
  }
  const close = h('button', { type: 'button', class: 'btn primary', text: 'Close', onclick: () => m.close('') });
  m.dlg.append(m.heading, h('div', { class: 'stack' }, rows), h('div', { class: 'row' }, actions, close));
  m.open();
  close.focus();
  return m.closed;
}

/** Delete one of the owner's events: only this time or all, and whether to tell the guests. */
async function deleteDialog(ctx, ev, guestCount, onChanged) {
  const { h, api, busy } = ctx;
  const m = modal(h, `Delete "${ev.title || 'this event'}"?`, 'cal-delete');
  const tell = guestCount ? h('input', { type: 'checkbox', name: 'tell' }) : null;
  const err = h('p', { class: 'error-text', role: 'alert', hidden: true });
  const run = (occurrence) => async (e) =>
    busy(e.currentTarget, async () => {
      try {
        const r = await api('POST', `/api/calendar/events/${encodeURIComponent(ev.id)}/delete`, { ...(occurrence ? { occurrence: ev.recurrenceId } : {}), notify: !!(tell && tell.checked && !occurrence) });
        if (r.send) sendToast(ctx, r.send, 'Cancellation');
        else notify(h, occurrence ? 'This time was removed.' : 'Event deleted.');
        m.close('deleted');
        if (onChanged) onChanged(null);
      } catch (x) {
        err.textContent = x.message;
        err.hidden = false;
      }
    });
  const cancel = h('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => m.close('') });
  m.dlg.append(
    m.heading,
    h('p', { class: 'muted', text: ev.recurring ? 'This event repeats.' : 'This cannot be undone here.' }),
    tell ? h('label', { class: 'check' }, tell, `Tell the ${guestCount} guest${guestCount === 1 ? '' : 's'} it is cancelled (sent by email after the undo window)`) : null,
    err,
    h(
      'div',
      { class: 'row' },
      cancel,
      ev.recurring && ev.recurrenceId ? h('button', { type: 'button', class: 'btn danger', text: 'Delete only this one', onclick: run(true) }) : null,
      h('button', { type: 'button', class: 'btn danger', text: ev.recurring ? 'Delete every time' : 'Delete', onclick: run(false) }),
    ),
  );
  m.open();
  cancel.focus();
  await m.closed;
}

// ---------------------------------------------------------------- Find time

/** Common free times for the owner and guests. Resolves with { startLocal, endLocal } or null. */
export async function findTime(ctx, opts = {}) {
  const { h, api, busy } = ctx;
  const m = modal(h, 'Find a time', 'cal-find');
  const guests = h('input', { type: 'text', name: 'guests', autocomplete: 'off', spellcheck: 'false', inputmode: 'email', value: (opts.guests || []).join(', '), placeholder: 'ann@example.com, bob@example.com…', 'aria-label': 'Guests' });
  const length = h('select', { name: 'minutes', 'aria-label': 'Meeting length' }, [15, 30, 45, 60, 90, 120].map((n) => h('option', { value: String(n), text: `${n} minutes`, selected: n === (opts.minutes || 30) })));
  const days = h('select', { name: 'days', 'aria-label': 'Look ahead' }, [3, 5, 7, 10, 14].map((n) => h('option', { value: String(n), text: `Next ${n} working days`, selected: n === 5 })));
  const out = h('div', { class: 'stack', 'aria-live': 'polite' });
  let picked = null;
  const search = h('button', { type: 'submit', class: 'btn primary', text: 'Search' });
  const form = h(
    'form',
    {
      class: 'stack',
      onsubmit: (e) => {
        e.preventDefault();
        void busy(search, async () => {
          try {
            const r = await api('POST', '/api/calendar/find-time', { attendees: parseGuests(guests.value), minutes: Number(length.value), days: Number(days.value) });
            const people = r.people.map((p) => h('li', null, h('span', { text: p.email }), h('span', { class: `pill ${p.known ? 'ok' : 'warn'}`, text: p.known ? 'Free/busy known' : 'Unknown: not on your mail server' })));
            const slots = r.slots.map((s) =>
              h('button', {
                type: 'button',
                class: 'btn small',
                text: `${dayText(s.startLocal.slice(0, 10))} ${timeText(s.startLocal)} – ${timeText(s.endLocal)}`,
                onclick: () => {
                  picked = s;
                  m.close('picked');
                },
              }),
            );
            out.replaceChildren(
              ...nodes(
                people.length ? h('ul', { class: 'cal-guests' }, people) : h('p', { class: 'muted small', text: 'Only your own calendar was checked.' }),
                slots.length ? h('div', { class: 'cal-slots', role: 'group', 'aria-label': 'Free times' }, slots) : h('p', { class: 'empty', text: 'No common free time in your working hours. Try more days or a shorter meeting.' }),
              ),
            );
          } catch (err) {
            out.replaceChildren(h('p', { class: 'error-text', role: 'alert', text: err.message }));
          }
        });
      },
    },
    m.heading,
    h('p', { class: 'muted small', text: `Times are in ${(bootCache && bootCache.value.timeZone) || 'your time zone'}, inside your working hours. People whose free/busy your mail server does not have are shown as unknown.` }),
    guests,
    h('div', { class: 'row cal-left cal-pickers' }, length, days, search),
    out,
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', text: 'Close', onclick: () => m.close('') })),
  );
  m.dlg.append(form);
  m.open();
  guests.focus();
  if (opts.guests && opts.guests.length) form.requestSubmit();
  await m.closed;
  return picked;
}

// ---------------------------------------------------------------- Share availability

/** Pick length, days and a meeting link, preview the text, and resolve with it (or null). */
export async function shareAvailability(ctx) {
  const { h, api } = ctx;
  let cal;
  try {
    cal = await calendarBoot(api);
  } catch (err) {
    notify(h, err.message, { kind: 'bad' });
    return null;
  }
  if (!cal.enabled) {
    notify(h, 'Your mail server does not offer a calendar.', { kind: 'bad' });
    return null;
  }
  const s = cal.settings || {};
  const m = modal(h, 'Share availability', 'cal-share');
  const length = h('select', { name: 'minutes', 'aria-label': 'Meeting length' }, [15, 30, 45, 60, 90].map((n) => h('option', { value: String(n), text: `${n} minutes`, selected: n === (s.meetingMinutes || 30) })));
  const days = h('select', { name: 'days', 'aria-label': 'Look ahead' }, [1, 2, 3, 5, 7, 10].map((n) => h('option', { value: String(n), text: `Next ${n} working day${n === 1 ? '' : 's'}`, selected: n === (s.daysAhead || 5) })));
  const link = h(
    'select',
    { name: 'link', 'aria-label': 'Meeting link' },
    h('option', { value: '', text: 'No meeting link' }),
    (s.meetingLinks || []).map((l) => h('option', { value: l.url, text: `${l.name} link` })),
    s.jitsi && s.jitsi.enabled ? h('option', { value: 'jitsi', text: 'New Jitsi link' }) : null,
  );
  const preview = h('textarea', { rows: 8, readonly: true, 'aria-label': 'Text to insert' });
  const note = h('p', { class: 'muted small', 'aria-live': 'polite' });
  let jitsi = null;
  let token = 0;
  async function refresh() {
    const my = ++token;
    note.textContent = 'Checking your calendar…';
    try {
      let url = link.value;
      if (url === 'jitsi') {
        if (!jitsi) jitsi = (await api('POST', '/api/calendar/jitsi', {})).url;
        url = jitsi;
      }
      const q = new URLSearchParams({ minutes: length.value, days: days.value });
      if (url) q.set('link', url);
      const r = await api('GET', `/api/calendar/availability?${q}`);
      if (my !== token) return;
      preview.value = r.text;
      note.textContent = r.source === 'server' ? 'From your free/busy on the mail server, inside your working hours.' : 'From the events in your calendar, inside your working hours.';
    } catch (err) {
      if (my !== token) return;
      note.textContent = err.message;
    }
  }
  for (const el of [length, days, link]) el.addEventListener('change', refresh);
  let text = null;
  const insert = h('button', { type: 'button', class: 'btn primary', text: 'Insert', onclick: () => { text = preview.value; m.close('insert'); } });
  m.dlg.append(m.heading, h('div', { class: 'stack' }, h('div', { class: 'row cal-left cal-pickers' }, length, days, link), preview, note), h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => m.close('') }), insert));
  m.open();
  length.focus();
  void refresh();
  await m.closed;
  return text && text.trim() ? text : null;
}

// ---------------------------------------------------------------- invitation card

export function isCalendarAttachment(a) {
  return a && (a.type === 'text/calendar' || a.type === 'application/ics' || /\.ics$/i.test(a.name || ''));
}

/** The card above an invitation email: when, organizer, conflicts, and Accept / Maybe / Decline. */
export function inviteCard(ctx, message) {
  const { h, api } = ctx;
  const att = (message.attachments || []).find(isCalendarAttachment);
  const el = h('section', { class: 'cal-invite', 'aria-label': 'Invitation', 'aria-busy': 'true' }, h('p', { class: 'muted small', text: 'Reading the invitation…' }));
  if (!att) return null;
  async function load() {
    let r;
    try {
      r = await api('GET', `/api/calendar/invite?emailId=${encodeURIComponent(message.id)}&blobId=${encodeURIComponent(att.blobId)}`);
    } catch (err) {
      el.removeAttribute('aria-busy');
      if (err.status === 404 || err.status === 409) {
        el.remove();
        return;
      }
      el.replaceChildren(h('p', { class: 'muted small', text: `The invitation could not be read: ${err.message}` }));
      return;
    }
    el.removeAttribute('aria-busy');
    const ev = r.event;
    const buttons = r.canRespond
      ? [['accepted', 'Accept'], ['tentative', 'Maybe'], ['declined', 'Decline']].map(([status, label]) =>
          h('button', {
            type: 'button',
            class: `btn small${r.myStatus === status ? ' primary' : ''}`,
            'aria-pressed': r.myStatus === status ? 'true' : 'false',
            text: label,
            onclick: async (e) => {
              const b = e.currentTarget;
              for (const x of el.querySelectorAll('button')) x.disabled = true;
              b.setAttribute('aria-busy', 'true');
              try {
                const res = await api('POST', '/api/calendar/invite/respond', { emailId: message.id, blobId: att.blobId, status });
                sendToast(ctx, res.send, `${label} reply to ${ev.organizer ? ev.organizer.email : 'the organizer'}`);
                await load();
                if (ctx.onCalendarChanged) ctx.onCalendarChanged();
              } catch (err) {
                notify(h, err.message, { kind: 'bad' });
                for (const x of el.querySelectorAll('button')) x.disabled = false;
                b.removeAttribute('aria-busy');
              }
            },
          }),
        )
      : [];
    const calLink = h('a', { class: 'btn ghost small', href: `#/calendar?view=day&date=${encodeURIComponent((ev.startLocal || '').slice(0, 10))}`, text: 'Open in Calendar' });
    el.replaceChildren(
      ...nodes(
        h('div', { class: 'cal-invite-head' }, h('strong', { text: r.method === 'cancel' ? `Cancelled: ${ev.title || 'Event'}` : ev.title || 'Invitation' }), r.myStatus && r.myStatus !== 'needs-action' ? h('span', { class: `pill ${r.myStatus === 'accepted' ? 'ok' : r.myStatus === 'declined' ? 'bad' : 'warn'}`, text: STATUS_WORDS[r.myStatus] || r.myStatus }) : null),
        h(
          'dl',
          { class: 'kv' },
          h('dt', { text: 'When' }),
          h('dd', { text: whenText(ev) }),
          ev.location ? [h('dt', { text: 'Where' }), h('dd', null, linkOrText(h, ev.location))] : null,
          ev.organizer ? [h('dt', { text: 'Organizer' }), h('dd', { text: ev.organizer.name ? `${ev.organizer.name} <${ev.organizer.email}>` : ev.organizer.email })] : null,
        ),
        r.conflicts && r.conflicts.length
          ? h('p', { class: 'small cal-conflict', role: 'note' }, h('span', { text: 'Overlaps with: ' }), r.conflicts.map((c, i) => h('span', { text: `${i ? ', ' : ''}${c.title || '(no title)'}${c.allDay ? '' : ` (${timeText(c.startLocal)} – ${timeText(c.endLocal)})`}` })))
          : null,
        r.why ? h('p', { class: 'muted small', text: r.why }) : null,
        h('div', { class: 'row cal-left' }, buttons, calLink),
        r.canRespond ? h('p', { class: 'hint', text: 'Your answer goes to the organizer by email after the undo window.' }) : null,
      ),
    );
  }
  void load();
  return el;
}

// ---------------------------------------------------------------- agenda strip

/** "Today" in the inbox's drawer. Returns { el, refresh }. */
export function agendaStrip(ctx) {
  const { h, api } = ctx;
  const list = h('ul', { class: 'cal-agenda-list' });
  const head = h('h2', { class: 'nav-title' }, h('a', { href: '#/calendar', text: 'Today' }));
  const el = h('section', { class: 'cal-agenda', 'aria-label': "Today's agenda", hidden: true }, head, list);
  async function refresh() {
    let r;
    try {
      r = await api('GET', '/api/calendar/agenda');
    } catch {
      el.hidden = true;
      return;
    }
    if (!r.enabled) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    const now = nowLocal(r.timeZone);
    const events = (r.events || []).filter((e) => e.status !== 'cancelled');
    const nextIdx = events.findIndex((e) => !e.allDay && e.endLocal > now);
    if (events.length === 0) {
      list.replaceChildren(h('li', { class: 'muted small', text: 'Nothing on your calendar today.' }));
      return;
    }
    const items = nodes(
      events.slice(0, 6).map((e, i) => {
        const past = !e.allDay && e.endLocal <= now;
        const a = h(
          'a',
          { href: `#/calendar?view=day&date=${encodeURIComponent(r.today)}`, class: `${past ? 'past' : ''}${i === nextIdx ? ' next' : ''}`, title: e.title },
          h('span', { class: 'time', text: e.allDay ? 'All day' : timeText(e.startLocal) }),
          h('span', { class: 'name', text: e.title || '(no title)' }),
        );
        if (i === nextIdx) a.setAttribute('aria-label', `Next: ${e.title}, ${timeText(e.startLocal)}`);
        return h('li', null, a);
      }),
      events.length > 6 ? h('li', null, h('a', { href: '#/calendar?view=day', class: 'muted small', text: `${events.length - 6} more…` })) : null,
    );
    list.replaceChildren(...items);
  }
  void refresh();
  return { el, refresh };
}

/** Instant Event: the AI proposes an event from the open thread; the owner edits and saves it. */
export async function instantEvent(ctx, threadId) {
  const { h, api } = ctx;
  const t = notify(h, 'Reading the conversation for an event…', { sticky: true });
  let r;
  try {
    const cal = await calendarBoot(api);
    if (!cal.enabled) throw new Error('Your mail server does not offer a calendar.');
    r = await api('POST', '/api/calendar/ai/instant-event', { threadId });
  } catch (err) {
    notify(h, `Instant Event: ${err.message}`, { kind: 'bad' });
    return null;
  } finally {
    t.close();
  }
  const p = r.proposal;
  return openEditor(ctx, {
    heading: 'New event from this email',
    note: 'Suggested by AI from the conversation. Check it: nothing is added until you press Save, and nobody is invited until you send invites.',
    initial: { title: p.title, allDay: p.allDay, start: p.start, end: p.end, location: p.location, description: p.description, attendees: p.attendees, alerts: [], repeat: 'none' },
    onSaved: ctx.onCalendarChanged,
  });
}

