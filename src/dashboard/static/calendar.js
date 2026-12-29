// The Calendar page: day, week and month views of the owner's calendars, in the owner's time
// zone (config "timezone"), with show/hide per calendar, a current-time line and keys.
// Everything the server sends goes on the page with textContent.

import { calendarBoot, findTime, notify, openDetails, openEditor } from './calendar-ui.js';
import {
  CALENDAR_BINDINGS,
  HIDDEN_KEY,
  VIEWS,
  dateMs,
  dayText,
  hourText,
  layoutDay,
  minutesOf,
  newEventTimes,
  nowLocal,
  onDay,
  rangeFor,
  stepAnchor,
  timeText,
  titleFor,
} from './calendar-util.js';
import { nodes } from './inbox-dom.js';

const HOUR_PX = 48;

function readHidden() {
  try {
    const v = JSON.parse(localStorage.getItem(HIDDEN_KEY) || '[]');
    return new Set(Array.isArray(v) ? v.map(String) : []);
  } catch {
    return new Set();
  }
}

function keyName(k) {
  return k
    .split(' ')
    .map((p) => ({ arrowright: '→', arrowleft: '←', arrowdown: '↓', arrowup: '↑', enter: 'Enter' })[p] || p)
    .join(' then ');
}

export async function mountCalendar(root, params, ui) {
  const { h, api, banner, pageHead } = ui;
  const ctx = { ...ui, onCalendarChanged: () => load() };
  let cal;
  try {
    cal = await calendarBoot(api, true);
  } catch (err) {
    if (err.status === 409) cal = { enabled: false };
    else throw err;
  }
  if (!cal.enabled) {
    root.append(pageHead('Calendar'), banner('warn', 'No calendar on your mail server.', 'Your mail server does not offer JMAP calendars (urn:ietf:params:jmap:calendars), so there is nothing to show here.'));
    return null;
  }
  ctx.cal = cal;
  root.classList.add('calendar-page');
  const zone = cal.timeZone;
  const colors = new Map((cal.calendars || []).map((c) => [c.id, c.color || null]));
  const state = {
    view: VIEWS.includes(params.get('view')) ? params.get('view') : 'week',
    anchor: dateMs(params.get('date')) !== null ? params.get('date') : cal.today,
    hidden: readHidden(),
    events: [],
    ordered: [],
    selected: -1,
    token: 0,
    scrolled: false,
  };
  // A phone shows three days in week view so event names stay readable.
  const narrowMq = window.matchMedia('(max-width: 599px)');
  const weekDays = () => (narrowMq.matches ? 3 : 7);
  const rangeNow = () => rangeFor(state.view, state.anchor, 1, weekDays());

  // ---------- layout ----------
  const titleEl = h('h1', { class: 'cal-title', tabindex: '-1', 'aria-live': 'polite' });
  const viewBtns = VIEWS.map((v) =>
    h('button', { type: 'button', class: 'cal-view', 'data-view': v, 'aria-pressed': 'false', text: v[0].toUpperCase() + v.slice(1), title: `${v[0].toUpperCase() + v.slice(1)} view (${v[0]})`, onclick: () => go({ view: v }) }),
  );
  const toolbar = h(
    'div',
    { class: 'cal-toolbar', role: 'toolbar', 'aria-label': 'Calendar controls' },
    h(
      'div',
      { class: 'cal-nav' },
      h('button', { type: 'button', class: 'btn ghost small', text: 'Today', title: 'Today (t)', onclick: () => go({ anchor: today() }) }),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Previous', title: 'Previous (k)', text: '‹', onclick: () => go({ anchor: stepAnchor(state.view, state.anchor, -1, weekDays()) }) }),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Next', title: 'Next (j)', text: '›', onclick: () => go({ anchor: stepAnchor(state.view, state.anchor, 1, weekDays()) }) }),
    ),
    h(
      'div',
      { class: 'cal-actions' },
      h('div', { class: 'cal-views', role: 'group', 'aria-label': 'View' }, viewBtns),
      h('button', { type: 'button', class: 'btn ghost small', text: 'Find a time…', onclick: () => findTime(ctx, { minutes: cal.settings.meetingMinutes }).then((slot) => slot && newEvent({ start: slot.startLocal, end: slot.endLocal })) }),
      h('button', { type: 'button', class: 'btn primary small', text: 'New event', title: 'New event (c)', onclick: () => newEvent() }),
    ),
  );
  const calList = h('ul', { class: 'cal-list' });
  const side = h('aside', { class: 'cal-side', 'aria-label': 'Calendars' }, h('h2', { text: 'Calendars' }), calList, h('p', { class: 'muted small', text: `Times in ${zone}.` }), h('p', { class: 'muted small' }, h('button', { type: 'button', class: 'linklike', text: 'Keyboard shortcuts', onclick: () => help() })));
  const body = h('div', { class: 'cal-body' });
  const status = h('p', { class: 'muted small cal-status', 'aria-live': 'polite' });
  root.append(h('div', { class: 'cal-header' }, titleEl, toolbar), h('div', { class: 'cal-layout' }, side, h('div', { class: 'cal-main' }, status, body)));

  function renderCalendars() {
    calList.replaceChildren(
      ...(cal.calendars || []).map((c) => {
        const box = h('input', {
          type: 'checkbox',
          checked: !state.hidden.has(c.id),
          onchange: (e) => {
            if (e.currentTarget.checked) state.hidden.delete(c.id);
            else state.hidden.add(c.id);
            try {
              localStorage.setItem(HIDDEN_KEY, JSON.stringify([...state.hidden]));
            } catch {
              /* private mode: the choice lasts for this page only */
            }
            render();
          },
        });
        const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
        if (c.color) dot.style.setProperty('--cal-color', c.color);
        return h('li', null, h('label', { class: 'check' }, box, dot, h('span', { class: 'cal-name', text: c.name }), c.mayWrite ? null : h('span', { class: 'muted small', text: '(read-only)' })));
      }),
    );
  }

  // ---------- data ----------
  const today = () => nowLocal(zone).slice(0, 10);

  async function load() {
    const r = rangeNow();
    const my = ++state.token;
    status.textContent = 'Loading…';
    try {
      const res = await api('GET', `/api/calendar/events?from=${r.from}&to=${r.to}`);
      if (my !== state.token) return;
      state.events = res.events || [];
      status.textContent = '';
    } catch (err) {
      if (my !== state.token) return;
      status.textContent = `Could not load events: ${err.message}`;
    }
    render();
  }

  function visible() {
    return state.events.filter((e) => !state.hidden.has(e.calendarId) && e.status !== 'cancelled');
  }

  function go(change) {
    const before = `${state.view}|${state.anchor}`;
    Object.assign(state, change);
    history.replaceState(null, '', `#/calendar?view=${state.view}&date=${state.anchor}`);
    state.selected = -1;
    state.scrolled = false;
    if (`${state.view}|${state.anchor}` !== before) {
      render();
      void load();
    } else render();
  }

  function newEvent(at) {
    let times = at;
    if (!times) {
      const r = rangeNow();
      const d = state.view === 'day' || r.days.includes(today()) ? (state.view === 'day' ? state.anchor : today()) : r.days[0];
      const now = nowLocal(zone);
      const workStart = minutesOf(`T${cal.settings.workStart}`);
      const mins = d === now.slice(0, 10) ? Math.max(workStart, minutesOf(now) + 15) : workStart;
      times = newEventTimes(d, mins, cal.settings.meetingMinutes);
    }
    return openEditor(ctx, { cal, initial: { start: times.start, end: times.end, allDay: !!times.allDay }, onSaved: () => load() });
  }

  const keyOf = (ev) => `${ev.id}|${ev.recurrenceId || ''}`;

  function eventButton(ev, cls, label) {
    const b = h('button', {
      type: 'button',
      class: `cal-ev ${cls}${ev.myStatus === 'tentative' || ev.myStatus === 'needs-action' ? ' tentative' : ''}${ev.myStatus === 'declined' ? ' declined' : ''}`,
      'data-key': keyOf(ev),
      'aria-label': `${ev.title || '(no title)'}, ${ev.allDay ? 'all day' : `${timeText(ev.startLocal)} to ${timeText(ev.endLocal)}`}${ev.location ? `, ${ev.location}` : ''}`,
      onclick: (e) => {
        e.stopPropagation();
        state.selected = state.ordered.findIndex((x) => keyOf(x) === keyOf(ev));
        void openDetails(ctx, ev, { cal, onChanged: () => load() });
      },
    }, label);
    const color = colors.get(ev.calendarId);
    if (color) b.style.setProperty('--cal-color', color);
    return b;
  }

  // ---------- views ----------
  function render() {
    titleEl.textContent = titleFor(state.view, state.anchor, 1, weekDays());
    for (const b of viewBtns) b.setAttribute('aria-pressed', b.dataset.view === state.view ? 'true' : 'false');
    const r = rangeNow();
    const evs = visible();
    state.ordered = [...evs].sort((a, b) => a.startLocal.localeCompare(b.startLocal) || Number(b.allDay) - Number(a.allDay));
    const old = body.querySelector('.cal-scroll');
    const keep = old && state.scrolled ? old.scrollTop : null;
    body.className = `cal-body view-${state.view}`;
    if (state.view === 'month') body.replaceChildren(monthView(r, evs));
    else body.replaceChildren(...timeView(r, evs));
    const scroller = body.querySelector('.cal-scroll');
    if (scroller && keep !== null) scroller.scrollTop = keep;
    if (!state.scrolled && state.view !== 'month') scrollToDay(r, 0);
    if (state.selected >= 0) focusSelected();
  }

  /** First look at a day or week: scroll to the working day (once the page is on screen). */
  function scrollToDay(r, tries) {
    if (!body.isConnected) {
      if (tries < 60) requestAnimationFrame(() => scrollToDay(r, tries + 1));
      return;
    }
    if (state.scrolled) return;
    state.scrolled = true;
    const scroller = body.querySelector('.cal-scroll');
    if (!scroller) return;
    const now = nowLocal(zone);
    // From just before the working day, or from a little before now when that is later.
    const work = minutesOf(`T${cal.settings.workStart}`) - 30;
    const startMin = r.days.includes(now.slice(0, 10)) ? Math.max(work, minutesOf(now) - 90) : work;
    scroller.scrollTop = Math.max(0, (startMin / 60) * HOUR_PX);
  }

  function timeView(r, evs) {
    const now = nowLocal(zone);
    const todayStr = now.slice(0, 10);
    const head = h(
      'div',
      { class: 'cal-head' },
      h('div', { class: 'cal-gutter' }),
      r.days.map((d) =>
        h(
          'button',
          { type: 'button', class: `cal-dayname${d === todayStr ? ' today' : ''}`, 'aria-label': `${dayText(d, { weekday: 'long', month: 'long', day: 'numeric' })}${d === todayStr ? ', today' : ''}`, onclick: () => go({ view: 'day', anchor: d }) },
          h('span', { class: 'wd', text: dayText(d, { weekday: 'short' }) }),
          h('span', { class: 'num', text: String(Number(d.slice(8, 10))) }),
        ),
      ),
    );
    const allDay = h(
      'div',
      { class: 'cal-allday' },
      h('div', { class: 'cal-gutter small muted', text: 'All day' }),
      r.days.map((d) => h('div', { class: 'cal-allday-cell' }, evs.filter((e) => e.allDay && onDay(e, d)).map((e) => eventButton(e, 'chip', h('span', { class: 'name', text: e.title || '(no title)' }))))),
    );
    const hours = h('div', { class: 'cal-hours', 'aria-hidden': 'true' }, Array.from({ length: 24 }, (_, i) => h('div', { class: 'cal-hour', text: i === 0 ? '' : hourText(i) })));
    const cols = r.days.map((d) => {
      const col = h('div', {
        class: `cal-col${d === todayStr ? ' today' : ''}`,
        role: 'group',
        'aria-label': dayText(d, { weekday: 'long', month: 'long', day: 'numeric' }),
        onclick: (e) => {
          if (e.target !== col) return;
          const rect = col.getBoundingClientRect();
          const mins = ((e.clientY - rect.top) / HOUR_PX) * 60;
          void openEditor(ctx, { cal, initial: newEventTimes(d, mins - 15, cal.settings.meetingMinutes), onSaved: () => load() });
        },
      });
      const laid = layoutDay(evs, d);
      for (const it of laid) {
        const ev = it.ev;
        const short = it.end - it.start < 45;
        const name = ev.title || '(no title)';
        const times = `${timeText(ev.startLocal)} – ${timeText(ev.endLocal)}`;
        const b = eventButton(ev, 'block', [h('span', { class: 'name', text: name }), h('span', { class: 'time', text: short ? timeText(ev.startLocal) : times }), ev.location ? h('span', { class: 'where', text: ev.location }) : null]);
        b.style.top = `${(it.start / 60) * HOUR_PX}px`;
        const tall = Math.max(narrowMq.matches ? 28 : 20, ((it.end - it.start) / 60) * HOUR_PX - 2);
        b.style.height = `${tall}px`;
        // Not enough height for every line: drop the location first, then the time, so nothing is cut in half.
        if (!short && tall < 62) b.classList.add('tight');
        if (!short && tall < 42) b.classList.add('tiny');
        // Overlapping events sit side by side. Where one starts half an hour or more after the
        // other, they lie partly on top of each other instead: both names stay readable.
        const clash = laid.filter((o) => o !== it && o.start < it.end && o.end > it.start);
        const right = clash.filter((o) => o.col > it.col);
        const before = clash.filter((o) => o.col < it.col);
        const from = before.length && before.every((o) => o.start <= it.start - 30) ? it.col - 0.4 : it.col;
        const to = right.length === 0 ? it.cols : right.every((o) => o.start >= it.start + 30) ? Math.min(it.cols, it.col + 1.7) : it.col + 1;
        b.style.left = `${(from / it.cols) * 100}%`;
        b.style.width = `calc(${((to - from) / it.cols) * 100}% - 4px)`;
        b.title = `${name}, ${times}`;
        if (short) b.classList.add('short');
        col.append(b);
      }
      if (d === todayStr) {
        const line = h('div', { class: 'cal-now', 'aria-hidden': 'true' });
        line.style.top = `${(minutesOf(now) / 60) * HOUR_PX}px`;
        col.append(line);
      }
      return col;
    });
    // Header rows scroll with the grid (sticky), so the columns line up beside the scrollbar.
    const scroll = h('div', { class: 'cal-scroll' }, h('div', { class: 'cal-sticky' }, head, allDay), h('div', { class: 'cal-grid' }, hours, cols));
    body.style.setProperty('--cal-days', String(r.days.length));
    return nodes(scroll);
  }

  function monthView(r, evs) {
    const todayStr = today();
    const month = state.anchor.slice(0, 7);
    const names = r.days.slice(0, 7).map((d) => h('div', { class: 'cal-mname', text: dayText(d, { weekday: 'short' }) }));
    const cells = r.days.map((d) => {
      const list = evs.filter((e) => onDay(e, d)).sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.startLocal.localeCompare(b.startLocal));
      const shown = list.slice(0, 3);
      return h(
        'div',
        { class: `cal-cell${d.slice(0, 7) !== month ? ' other' : ''}${d === todayStr ? ' today' : ''}` },
        h('button', { type: 'button', class: 'cal-date', text: String(Number(d.slice(8, 10))), 'aria-label': `${dayText(d, { weekday: 'long', month: 'long', day: 'numeric' })}${d === todayStr ? ', today' : ''}, ${list.length} event${list.length === 1 ? '' : 's'}`, onclick: () => go({ view: 'day', anchor: d }) }),
        shown.map((e) => eventButton(e, 'chip', [e.allDay ? null : h('span', { class: 'time', text: timeText(e.startLocal) }), h('span', { class: 'name', text: e.title || '(no title)' })])),
        list.length > 3 ? h('button', { type: 'button', class: 'cal-more', text: `${list.length - 3} more`, onclick: () => go({ view: 'day', anchor: d }) }) : null,
      );
    });
    return h('div', { class: 'cal-month' }, names, cells);
  }

  function focusSelected() {
    const ev = state.ordered[state.selected];
    if (!ev) return;
    const b = body.querySelector(`[data-key="${CSS.escape(keyOf(ev))}"]`);
    if (b) {
      b.focus({ preventScroll: false });
      b.scrollIntoView({ block: 'nearest' });
    }
  }

  // ---------- keys ----------
  function help() {
    const rows = [];
    for (const b of CALENDAR_BINDINGS) {
      const k = `${b.action}`;
      const prev = rows.find((x) => x.action === k);
      if (prev) prev.keys.push(b.keys);
      else rows.push({ action: k, label: b.label, keys: [b.keys] });
    }
    const dlg = h('dialog', { class: 'cal-dialog', 'aria-labelledby': 'cal-help-t' });
    const close = h('button', { type: 'button', class: 'btn primary', text: 'Close', onclick: () => dlg.close() });
    dlg.append(
      h('h2', { id: 'cal-help-t', text: 'Calendar keys' }),
      h('dl', { class: 'cal-keys' }, rows.map((r) => [h('dt', null, r.keys.map((k, i) => [i ? ' or ' : '', h('kbd', { text: keyName(k) })])), h('dd', { text: r.label })])),
      h('div', { class: 'row' }, close),
    );
    const opener = document.activeElement;
    dlg.addEventListener('close', () => {
      dlg.remove();
      if (opener && opener.isConnected) opener.focus();
    });
    document.body.append(dlg);
    dlg.showModal();
    close.focus();
  }

  let pending = '';
  let pendingTimer = null;
  function run(action) {
    switch (action) {
      case 'today':
        return go({ anchor: today() });
      case 'view-day':
        return go({ view: 'day' });
      case 'view-week':
        return go({ view: 'week' });
      case 'view-month':
        return go({ view: 'month' });
      case 'next':
        return go({ anchor: stepAnchor(state.view, state.anchor, 1, weekDays()) });
      case 'prev':
        return go({ anchor: stepAnchor(state.view, state.anchor, -1, weekDays()) });
      case 'next-event':
      case 'prev-event': {
        if (!state.ordered.length) return undefined;
        const dir = action === 'next-event' ? 1 : -1;
        state.selected = state.selected < 0 ? (dir > 0 ? 0 : state.ordered.length - 1) : Math.min(state.ordered.length - 1, Math.max(0, state.selected + dir));
        return focusSelected();
      }
      case 'open': {
        const ev = state.ordered[state.selected];
        return ev ? openDetails(ctx, ev, { cal, onChanged: () => load() }) : undefined;
      }
      case 'new':
        return newEvent();
      case 'go-inbox':
        window.location.hash = '#/inbox';
        return undefined;
      case 'help':
        return help();
      default:
        return undefined;
    }
  }
  function onKey(e) {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.querySelector('dialog[open]')) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    const key = e.key.toLowerCase();
    // Enter on a focused button or link already clicks it.
    if (key === 'enter' && t && /^(BUTTON|A)$/.test(t.tagName)) return;
    const seq = pending ? `${pending} ${key}` : key;
    const hit = CALENDAR_BINDINGS.find((b) => b.keys === seq);
    if (hit) {
      e.preventDefault();
      pending = '';
      clearTimeout(pendingTimer);
      void run(hit.action);
      return;
    }
    if (!pending && CALENDAR_BINDINGS.some((b) => b.keys.startsWith(`${key} `))) {
      e.preventDefault();
      pending = key;
      clearTimeout(pendingTimer);
      pendingTimer = setTimeout(() => (pending = ''), 1200);
      return;
    }
    pending = '';
  }
  document.addEventListener('keydown', onKey);

  // ---------- live updates ----------
  let es = null;
  if ('EventSource' in window) {
    es = new EventSource('/api/mail/events');
    es.addEventListener('calendar', () => load());
    es.addEventListener('changed', () => load());
  }
  const tick = setInterval(() => {
    if (document.hidden) return;
    const line = body.querySelector('.cal-now');
    if (line) line.style.top = `${(minutesOf(nowLocal(zone)) / 60) * HOUR_PX}px`;
  }, 30_000);
  const poll = setInterval(() => {
    if (!document.hidden) void load();
  }, 120_000);
  // Phone width crossed 600px: week view switches between 3 and 7 days, so reload the range.
  const onNarrow = () => {
    state.scrolled = false;
    render();
    void load();
  };
  narrowMq.addEventListener('change', onNarrow);

  renderCalendars();
  history.replaceState(null, '', `#/calendar?view=${state.view}&date=${state.anchor}`);
  render();
  await load();

  return {
    update(p) {
      const view = VIEWS.includes(p.get('view')) ? p.get('view') : state.view;
      const anchor = dateMs(p.get('date')) !== null ? p.get('date') : state.anchor;
      go({ view, anchor });
    },
    cleanup() {
      document.removeEventListener('keydown', onKey);
      narrowMq.removeEventListener('change', onNarrow);
      clearInterval(tick);
      clearInterval(poll);
      clearTimeout(pendingTimer);
      if (es) es.close();
    },
  };
}

