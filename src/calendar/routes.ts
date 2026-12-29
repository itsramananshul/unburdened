// HTTP routes for the calendar, mounted by the dashboard server under /api/calendar (signed in
// only; state-changing requests already passed the server's Origin check).

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MailRouteDeps } from '../inbox/routes.ts';
import { InboxError, type InboxService } from '../inbox/service.ts';
import { CalendarService } from './service.ts';

/** One calendar per inbox service (a reload makes a new service). */
const calFor = new WeakMap<InboxService, CalendarService>();
export function calendarFor(inbox: InboxService): CalendarService {
  let c = calFor.get(inbox);
  if (!c) {
    c = new CalendarService(inbox);
    calFor.set(inbox, c);
  }
  return c;
}

const EVENT_RE = /^\/api\/calendar\/events\/([^/]{1,256})(\/delete|\/invite)?$/;

/** Signed-in routes under /api/calendar. Returns false when the path is not a calendar route. */
export async function handleCalendarRoute(req: IncomingMessage, res: ServerResponse, method: string, url: URL, deps: MailRouteDeps): Promise<boolean> {
  const path = url.pathname;
  if (!path.startsWith('/api/calendar/')) return false;
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (site === 'cross-site' || site === 'same-site') {
    req.resume();
    deps.sendJson(res, 403, { error: 'This request did not come from the dashboard page.' });
    return true;
  }
  const inbox = deps.inbox;
  if (!inbox) {
    req.resume();
    deps.sendJson(res, 503, { error: deps.reason || 'The inbox is not available yet.', unavailable: true });
    return true;
  }
  const cal = calendarFor(inbox);
  const q = url.searchParams;
  const ok = (body: unknown) => deps.sendJson(res, 200, body);
  const route = `${method} ${path}`;
  try {
    switch (route) {
      case 'GET /api/calendar/bootstrap':
        return ok(await cal.bootstrap()), true;
      case 'GET /api/calendar/events':
        return ok(await cal.events(q.get('from'), q.get('to'))), true;
      case 'POST /api/calendar/events':
        return ok(await cal.createEvent(await deps.readJson(req))), true;
      case 'GET /api/calendar/agenda':
        return ok(await cal.agenda()), true;
      case 'GET /api/calendar/invite':
        return ok(await cal.invite(q.get('emailId'), q.get('blobId'))), true;
      case 'POST /api/calendar/invite/respond':
        return ok(await cal.respond(await deps.readJson(req))), true;
      case 'GET /api/calendar/availability':
        return ok(await cal.availability({ minutes: q.get('minutes'), days: q.get('days'), buffer: q.get('buffer'), link: q.get('link') })), true;
      case 'POST /api/calendar/find-time':
        return ok(await cal.findTime(await deps.readJson(req))), true;
      case 'POST /api/calendar/jitsi':
        req.resume();
        return ok(cal.jitsi()), true;
      case 'POST /api/calendar/ai/instant-event':
        return ok(await cal.instantEvent(await deps.readJson(req))), true;
    }
    const m = EVENT_RE.exec(path);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (method === 'GET' && !m[2]) return ok(await cal.event(id)), true;
      if (method === 'POST' && !m[2]) return ok(await cal.updateEvent(id, await deps.readJson(req))), true;
      if (method === 'POST' && m[2] === '/delete') return ok(await cal.deleteEvent(id, await deps.readJson(req))), true;
      if (method === 'POST' && m[2] === '/invite') return ok(await cal.sendInvites(id)), true;
    }
    req.resume();
    deps.sendJson(res, 404, { error: 'Not found.' });
    return true;
  } catch (err) {
    if (err instanceof InboxError) {
      deps.sendJson(res, err.status, { error: err.message });
      return true;
    }
    if (err instanceof URIError) {
      deps.sendJson(res, 400, { error: 'Bad request.' });
      return true;
    }
    if (deps.isHttpError(err)) throw err;
    const message = deps.redact((err as Error).message ?? String(err));
    deps.log(`calendar: ${route} failed: ${message}\n`);
    deps.sendJson(res, 502, { error: `The mail server request failed: ${message.slice(0, 300)}` });
    return true;
  }
}
