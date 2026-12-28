// Calendar write tool. list_events and find_free_time are read tools (read.ts).

import { ToolError } from '../errors.ts';
import { auditNonEmail, optionalString, requireString, stringArray, validateEmailList } from './common.ts';
import type { AgentTool } from './types.ts';

function requireIso(value: string, field: string): number {
  if (!/(Z|[+-]\d\d:?\d\d)$/i.test(value)) throw new ToolError(`${field} must be an ISO 8601 timestamp with timezone`);
  const ts = Date.parse(value);
  if (Number.isNaN(ts)) throw new ToolError(`${field} must be a valid ISO 8601 timestamp`);
  return ts;
}

export const createEventTool: AgentTool = {
  name: 'create_event',
  description: 'Create a calendar event (title, start, end, optional description, location and attendees). Requires a calendar-capable mail server.',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 300 },
      start: { type: 'string', minLength: 10, maxLength: 64 },
      end: { type: 'string', minLength: 10, maxLength: 64 },
      description: { type: 'string', maxLength: 5000 },
      location: { type: 'string', maxLength: 500 },
      attendees: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, maxItems: 50 },
    },
    required: ['title', 'start', 'end'],
    additionalProperties: false,
  },
  async execute(ctx, args) {
    const title = requireString(args, 'title', { max: 300 });
    const start = requireString(args, 'start', { max: 64 });
    const end = requireString(args, 'end', { max: 64 });
    const startTs = requireIso(start, 'start');
    const endTs = requireIso(end, 'end');
    if (endTs <= startTs) throw new ToolError('end must be after start');
    const description = optionalString(args, 'description', { max: 5000 });
    const location = optionalString(args, 'location', { max: 500 });
    const attendees = validateEmailList(stringArray(args, 'attendees', { max: 50 }), 'attendees');
    const caps = await ctx.mail.capabilities();
    if (!caps.calendars) throw new ToolError('Calendar is not supported by this mail server.');
    const event = await ctx.mail.createCalendarEvent({
      title,
      start: new Date(startTs).toISOString(),
      end: new Date(endTs).toISOString(),
      ...(description !== undefined ? { description } : {}),
      ...(location !== undefined ? { location } : {}),
      ...(attendees.length > 0 ? { attendees } : {}),
    });
    const auditId = auditNonEmail(ctx, {
      toolName: 'create_event',
      emailId: null,
      previousState: null,
      newState: { event_id: event.id, title: event.title, start: event.start, end: event.end, attendees: event.attendees ?? [] },
      undoable: false,
    });
    return {
      data: {
        status: 'created',
        event_id: event.id,
        event,
        audit_id: auditId,
        note: 'Calendar event created.',
      },
      summary: `create calendar event "${title}" ${event.start} - ${event.end}`,
      auditId,
    };
  },
};

export const calendarTools: AgentTool[] = [createEventTool];
