// undo: reverse an earlier change made by the assistant (a move, tag, folder change, bulk
// action or a send still held in the undo-send window), using the audit log.

import { AgentError } from '../errors.ts';
import { ToolError } from '../errors.ts';
import type { AgentTool, AgentToolOutcome } from './types.ts';

/** Only changes this recent are picked when no audit id is given ("undo that"). */
const RECENT_MS = 24 * 60 * 60 * 1000;

export const undoTool: AgentTool = {
  name: 'undo',
  description:
    'Undo an earlier change made by the assistant: a move, archive, trash, spam, read/flag change, tag or label change, folder create/rename/move, a bulk action, or a send that is still held in the undo-send window. Give audit_id (from an earlier tool result) to undo that change; without it, the most recent change that can still be undone is reversed.',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: { audit_id: { type: 'integer', minimum: 1 } },
    additionalProperties: false,
  },
  async execute(ctx, args): Promise<AgentToolOutcome> {
    let auditId: number | undefined;
    if (args.audit_id !== undefined) {
      if (typeof args.audit_id !== 'number' || !Number.isInteger(args.audit_id) || args.audit_id < 1) throw new ToolError('audit_id must be a positive integer');
      auditId = args.audit_id;
    } else {
      const cutoff = ctx.now() - RECENT_MS;
      const candidates = ctx.store.listAudits(50).filter((r) => r.undoneAt === null && r.createdAt >= cutoff && r.toolName !== 'undo');
      const sendIds = new Set<number>();
      for (const r of candidates) {
        if (r.undoable) {
          auditId = r.id;
          break;
        }
        // A send is audited as not undoable but can be cancelled while it is still held.
        if (['send_email', 'reply', 'reply_all', 'forward'].includes(r.toolName)) sendIds.add(r.id);
        if (sendIds.has(r.id)) {
          auditId = r.id;
          break;
        }
      }
      if (auditId === undefined) throw new ToolError('There is no recent change that can be undone.');
    }
    try {
      const res = await ctx.undo(auditId);
      return {
        data: { undone: true, audit_id: res.auditId, tool: res.tool, details: res.details },
        summary: `Undo change #${res.auditId} (${res.tool})`,
      };
    } catch (err) {
      if (err instanceof AgentError) throw new ToolError(err.message);
      throw err;
    }
  },
};
