// Tags use the Bulwark format: JMAP keyword "$label:<id>" where the id is lowercase
// a-z0-9 and '-' with '/' for nesting (e.g. "$label:work/clients").

import { ToolError } from '../errors.ts';
import { auditNonEmail, mutateEmail, syncBulwarkTags, tagFromInput } from './common.ts';
import type { AgentTool } from './types.ts';

const EMAIL_ID_SCHEMA = { type: 'string', minLength: 1, maxLength: 256 } as const;

function emailIdArg(args: Record<string, unknown>): string {
  const v = args.email_id;
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > 256) throw new ToolError('email_id must be a non-empty string');
  return v.trim();
}

export const addTagTool: AgentTool = {
  name: 'add_tag',
  description:
    'Add a tag to an email. Tags are stored as JMAP keyword "$label:<id>" (e.g. "work/clients" -> $label:work/clients) so they show up in Bulwark. Reversible.',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: {
      email_id: EMAIL_ID_SCHEMA,
      tag: { type: 'string', minLength: 1, maxLength: 160, description: 'Tag id like "work/clients" or "$label:work/clients".' },
    },
    required: ['email_id', 'tag'],
    additionalProperties: false,
  },
  async execute(ctx, args) {
    const emailId = emailIdArg(args);
    const { id, keyword } = tagFromInput(typeof args.tag === 'string' ? args.tag : '');
    ctx.store.registerTag(id, ctx.now());
    return mutateEmail(ctx, { toolName: 'add_tag', emailId, keywords: { add: [keyword] }, extra: { tag: id, keyword } });
  },
};

export const removeTagTool: AgentTool = {
  name: 'remove_tag',
  description: 'Remove a tag ($label:<id> keyword) from an email. Reversible.',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: {
      email_id: EMAIL_ID_SCHEMA,
      tag: { type: 'string', minLength: 1, maxLength: 160, description: 'Tag id like "work/clients" or "$label:work/clients".' },
    },
    required: ['email_id', 'tag'],
    additionalProperties: false,
  },
  async execute(ctx, args) {
    const emailId = emailIdArg(args);
    const { id, keyword } = tagFromInput(typeof args.tag === 'string' ? args.tag : '');
    return mutateEmail(ctx, { toolName: 'remove_tag', emailId, keywords: { remove: [keyword] }, extra: { tag: id, keyword } });
  },
};

export const createTagTool: AgentTool = {
  name: 'create_tag',
  description:
    'Create (register) a tag using the Bulwark keyword format "$label:<id>", e.g. "work/clients". Ids are lowercase letters, digits and hyphens, "/" for nesting. Reversible.',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: {
      tag: { type: 'string', minLength: 1, maxLength: 160, description: 'Tag id like "work/clients" or "$label:work/clients".' },
    },
    required: ['tag'],
    additionalProperties: false,
  },
  async execute(ctx, args) {
    const { id, keyword } = tagFromInput(typeof args.tag === 'string' ? args.tag : '');
    const created = ctx.store.registerTag(id, ctx.now());
    const auditId = auditNonEmail(ctx, {
      toolName: 'create_tag',
      newState: { tag: id, keyword },
      undoable: true,
    });
    const bulwark = await syncBulwarkTags(ctx, [keyword]);
    return {
      data: { status: created ? 'created' : 'already_exists', tag: id, keyword, audit_id: auditId, ...(bulwark !== undefined ? { bulwark } : {}) },
      auditId,
    };
  },
};

export const tagTools: AgentTool[] = [addTagTool, removeTagTool, createTagTool];
