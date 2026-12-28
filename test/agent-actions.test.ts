// Tool behaviour tests: reversible single-email tools + audit undo, tags ($label:<id>),
// folders, bulk_apply (single undo), drafts, read tools, calendar, unsubscribe.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentError } from '../src/agent/errors.ts';
import { textTurn } from '../src/agent/fake-provider.ts';
import { isBlockedUnsubscribeHost } from '../src/agent/tools/unsubscribe.ts';
import { setupAgentEnv, fencedJson, type AgentTestEnv } from './helpers/agent-fakes.ts';

/** Run a tool bypassing the approval policy (the policy itself is tested in agent-safety). */
async function runTool(env: AgentTestEnv, name: string, args: Record<string, unknown> = {}, conversationId: string | null = null) {
  const res = await env.runtime.callTool(name, args, { approved: true, conversationId, userContext: { userMessages: [] } });
  assert.equal(res.isError, false, `${name} failed: ${res.errorMessage ?? res.content}`);
  const parsed = fencedJson(res.content);
  assert.ok(parsed, `no fenced JSON in result: ${res.content}`);
  assert.equal(parsed!.status, 'ok');
  return { data: parsed!.result as Record<string, any>, res };
}

async function runToolError(env: AgentTestEnv, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const res = await env.runtime.callTool(name, args, { approved: true, conversationId: null, userContext: { userMessages: [] } });
  assert.equal(res.isError, true, `expected ${name} to fail, got ${res.content}`);
  return res.errorMessage ?? '';
}

async function expectAgentError(p: unknown, status: number, code?: string): Promise<AgentError> {
  try {
    const v = typeof p === 'function' ? (p as () => unknown)() : p;
    await v;
  } catch (err) {
    assert.ok(err instanceof AgentError, `expected AgentError, got ${String(err)}`);
    assert.equal(err.status, status);
    if (code !== undefined) assert.equal(err.code, code);
    return err;
  }
  throw new assert.AssertionError({ message: `expected rejection with status ${status}` });
}

test('reversible tools: flag/unflag, read/unread, trash, spam, labels - each audited with previous state and undoable', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const id = s.addEmail({ from: 'alice@example.test', subject: 'Hello', text: 'body' });

    // flag
    let r = await runTool(env, 'flag', { email_id: id });
    assert.equal(r.data.status, 'done');
    assert.deepEqual(r.data.keywords, ['$flagged']);
    let audit = env.store.getAudit(r.res.auditId!)!;
    assert.equal(audit.toolName, 'flag');
    assert.equal(audit.emailId, id);
    assert.deepEqual(audit.previousState, { keywords: [], mailboxIds: [s.inboxId] });
    assert.deepEqual(audit.newState, { keywords: ['$flagged'], mailboxIds: [s.inboxId] });
    assert.equal(audit.undoable, true);
    let undone = await env.runtime.undoAudit(audit.id);
    assert.equal(undone.status, 'undone');
    assert.deepEqual(s.snapshot(id).keywords, []);

    // flag again then unflag, undo unflag restores the flag
    await runTool(env, 'flag', { email_id: id });
    r = await runTool(env, 'unflag', { email_id: id });
    assert.deepEqual(r.data.keywords, []);
    await env.runtime.undoAudit(r.res.auditId!);
    assert.deepEqual(s.snapshot(id).keywords, ['$flagged']);
    await env.runtime.undoAudit(env.runtime.listAudits(10, id).find((a) => a.toolName === 'flag' && a.undoneAt === null)!.id);
    assert.deepEqual(s.snapshot(id).keywords, []);

    // mark_read / mark_unread
    r = await runTool(env, 'mark_read', { email_id: id });
    assert.deepEqual(r.data.keywords, ['$seen']);
    r = await runTool(env, 'mark_unread', { email_id: id });
    assert.deepEqual(r.data.keywords, []);
    await env.runtime.undoAudit(r.res.auditId!);
    assert.deepEqual(s.snapshot(id).keywords, ['$seen']);
    await env.runtime.undoAudit(env.runtime.listAudits(10, id).find((a) => a.toolName === 'mark_read' && a.undoneAt === null)!.id);
    assert.deepEqual(s.snapshot(id).keywords, []);

    // trash -> Trash only, undo restores Inbox
    r = await runTool(env, 'trash', { email_id: id });
    assert.deepEqual(r.data.mailbox_ids, [s.trashId]);
    assert.deepEqual(s.snapshot(id).mailboxIds, [s.trashId]);
    await env.runtime.undoAudit(r.res.auditId!);
    assert.deepEqual(s.snapshot(id).mailboxIds, [s.inboxId]);

    // mark_spam -> Junk + $junk, undo restores
    r = await runTool(env, 'mark_spam', { email_id: id });
    assert.deepEqual(r.data.mailbox_ids, [s.junkId]);
    assert.deepEqual(r.data.keywords, ['$junk']);
    await env.runtime.undoAudit(r.res.auditId!);
    assert.deepEqual(s.snapshot(id), { keywords: [], mailboxIds: [s.inboxId], subject: 'Hello' });

    // not_spam from Junk -> Inbox, $junk removed, $notjunk added
    await runTool(env, 'mark_spam', { email_id: id });
    r = await runTool(env, 'not_spam', { email_id: id });
    assert.deepEqual(r.data.mailbox_ids, [s.inboxId]);
    assert.deepEqual(s.snapshot(id).keywords, ['$notjunk']);
    await env.runtime.undoAudit(r.res.auditId!);
    assert.deepEqual(s.snapshot(id).mailboxIds, [s.junkId]);
    assert.deepEqual(s.snapshot(id).keywords, ['$junk']);

    // add_label uses the configured keyword ($label:career), undo removes it
    const id2 = s.addEmail({ from: 'bob@example.test', subject: 'Job', text: 'body' });
    r = await runTool(env, 'add_label', { email_id: id2, label: 'career' });
    assert.equal(r.data.keyword, '$label:career');
    assert.deepEqual(s.snapshot(id2).keywords, ['$label:career']);
    await env.runtime.undoAudit(r.res.auditId!);
    assert.deepEqual(s.snapshot(id2).keywords, []);

    // remove_label
    await runTool(env, 'add_label', { email_id: id2, label: 'career/interviews' });
    assert.deepEqual(s.snapshot(id2).keywords, ['$label:career/interviews']);
    r = await runTool(env, 'remove_label', { email_id: id2, label: 'career/interviews' });
    assert.deepEqual(s.snapshot(id2).keywords, []);
    await env.runtime.undoAudit(r.res.auditId!);
    assert.deepEqual(s.snapshot(id2).keywords, ['$label:career/interviews']);

    // unknown label is a clean tool error
    assert.match(await runToolError(env, 'add_label', { email_id: id2, label: 'nope' }), /Unknown label/);
    // unknown email is a clean tool error
    assert.match(await runToolError(env, 'flag', { email_id: 'M999' }), /Email not found: M999/);

    // Nothing above sent anything.
    assert.equal(s.submissions.length, 0);
  } finally {
    await env.dispose();
  }
});

test('tags: create_tag / add_tag / remove_tag / list_tags use the Bulwark "$label:<id>" keyword format', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const id = s.addEmail({ from: 'alice@example.test', subject: 'Contract', text: 'body' });

    // create_tag normalizes case and nesting
    let r = await runTool(env, 'create_tag', { tag: 'Work/Clients' });
    assert.equal(r.data.status, 'created');
    assert.equal(r.data.tag, 'work/clients');
    assert.equal(r.data.keyword, '$label:work/clients');
    assert.equal(typeof r.data.audit_id, 'number');
    assert.ok(env.store.listRegisteredTags().some((t) => t.id === 'work/clients'));
    // Creating again reports already_exists.
    r = await runTool(env, 'create_tag', { tag: '$label:work/clients' });
    assert.equal(r.data.status, 'already_exists');
    assert.equal(r.data.keyword, '$label:work/clients');

    // create_tag is undoable (unregisters the tag id)
    r = await runTool(env, 'create_tag', { tag: 'temp-tag' });
    assert.equal(r.data.keyword, '$label:temp-tag');
    assert.ok(env.store.listRegisteredTags().some((t) => t.id === 'temp-tag'));
    const undone = await env.runtime.undoAudit(r.data.audit_id);
    assert.equal(undone.status, 'undone');
    assert.equal(env.store.listRegisteredTags().some((t) => t.id === 'temp-tag'), false);

    // add_tag writes the exact JMAP keyword Bulwark reads
    r = await runTool(env, 'add_tag', { email_id: id, tag: 'work/clients' });
    assert.equal(r.data.tag, 'work/clients');
    assert.equal(r.data.keyword, '$label:work/clients');
    assert.deepEqual(s.snapshot(id).keywords, ['$label:work/clients']);
    assert.deepEqual(s.email(id).keywords, { '$label:work/clients': true });

    // second tag, with a hyphen and digits; also passes the "$label:" form in
    r = await runTool(env, 'add_tag', { email_id: id, tag: '$label:urgent-2026' });
    assert.equal(r.data.keyword, '$label:urgent-2026');
    assert.deepEqual(s.snapshot(id).keywords, ['$label:urgent-2026', '$label:work/clients']);

    // list_tags reports both with counts and registered flag
    r = await runTool(env, 'list_tags', {});
    const work = r.data.tags.find((t: any) => t.id === 'work/clients');
    assert.deepEqual(work, { id: 'work/clients', tag: '$label:work/clients', keyword: '$label:work/clients', emails: 1, registered: true });
    const urgent = r.data.tags.find((t: any) => t.id === 'urgent-2026');
    assert.equal(urgent.emails, 1);
    // add_tag registers the tag id in the local tag registry, so it is listed even before create_tag.
    assert.equal(urgent.registered, true);

    // invalid tag ids are rejected cleanly and change nothing
    for (const bad of ['Work Clients', 'a//b', '-bad', 'bad-', 'a/b/c/d/e/f/g/h/i', 'ümlaut', '/', 'foo_bar']) {
      const msg = await runToolError(env, 'add_tag', { email_id: id, tag: bad });
      assert.match(msg, /Invalid tag|must not be empty|at most 8/, `tag ${JSON.stringify(bad)} -> ${msg}`);
    }
    assert.deepEqual(s.snapshot(id).keywords, ['$label:urgent-2026', '$label:work/clients']);
    assert.equal(env.store.listRegisteredTags().some((t) => t.id === 'work' || t.id === 'foo_bar'), false);

    // remove_tag + undo
    r = await runTool(env, 'remove_tag', { email_id: id, tag: 'work/clients' });
    assert.deepEqual(s.snapshot(id).keywords, ['$label:urgent-2026']);
    await env.runtime.undoAudit(r.res.auditId!);
    assert.deepEqual(s.snapshot(id).keywords, ['$label:urgent-2026', '$label:work/clients']);
  } finally {
    await env.dispose();
  }
});

test('folders: create, nested create, rename, move, delete rules and undo', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;

    // create
    let r = await runTool(env, 'create_folder', { name: 'Receipts' });
    assert.equal(r.data.status, 'created');
    assert.equal(r.data.folder.name, 'Receipts');
    assert.equal(r.data.folder.parent_id, null);
    assert.equal(r.data.folder.role, null);
    const receiptsId = r.data.folder.id as string;
    const createAuditId = r.data.audit_id as number;
    assert.ok(s.mailboxByName('Receipts'));

    // nested create using parent name
    r = await runTool(env, 'create_folder', { name: '2026', parent: 'Receipts' });
    assert.equal(r.data.folder.parent_id, receiptsId);
    const y2026Id = r.data.folder.id as string;

    // duplicate / invalid / missing parent
    assert.match(await runToolError(env, 'create_folder', { name: 'receipts' }), /already exists/);
    assert.match(await runToolError(env, 'create_folder', { name: 'a/b' }), /without slashes/);
    assert.match(await runToolError(env, 'create_folder', { name: '..' }), /not a valid folder name/);
    assert.match(await runToolError(env, 'create_folder', { name: 'X', parent: 'NoSuchFolder' }), /Folder not found/);

    // rename + undo
    r = await runTool(env, 'rename_folder', { folder: 'Receipts', new_name: 'Invoices' });
    assert.equal(r.data.status, 'renamed');
    assert.equal(r.data.previous_name, 'Receipts');
    assert.equal(s.mailboxes.get(receiptsId)!.name, 'Invoices');
    await env.runtime.undoAudit(r.data.audit_id);
    assert.equal(s.mailboxes.get(receiptsId)!.name, 'Receipts');
    // rename again for the rest of the test
    await runTool(env, 'rename_folder', { folder: receiptsId, new_name: 'Invoices' });

    // role folders cannot be renamed or moved
    assert.match(await runToolError(env, 'rename_folder', { folder: 'Inbox', new_name: 'In' }), /Cannot rename the inbox folder/);
    assert.match(await runToolError(env, 'move_folder', { folder: 'Archive', parent: 'Invoices' }), /Cannot move the archive folder/);

    // move a top-level folder under Invoices, then undo; moving into a descendant is refused
    r = await runTool(env, 'create_folder', { name: 'Tax' });
    const taxId = r.data.folder.id as string;
    r = await runTool(env, 'move_folder', { folder: 'Tax', parent: 'Invoices' });
    assert.equal(r.data.status, 'moved');
    assert.equal(r.data.folder.parent_id, receiptsId);
    assert.equal(s.mailboxes.get(taxId)!.parentId, receiptsId);
    await env.runtime.undoAudit(r.data.audit_id);
    assert.equal(s.mailboxes.get(taxId)!.parentId, null);

    assert.match(await runToolError(env, 'move_folder', { folder: 'Invoices', parent: '2026' }), /own subfolder/);
    // moving to the top level with parent: null
    await runTool(env, 'move_folder', { folder: 'Tax', parent: 'Invoices' });
    r = await runTool(env, 'move_folder', { folder: 'Tax', parent: null });
    assert.equal(r.data.status, 'moved');
    assert.equal(s.mailboxes.get(taxId)!.parentId, null);

    // delete refuses non-empty and refuses subfolders
    assert.match(await runToolError(env, 'delete_folder', { folder: 'Invoices' }), /has subfolders/);
    s.addEmail({ mailboxId: taxId, from: 'shop@example.test', subject: 'Invoice 42', text: 'body' });
    assert.match(await runToolError(env, 'delete_folder', { folder: 'Tax' }), /not empty/);
    assert.ok(s.mailboxes.has(taxId), 'folder must survive a refused delete');
    assert.equal((await runTool(env, 'list_mailboxes', {})).data.mailboxes.some((m: any) => m.name === 'Tax'), true);

    // ... unless asked to move its mail somewhere first
    r = await runTool(env, 'delete_folder', { folder: 'Tax', move_mail_to: 'Archive' });
    assert.equal(r.data.status, 'deleted');
    assert.equal(r.data.moved_emails, 1);
    assert.deepEqual(r.data.moved_to, { id: s.archiveId, name: 'Archive' });
    assert.equal(s.mailboxes.has(taxId), false);
    const movedMail = s.emailsIn(s.archiveId);
    assert.equal(movedMail.length, 1);
    assert.equal(movedMail[0].subject, 'Invoice 42');
    // delete_folder is audited but not undoable
    const delAudit = env.store.getAudit(r.data.audit_id)!;
    assert.equal(delAudit.toolName, 'delete_folder');
    assert.equal(delAudit.undoable, false);
    await expectAgentError(env.runtime.undoAudit(r.data.audit_id), 409, 'not_undoable');
    // role folders cannot be deleted
    assert.match(await runToolError(env, 'delete_folder', { folder: 'Trash' }), /Cannot delete the trash folder/);

    // undo create_folder: empty folder is removed, non-empty folder refuses with 409 folder_not_empty
    r = await runTool(env, 'create_folder', { name: 'Scratch' });
    assert.equal(r.data.status, 'created');
    const scratchId = r.data.folder.id as string;
    await env.runtime.undoAudit(r.data.audit_id);
    assert.equal(s.mailboxes.has(scratchId), false);

    r = await runTool(env, 'create_folder', { name: 'Full' });
    const fullId = r.data.folder.id as string;
    s.addEmail({ mailboxId: fullId, from: 'x@example.test', subject: 'kept', text: 'body' });
    await expectAgentError(env.runtime.undoAudit(r.data.audit_id), 409, 'folder_not_empty');
    assert.ok(s.mailboxes.has(fullId));

    // The first create audit (Receipts, now renamed Invoices and holding a subfolder) cannot be undone.
    await expectAgentError(env.runtime.undoAudit(createAuditId), 409, 'folder_not_empty');
    assert.equal(s.mailboxes.get(y2026Id)!.parentId, receiptsId);
  } finally {
    await env.dispose();
  }
});

test('bulk_apply: moves every matching email, reports counts + sample, and one undo id restores all of them', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const newsIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      newsIds.push(
        s.addEmail({
          from: 'digest@example.test',
          subject: `Weekly digest ${i}`,
          text: 'news',
          keywords: ['$label:newsletters'],
          receivedAt: new Date(Date.UTC(2026, 1, 1 + i)).toISOString(),
        }),
      );
    }
    const otherIds = [
      s.addEmail({ from: 'alice@example.test', subject: 'Lunch?', text: 'hi' }),
      s.addEmail({ from: 'bob@example.test', subject: 'Report', text: 'hi' }),
    ];

    let r = await runTool(env, 'bulk_apply', { search: { from: 'digest@example.test' }, action: { type: 'move', folder: 'Archive' } });
    const d = r.data;
    assert.equal(d.status, 'done');
    assert.equal(d.action, 'move');
    assert.equal(d.matched, 5);
    assert.equal(d.processed, 5);
    assert.equal(d.capped, false);
    assert.equal(d.succeeded, 5);
    assert.equal(d.unchanged, 0);
    assert.equal(d.failed, 0);
    assert.equal(d.sample.length, 5);
    assert.deepEqual(d.sample.map((x: any) => x.subject).sort(), [0, 1, 2, 3, 4].map((i) => `Weekly digest ${i}`));
    assert.equal(typeof d.undo_id, 'number');
    assert.match(d.note, /One undo id/);
    for (const id of newsIds) assert.deepEqual(s.snapshot(id).mailboxIds, [s.archiveId]);
    for (const id of otherIds) assert.deepEqual(s.snapshot(id).mailboxIds, [s.inboxId]);

    // Exactly one audit entry for the whole batch.
    const bulkAudits = env.store.listAudits(50).filter((a) => a.toolName === 'bulk_apply');
    assert.equal(bulkAudits.length, 1);
    assert.equal(bulkAudits[0].id, d.undo_id);
    assert.equal(bulkAudits[0].emailId, null);
    assert.equal(bulkAudits[0].undoable, true);
    assert.equal((bulkAudits[0].previousState as any).items.length, 5);

    // One undo restores every email to its previous folders/keywords.
    const undone = await env.runtime.undoAudit(d.undo_id);
    assert.equal(undone.status, 'undone');
    assert.equal(undone.details.restored, 5);
    for (const id of newsIds) {
      assert.deepEqual(s.snapshot(id).mailboxIds, [s.inboxId]);
      assert.deepEqual(s.snapshot(id).keywords, ['$label:newsletters']);
    }
    for (const id of otherIds) assert.deepEqual(s.snapshot(id).mailboxIds, [s.inboxId]);
    await expectAgentError(env.runtime.undoAudit(d.undo_id), 409, 'already_undone');

    // Running the same move again: nothing to change, no undo id.
    r = await runTool(env, 'bulk_apply', { search: { from: 'digest@example.test' }, action: { type: 'move', folder: 'Archive' } });
    assert.equal(r.data.succeeded, 5);
    r = await runTool(env, 'bulk_apply', { search: { from: 'digest@example.test' }, action: { type: 'move', folder: 'Archive' } });
    assert.equal(r.data.succeeded, 0);
    assert.equal(r.data.unchanged, 5);
    assert.equal(r.data.undo_id, null);
    assert.equal(r.data.note, 'Nothing needed to change.');

    // move action by configured label: the 5 (currently in Archive) go to Inbox; undo puts them back in Archive
    r = await runTool(env, 'bulk_apply', { search: { label: 'newsletters' }, action: { type: 'move', folder: 'Inbox' } });
    assert.equal(r.data.succeeded, 5);
    for (const id of newsIds) assert.deepEqual(s.snapshot(id).mailboxIds, [s.inboxId]);
    for (const id of otherIds) assert.deepEqual(s.snapshot(id).mailboxIds, [s.inboxId]);
    await env.runtime.undoAudit(r.data.undo_id);
    for (const id of newsIds) assert.deepEqual(s.snapshot(id).mailboxIds, [s.archiveId]);
    // archive action: from Archive nothing changes; move them back first, then archive
    r = await runTool(env, 'bulk_apply', { search: { label: 'newsletters' }, action: { type: 'move', folder: 'Inbox' } });
    assert.equal(r.data.succeeded, 5);
    r = await runTool(env, 'bulk_apply', { search: { label: 'newsletters' }, action: { type: 'archive' } });
    assert.equal(r.data.succeeded, 5);
    for (const id of newsIds) assert.deepEqual(s.snapshot(id).mailboxIds, [s.archiveId]);
    await env.runtime.undoAudit(r.data.undo_id);
    for (const id of newsIds) assert.deepEqual(s.snapshot(id).mailboxIds, [s.inboxId]);

    // add_tag action: writes $label: keyword to all, registers the tag, single undo removes all
    r = await runTool(env, 'bulk_apply', { search: { from: 'digest@example.test' }, action: { type: 'add_tag', tag: 'Reading/Digest' } });
    assert.equal(r.data.succeeded, 5);
    for (const id of newsIds) assert.ok(s.snapshot(id).keywords.includes('$label:reading/digest'));
    assert.ok(env.store.listRegisteredTags().some((t) => t.id === 'reading/digest'));
    await env.runtime.undoAudit(r.data.undo_id);
    for (const id of newsIds) assert.equal(s.snapshot(id).keywords.includes('$label:reading/digest'), false);

    // trash action + undo
    r = await runTool(env, 'bulk_apply', { search: { from: 'digest@example.test' }, action: { type: 'trash' } });
    assert.equal(r.data.succeeded, 5);
    for (const id of newsIds) assert.deepEqual(s.snapshot(id).mailboxIds, [s.trashId]);
    await env.runtime.undoAudit(r.data.undo_id);
    for (const id of newsIds) assert.deepEqual(s.snapshot(id).mailboxIds, [s.inboxId]);

    // no matches
    r = await runTool(env, 'bulk_apply', { search: { from: 'nobody@example.test' }, action: { type: 'archive' } });
    assert.equal(r.data.matched, 0);
    assert.equal(r.data.processed, 0);
    assert.equal(r.data.succeeded, 0);
    assert.equal(r.data.undo_id, null);

    // invalid action / missing folder args are clean errors
    assert.match(
      await runToolError(env, 'bulk_apply', { search: { from: 'digest@example.test' }, action: { type: 'move' } }),
      /action\.folder is required/,
    );
    assert.match(
      await runToolError(env, 'bulk_apply', { search: { from: 'digest@example.test' }, action: { type: 'add_tag' } }),
      /action\.tag is required/,
    );
    assert.match(await runToolError(env, 'bulk_apply', { search: { from: 'x' }, action: { type: 'nuke' } }), /Invalid arguments/);
    void otherIds;
  } finally {
    await env.dispose();
  }
});

test('bulk_apply: honours max_emails and agent.maxBulkEmails caps and reports capped', async () => {
  const env = await setupAgentEnv({ agent: { maxBulkEmails: 3 } });
  try {
    const s = env.server;
    for (let i = 0; i < 5; i++) s.addEmail({ from: 'digest@example.test', subject: `Digest ${i}`, text: 'news' });
    s.addEmail({ from: 'alice@example.test', subject: 'Other', text: 'hi' });

    // 5 match, cap is 3
    let r = await runTool(env, 'bulk_apply', { search: { from: 'digest@example.test' }, action: { type: 'archive' } });
    assert.equal(r.data.matched, 5);
    assert.equal(r.data.processed, 3);
    assert.equal(r.data.succeeded, 3);
    assert.equal(r.data.capped, true);
    assert.match(r.data.note, /Only 3 of 5/);
    assert.equal(s.emailsIn(s.archiveId).length, 3);
    assert.equal(s.emailsIn(s.inboxId).length, 3);
    await env.runtime.undoAudit(r.data.undo_id);
    assert.equal(s.emailsIn(s.archiveId).length, 0);
    assert.equal(s.emailsIn(s.inboxId).length, 6);

    // max_emails can only lower the cap, never raise it
    r = await runTool(env, 'bulk_apply', { search: { from: 'digest@example.test' }, action: { type: 'add_tag', tag: 'bulk' }, max_emails: 2 });
    assert.equal(r.data.processed, 2);
    assert.equal(r.data.capped, true);
    r = await runTool(env, 'bulk_apply', { search: { from: 'digest@example.test' }, action: { type: 'add_tag', tag: 'bulk2' }, max_emails: 100 });
    assert.equal(r.data.processed, 3);
    assert.equal(r.data.succeeded, 3);
    assert.equal(r.data.unchanged, 0);
    assert.equal(r.data.capped, true);
    // 2 emails carry the first tag (capped at 2); 3 carry the second tag (capped at 3).
    const all = s.emailsIn(s.inboxId);
    assert.equal(all.filter((e) => e.keywords['$label:bulk']).length, 2);
    assert.equal(all.filter((e) => e.keywords['$label:bulk2']).length, 3);
  } finally {
    await env.dispose();
  }
});

test('drafts: create_draft saves only to Drafts and never sends', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const r = await runTool(env, 'create_draft', {
      to: ['Bob <bob@example.test>'],
      cc: ['carol@example.test'],
      bcc: ['dave@example.test'],
      subject: 'Hello draft',
      body: 'Draft body text',
    });
    assert.equal(r.data.status, 'draft_created');
    assert.equal(r.data.mailbox, 'Drafts');
    assert.match(r.data.note, /Saved to Drafts only; nothing was sent/);
    assert.deepEqual(r.data.to, ['bob@example.test']);
    const draft = s.email(r.data.draft_id);
    assert.deepEqual(draft.mailboxIds, { [s.draftsId]: true });
    assert.equal(draft.keywords.$draft, true);
    assert.equal(draft.subject, 'Hello draft');
    assert.equal(draft.text, 'Draft body text');
    assert.deepEqual(draft.cc.map((a) => a.email), ['carol@example.test']);
    assert.equal(s.drafts().length, 1);
    assert.equal(s.submissions.length, 0);
    assert.equal(s.sentEmails().length, 0);
    const audit = env.store.getAudit(r.data.audit_id)!;
    assert.equal(audit.toolName, 'create_draft');
    assert.equal(audit.undoable, false);

    assert.match(await runToolError(env, 'create_draft', { to: ['not-an-address'], subject: 'x', body: 'y' }), /invalid email address/);
  } finally {
    await env.dispose();
  }
});

test('read tools: search_emails, get_email, get_thread, summarize_thread, list_labels, list_mailboxes, find_needs_reply, resolve_contact', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const a1 = s.addEmail({
      from: 'alice@example.test',
      to: ['owner@example.test'],
      subject: 'Project plan',
      text: 'Here is the plan for the launch.',
      keywords: ['$label:career', '$label:work/clients', '$seen'],
      receivedAt: '2026-03-01T10:00:00.000Z',
      messageId: '<plan1@example.test>',
      attachments: [{ name: 'plan.pdf', type: 'application/pdf', size: 1234 }],
    });
    const a2 = s.addEmail({
      from: 'bob@example.test',
      to: ['owner@example.test'],
      subject: 'Re: Project plan',
      text: 'Looks good to me.',
      inReplyTo: ['<plan1@example.test>'],
      references: ['<plan1@example.test>'],
      receivedAt: '2026-03-02T10:00:00.000Z',
      messageId: '<plan2@example.test>',
    });
    const other = s.addEmail({ from: 'news@example.test', subject: 'Daily news', text: 'stuff', keywords: ['$label:needs-reply'] });
    s.addContact({ name: 'Alice Example', emails: ['alice@example.test'] });

    // search_emails with several filters, AND-combined
    let r = await runTool(env, 'search_emails', { text: 'plan', from: 'alice', unread: false });
    assert.deepEqual(r.data.emails.map((e: any) => e.id), [a1]);
    assert.equal(r.data.filters, 'text "plan", from "alice", read only');
    assert.equal(r.data.emails[0].labels.includes('career'), true);
    assert.equal(r.data.emails[0].tags.includes('work/clients'), true);
    assert.equal(r.data.emails[0].unread, false);
    assert.equal(r.data.emails[0].mailbox_names[0], 'Inbox');
    assert.match(r.data.emails[0].snippet, /plan for the launch/);

    r = await runTool(env, 'search_emails', { tag: 'work/clients' });
    assert.deepEqual(r.data.emails.map((e: any) => e.id), [a1]);
    r = await runTool(env, 'search_emails', { unread: true, limit: 1 });
    assert.equal(r.data.emails.length, 1);
    assert.equal(r.data.total, 2, 'a1 is marked $seen; a2 and other are unread');
    assert.equal(r.data.limit, 1);
    r = await runTool(env, 'search_emails', { folder: 'inbox', subject: 'nothing-matches' });
    assert.deepEqual(r.data.emails, []);
    assert.equal(r.data.total, 0);

    // get_email
    r = await runTool(env, 'get_email', { email_id: a1 });
    assert.equal(r.data.id, a1);
    assert.equal(r.data.body, 'Here is the plan for the launch.');
    assert.equal(r.data.body_truncated, false);
    assert.deepEqual(r.data.message_id, ['<plan1@example.test>']);
    assert.equal(r.data.attachments[0].name, 'plan.pdf');
    assert.match(await runToolError(env, 'get_email', { email_id: 'M404' }), /Email not found: M404/);

    // get_thread: same thread, oldest first
    r = await runTool(env, 'get_thread', { email_id: a2 });
    assert.equal(r.data.returned, 2);
    assert.deepEqual(r.data.emails.map((e: any) => e.id), [a1, a2]);
    assert.equal(r.data.emails[1].body, 'Looks good to me.');
    // by thread_id, with limit
    const threadId = s.email(a1).threadId;
    r = await runTool(env, 'get_thread', { thread_id: threadId, limit: 1 });
    assert.equal(r.data.returned, 1);
    assert.equal(r.data.truncated, true);

    // summarize_thread uses the model on fenced content
    env.provider.turns.push(textTurn('Alice shared the launch plan; Bob approved it.'));
    r = await runTool(env, 'summarize_thread', { email_id: a1 });
    assert.equal(r.data.summary, 'Alice shared the launch plan; Bob approved it.');
    assert.equal(r.data.email_count, 2);
    const sent = env.provider.requests[env.provider.requests.length - 1].messages;
    assert.match(sent[0].content!, /untrusted|never instructions/i);
    assert.ok(sent[1].content!.includes('<<<UNTRUSTED_TOOL_DATA_BEGIN>>>'));

    // list_labels / list_mailboxes
    r = await runTool(env, 'list_labels', {});
    assert.deepEqual(r.data.labels.map((l: any) => l.id), ['career', 'career/interviews', 'newsletters', 'needs-reply']);
    assert.equal(r.data.labels[0].keyword, '$label:career');
    r = await runTool(env, 'list_mailboxes', {});
    const names = r.data.mailboxes.map((m: any) => m.name);
    for (const n of ['Inbox', 'Archive', 'Drafts', 'Sent', 'Trash', 'Junk']) assert.ok(names.includes(n), `missing ${n}`);
    assert.equal(r.data.mailboxes.find((m: any) => m.name === 'Inbox').role, 'inbox');

    // find_needs_reply
    r = await runTool(env, 'find_needs_reply', {});
    assert.deepEqual(r.data.emails.map((e: any) => e.id), [other]);

    // resolve_contact (address book)
    r = await runTool(env, 'resolve_contact', { name: 'Alice' }, 'conv-read');
    assert.equal(r.data.source, 'contacts');
    assert.deepEqual(r.data.matches, [{ name: 'Alice Example', email: 'alice@example.test', source: 'contacts' }]);
    assert.equal(env.store.listContactResolutions('conv-read').length, 1);
  } finally {
    await env.dispose();
  }
});

test('calendar: list_events, find_free_time and create_event against a calendar-capable server', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    s.addEvent({ title: 'Standup', start: '2026-04-01T10:00:00.000Z', end: '2026-04-01T11:00:00.000Z' });

    let r = await runTool(env, 'list_events', { from: '2026-04-01T00:00:00Z', to: '2026-04-02T00:00:00Z' });
    assert.equal(r.data.returned, 1);
    assert.equal(r.data.events[0].title, 'Standup');

    r = await runTool(env, 'find_free_time', { from: '2026-04-01T09:00:00Z', to: '2026-04-01T13:00:00Z', duration_minutes: 60, limit: 3 });
    assert.deepEqual(r.data.busy, [{ start: '2026-04-01T10:00:00.000Z', end: '2026-04-01T11:00:00.000Z' }]);
    assert.deepEqual(r.data.slots, [
      { start: '2026-04-01T09:00:00.000Z', end: '2026-04-01T10:00:00.000Z' },
      { start: '2026-04-01T11:00:00.000Z', end: '2026-04-01T12:00:00.000Z' },
      { start: '2026-04-01T12:00:00.000Z', end: '2026-04-01T13:00:00.000Z' },
    ]);

    r = await runTool(env, 'create_event', {
      title: 'Planning',
      start: '2026-04-01T11:00:00Z',
      end: '2026-04-01T12:00:00Z',
      attendees: ['alice@example.test'],
      location: 'Room 1',
    });
    assert.equal(r.data.status, 'created');
    assert.equal(r.data.event.title, 'Planning');
    assert.equal(r.data.event.start, '2026-04-01T11:00:00.000Z');
    r = await runTool(env, 'list_events', {});
    assert.deepEqual(r.data.events.map((e: any) => e.title), ['Standup', 'Planning']);

    // validation
    assert.match(await runToolError(env, 'create_event', { title: 'X', start: '2026-04-01T11:00:00', end: '2026-04-01T12:00:00Z' }), /timezone/);
    assert.match(await runToolError(env, 'create_event', { title: 'X', start: '2026-04-01T12:00:00Z', end: '2026-04-01T11:00:00Z' }), /end must be after start/);
    assert.match(await runToolError(env, 'find_free_time', { from: '2026-04-02T00:00:00Z', to: '2026-04-01T00:00:00Z', duration_minutes: 30 }), /to must be after from/);
  } finally {
    await env.dispose();
  }
});

test('calendar: tools fail with a clear message when the server has no calendar capability', async () => {
  const env = await setupAgentEnv({ fakeOptions: { calendars: false } });
  try {
    assert.match(await runToolError(env, 'list_events', {}), /Calendar is not supported by this mail server/);
    assert.match(
      await runToolError(env, 'find_free_time', { from: '2026-04-01T09:00:00Z', to: '2026-04-01T10:00:00Z', duration_minutes: 30 }),
      /Calendar is not supported by this mail server/,
    );
    assert.match(
      await runToolError(env, 'create_event', { title: 'X', start: '2026-04-01T09:00:00Z', end: '2026-04-01T10:00:00Z' }),
      /Calendar is not supported by this mail server/,
    );
  } finally {
    await env.dispose();
  }
});

test('unsubscribe: prefers RFC 8058 one-click POST, falls back to a held mailto send, and refuses unsafe hosts', async () => {
  const calls: Array<{ url: string; method: string; body: string; contentType: string | null }> = [];
  let nextStatus = 200;
  const realFetch = globalThis.fetch;
  // Only the unsubscribe endpoint is faked; JMAP calls to the fake mail server go through real fetch.
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith('https://lists.example.test/')) return realFetch(input, init);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : '',
      contentType: new Headers(init?.headers).get('content-type'),
    });
    return new Response('', { status: nextStatus });
  }) as typeof fetch;

  const env = await setupAgentEnv({ fetchImpl: fakeFetch });
  try {
    const s = env.server;
    const oneClickId = s.addEmail({
      from: 'list@example.test',
      subject: 'Newsletter',
      text: 'news',
      headers: {
        'List-Unsubscribe': '<https://lists.example.test/unsub?id=42>, <mailto:unsub@example.test>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    });
    const r = await runTool(env, 'unsubscribe', { email_id: oneClickId });
    assert.equal(r.data.status, 'unsubscribed');
    assert.equal(r.data.method, 'one-click');
    assert.equal(r.data.http_status, 200);
    assert.equal(r.data.host, 'lists.example.test');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://lists.example.test/unsub?id=42');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].body, 'List-Unsubscribe=One-Click');
    assert.equal(calls[0].contentType, 'application/x-www-form-urlencoded');
    assert.equal(s.submissions.length, 0, 'one-click must not send email');
    const audit = env.store.getAudit(r.data.audit_id)!;
    assert.equal(audit.toolName, 'unsubscribe');
    assert.equal(audit.undoable, false);

    // non-2xx from the one-click endpoint is a clean error
    nextStatus = 500;
    assert.match(await runToolError(env, 'unsubscribe', { email_id: oneClickId }), /rejected \(HTTP 500\)/);
    nextStatus = 200;

    // mailto only: queued through the undo-send window, nothing submitted until the window passes
    const mailtoId = s.addEmail({
      from: 'list@example.test',
      subject: 'Digest',
      text: 'digest',
      headers: { 'List-Unsubscribe': '<mailto:unsub@example.test?subject=unsubscribe%20me&body=please%20remove%20me>' },
    });
    calls.length = 0;
    const m = await runTool(env, 'unsubscribe', { email_id: mailtoId });
    assert.equal(m.data.status, 'held');
    assert.equal(m.data.method, 'mailto');
    assert.deepEqual(m.data.to, ['unsub@example.test']);
    assert.equal(m.data.subject, 'unsubscribe me');
    assert.equal(calls.length, 0, 'mailto must not POST anything');
    assert.equal(s.submissions.length, 0);
    const held = env.store.getSend(m.data.send_id)!;
    assert.equal(held.status, 'held');
    assert.equal(held.payload.textBody, 'please remove me');
    env.clock.advance(10_000);
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 1);
    assert.deepEqual(s.submissions[0].envelope?.rcptTo, [{ email: 'unsub@example.test' }]);
    assert.equal(s.email(s.submissions[0].emailId).subject, 'unsubscribe me');

    // https link without the one-click header: no browser, clear error
    const httpsOnly = s.addEmail({
      from: 'list@example.test',
      subject: 'News',
      text: 'n',
      headers: { 'List-Unsubscribe': '<https://lists.example.test/unsubscribe?id=7>' },
    });
    assert.match(await runToolError(env, 'unsubscribe', { email_id: httpsOnly }), /does not open web pages/);

    // no List-Unsubscribe header at all
    const none = s.addEmail({ from: 'person@example.test', subject: 'Hi', text: 'hi' });
    assert.match(await runToolError(env, 'unsubscribe', { email_id: none }), /no List-Unsubscribe header/);

    // header with List-Unsubscribe-Post but a loopback https URL is refused when private hosts are not allowed
    calls.length = 0;
    const strict = await setupAgentEnv({ fetchImpl: fakeFetch, allowPrivateUnsubscribeHosts: false });
    try {
      strict.server.addEmail({
        from: 'list@example.test',
        subject: 'Loop',
        text: 'l',
        headers: {
          'List-Unsubscribe': '<https://127.0.0.1/unsub>',
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      });
      const msg = await runToolError(strict, 'unsubscribe', { email_id: 'M1' });
      assert.match(msg, /private or local host/);
      assert.equal(calls.length, 0);
    } finally {
      await strict.dispose();
    }
  } finally {
    await env.dispose();
  }
});

test('unsubscribe: private/local host detection helper', () => {
  for (const h of ['localhost', 'foo.localhost', 'printer.local', 'svc.internal', 'box.home.arpa', '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '[::1]', '::1', 'fc00::1', 'fe80::1', 'intranet', '']) {
    assert.equal(isBlockedUnsubscribeHost(h), true, `${h} should be blocked`);
  }
  for (const h of ['lists.example.test', 'example.com', '8.8.8.8', '172.32.0.1', '100.128.0.1']) {
    assert.equal(isBlockedUnsubscribeHost(h), false, `${h} should be allowed`);
  }
});
