// Folder management: create, rename, move and delete folders. Role folders (inbox,
// archive, drafts, sent, trash, junk) cannot be renamed, moved or deleted.

import type { Mailbox } from '../../backends/mail-store.ts';
import { ToolError } from '../errors.ts';
import { auditNonEmail, fetchMetaOrThrow, findMailbox, loadMailboxes, requireString } from './common.ts';
import type { AgentTool, AgentToolContext, AgentToolOutcome } from './types.ts';

export function validateFolderName(raw: string, field = 'name'): string {
  const name = raw.trim();
  if (name.length === 0) throw new ToolError(`${field} must not be empty`);
  if (name.length > 128) throw new ToolError(`${field} is too long (max 128 characters)`);
  if (/[\x00-\x1f\x7f]/.test(name)) throw new ToolError(`${field} contains control characters`);
  if (name.includes('/') || name.includes('\\')) throw new ToolError(`${field} must be a single folder name without slashes`);
  if (name === '.' || name === '..') throw new ToolError(`${field} is not a valid folder name`);
  return name;
}

async function resolveFolder(ctx: AgentToolContext, ref: string, field = 'folder'): Promise<{ mb: Mailbox; mailboxes: Mailbox[] }> {
  const mailboxes = await loadMailboxes(ctx);
  const mb = findMailbox(mailboxes, ref);
  if (!mb) throw new ToolError(`Folder not found: "${ref}". Use list_mailboxes to see folders.`);
  void field;
  return { mb, mailboxes };
}

function guardNotRole(mb: Mailbox, action: string): void {
  if (mb.role) throw new ToolError(`Cannot ${action} the ${mb.role} folder.`);
}

function folderView(mb: Mailbox): Record<string, unknown> {
  return { id: mb.id, name: mb.name, parent_id: mb.parentId, role: mb.role };
}

export const createFolderTool: AgentTool = {
  name: 'create_folder',
  description: 'Create a new folder (optionally inside a parent folder). Reversible while empty.',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 128 },
      parent: { type: 'string', minLength: 1, maxLength: 320, description: 'Parent folder id or name (optional; top level when omitted).' },
      parent_id: { type: 'string', minLength: 1, maxLength: 256 },
    },
    required: ['name'],
    additionalProperties: false,
  },
  async execute(ctx, args): Promise<AgentToolOutcome> {
    const name = validateFolderName(requireString(args, 'name', { max: 200 }));
    const parentRef = (typeof args.parent === 'string' && args.parent.trim()) || (typeof args.parent_id === 'string' && args.parent_id.trim()) || undefined;
    let parentId: string | null = null;
    if (parentRef) {
      const { mb } = await resolveFolder(ctx, parentRef, 'parent');
      parentId = mb.id;
    }
    const mailboxes = await loadMailboxes(ctx);
    const clash = mailboxes.find((m) => (m.parentId ?? null) === parentId && m.name.toLowerCase() === name.toLowerCase());
    if (clash) throw new ToolError(`A folder named "${name}" already exists at that location.`);
    const created = await ctx.mail.createMailbox({ name, parentId });
    const auditId = auditNonEmail(ctx, {
      toolName: 'create_folder',
      previousState: null,
      newState: { folder_id: created.id, name: created.name, parent_id: created.parentId ?? parentId },
      undoable: true,
    });
    return {
      data: { status: 'created', folder: folderView(created), audit_id: auditId },
      auditId,
    };
  },
};

export const renameFolderTool: AgentTool = {
  name: 'rename_folder',
  description: 'Rename a folder. Reversible.',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: {
      folder: { type: 'string', minLength: 1, maxLength: 320, description: 'Folder id or current name.' },
      new_name: { type: 'string', minLength: 1, maxLength: 128 },
    },
    required: ['folder', 'new_name'],
    additionalProperties: false,
  },
  async execute(ctx, args): Promise<AgentToolOutcome> {
    const ref = requireString(args, 'folder', { max: 320 });
    const newName = validateFolderName(requireString(args, 'new_name', { max: 200 }), 'new_name');
    const { mb, mailboxes } = await resolveFolder(ctx, ref);
    guardNotRole(mb, 'rename');
    if (mb.name === newName) {
      const auditId = auditNonEmail(ctx, {
        toolName: 'rename_folder',
        previousState: { folder_id: mb.id, name: mb.name, parent_id: mb.parentId },
        newState: { folder_id: mb.id, name: newName, parent_id: mb.parentId },
        undoable: true,
      });
      return { data: { status: 'unchanged', folder: folderView(mb), audit_id: auditId }, auditId };
    }
    const clash = mailboxes.find((m) => m.id !== mb.id && (m.parentId ?? null) === (mb.parentId ?? null) && m.name.toLowerCase() === newName.toLowerCase());
    if (clash) throw new ToolError(`A folder named "${newName}" already exists at that location.`);
    const updated = await ctx.mail.renameMailbox(mb.id, newName);
    const auditId = auditNonEmail(ctx, {
      toolName: 'rename_folder',
      previousState: { folder_id: mb.id, name: mb.name, parent_id: mb.parentId },
      newState: { folder_id: mb.id, name: newName, parent_id: mb.parentId },
      undoable: true,
    });
    return {
      data: { status: 'renamed', folder: folderView({ ...mb, ...updated, name: newName }), previous_name: mb.name, audit_id: auditId },
      auditId,
    };
  },
};

export const moveFolderTool: AgentTool = {
  name: 'move_folder',
  description: 'Move a folder under another folder, or to the top level (parent: null). Reversible.',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: {
      folder: { type: 'string', minLength: 1, maxLength: 320 },
      parent: { type: ['string', 'null'], maxLength: 320, description: 'New parent folder id or name, or null for the top level.' },
    },
    required: ['folder', 'parent'],
    additionalProperties: false,
  },
  async execute(ctx, args): Promise<AgentToolOutcome> {
    const ref = requireString(args, 'folder', { max: 320 });
    const { mb, mailboxes } = await resolveFolder(ctx, ref);
    guardNotRole(mb, 'move');
    let newParentId: string | null = null;
    const parentArg = args.parent;
    if (parentArg === null || (typeof parentArg === 'string' && ['', 'root', 'top', 'top level', 'none'].includes(parentArg.trim().toLowerCase()))) {
      newParentId = null;
    } else if (typeof parentArg === 'string') {
      const { mb: parentMb } = await resolveFolder(ctx, parentArg, 'parent');
      newParentId = parentMb.id;
    } else {
      throw new ToolError('parent must be a folder id/name or null');
    }
    if (newParentId === mb.id) throw new ToolError('A folder cannot be moved into itself.');
    // Refuse moving a folder into one of its own descendants.
    let cursor: string | null = newParentId;
    let guard = 0;
    while (cursor !== null && guard < 100) {
      if (cursor === mb.id) throw new ToolError('A folder cannot be moved into one of its own subfolders.');
      const cur: Mailbox | undefined = mailboxes.find((m) => m.id === cursor);
      cursor = cur ? (cur.parentId ?? null) : null;
      guard++;
    }
    if ((mb.parentId ?? null) === newParentId) {
      const auditId = auditNonEmail(ctx, {
        toolName: 'move_folder',
        previousState: { folder_id: mb.id, name: mb.name, parent_id: mb.parentId },
        newState: { folder_id: mb.id, name: mb.name, parent_id: newParentId },
        undoable: true,
      });
      return { data: { status: 'unchanged', folder: folderView(mb), audit_id: auditId }, auditId };
    }
    await ctx.mail.moveMailbox(mb.id, newParentId);
    const auditId = auditNonEmail(ctx, {
      toolName: 'move_folder',
      previousState: { folder_id: mb.id, name: mb.name, parent_id: mb.parentId },
      newState: { folder_id: mb.id, name: mb.name, parent_id: newParentId },
      undoable: true,
    });
    return {
      data: { status: 'moved', folder: folderView({ ...mb, parentId: newParentId }), previous_parent_id: mb.parentId, audit_id: auditId },
      auditId,
    };
  },
};

export const deleteFolderTool: AgentTool = {
  name: 'delete_folder',
  description:
    'Delete a folder. Refuses a folder that still has emails unless move_mail_to names a folder to move them to first. Role folders cannot be deleted. Deleting a folder is permanent (audited, but not undoable).',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: {
      folder: { type: 'string', minLength: 1, maxLength: 320 },
      move_mail_to: { type: 'string', minLength: 1, maxLength: 320, description: 'Folder id or name to move the folder\'s emails to before deleting it.' },
    },
    required: ['folder'],
    additionalProperties: false,
  },
  async execute(ctx, args): Promise<AgentToolOutcome> {
    const ref = requireString(args, 'folder', { max: 320 });
    const moveToArg = typeof args.move_mail_to === 'string' && args.move_mail_to.trim().length > 0 ? args.move_mail_to.trim() : undefined;
    const { mb, mailboxes } = await resolveFolder(ctx, ref);
    guardNotRole(mb, 'delete');
    const children = mailboxes.filter((m) => m.parentId === mb.id);
    if (children.length > 0) {
      throw new ToolError(`Folder "${mb.name}" has subfolders (${children.map((c) => c.name).join(', ')}). Move or delete them first.`);
    }
    // Count what is in the folder now.
    const countRes = await ctx.mail.searchEmails({ inMailbox: mb.id, limit: 1 });
    const total = countRes.total ?? countRes.ids.length;
    const movedIds: string[] = [];
    let moveTarget: Mailbox | null = null;
    if (total > 0) {
      if (!moveToArg) {
        throw new ToolError(`Folder "${mb.name}" is not empty (${total} emails). Move its mail first with move_mail_to or empty it, then delete the folder.`);
      }
      moveTarget = (await resolveFolder(ctx, moveToArg, 'move_mail_to')).mb;
      if (moveTarget.id === mb.id) throw new ToolError('move_mail_to must be a different folder.');
      // Move in batches until the folder is empty.
      for (let round = 0; round < 200; round++) {
        const page = await ctx.mail.searchEmails({ inMailbox: mb.id, limit: 100 });
        if (page.ids.length === 0) break;
        const metas = await ctx.mail.getEmailMeta(page.ids);
        for (const id of page.ids) {
          const meta = metas.get(id);
          if (!meta) continue;
          if (!meta.mailboxIds.includes(moveTarget.id)) await ctx.mail.addToMailboxes(id, [moveTarget.id]);
          await ctx.mail.removeFromMailboxes(id, [mb.id]);
          movedIds.push(id);
        }
      }
      const after = await ctx.mail.searchEmails({ inMailbox: mb.id, limit: 1 });
      if ((after.total ?? after.ids.length) > 0) {
        throw new ToolError(`Could not empty folder "${mb.name}"; it was not deleted.`);
      }
    }
    await ctx.mail.deleteMailbox(mb.id);
    const auditId = auditNonEmail(ctx, {
      toolName: 'delete_folder',
      previousState: { folder_id: mb.id, name: mb.name, parent_id: mb.parentId },
      newState: {
        folder_id: mb.id,
        name: mb.name,
        deleted: true,
        moved_to: moveTarget ? moveTarget.id : null,
        moved_email_ids: movedIds,
      },
      undoable: false,
    });
    return {
      data: {
        status: 'deleted',
        folder: folderView(mb),
        moved_emails: movedIds.length,
        moved_to: moveTarget ? { id: moveTarget.id, name: moveTarget.name } : null,
        audit_id: auditId,
      },
      auditId,
    };
  },
};

export const folderTools: AgentTool[] = [createFolderTool, renameFolderTool, moveFolderTool, deleteFolderTool];
