// Undo a run: put back the emails that run changed.
//
// Undo is surgical. For every applied label change of the run it removes ONLY the keywords
// and mailbox memberships that the run itself added. For an applied auto-archive change it
// puts the email back in its previous mailbox (Inbox) and removes it from Archive. Everything
// else on the email (existing labels, flags, other mailboxes) is untouched, and mailboxes
// are never deleted. For labels the current keywords and memberships must match
// the recorded post-run snapshot, even if the user only changed an unrelated flag.
// A filing is undone like an archive (back to Inbox for a move, out of the folder), a reminder
// by removing the keywords and Inbox membership it added, and an automatic reply draft by
// destroying that draft, only if it is still the unchanged draft the worker saved. A workflow
// change (labels, read, star, folders, archive, snooze of one email) is undone like an archive.

import type { ChangeRow, RunStatus } from '../store/store.ts';
import { DRAFT_KEYWORD } from './autopilot-util.ts';
import { labelsFromKeywords, mirrorFromMeta, sameStringSet } from './apply.ts';
import type { WorkerContext } from './context.ts';

export interface UndoSkip {
  emailId: string;
  changeId: number;
  reason: 'email-gone' | 'changed-since' | 'nothing-added' | 'not-supported';
  detail?: string;
}

export interface UndoFailure {
  emailId: string;
  changeId: number;
  error: string;
}

export interface UndoResult {
  runId: number;
  undoOf: number;
  status: RunStatus;
  restored: number;
  alreadyUndone: number;
  skipped: UndoSkip[];
  failed: UndoFailure[];
}

export async function undoRun(ctx: WorkerContext, targetRunId: number): Promise<UndoResult> {
  const { store, mail, config } = ctx;
  const target = store.getRun(targetRunId);
  if (!target) throw new Error(`run ${targetRunId} not found`);
  if (target.kind === 'undo') throw new Error(`run ${targetRunId} is an undo run and cannot be undone`);
  if (target.dryRun) throw new Error(`run ${targetRunId} was a dry run; nothing was changed on the server`);

  const all = store.listChangesByRun(targetRunId).filter((c) => UNDOABLE_OPS.has(c.op));
  const applied = all.filter((c) => c.status === 'applied');
  const alreadyUndone = all.filter((c) => c.status === 'undone').length;
  if (applied.length === 0) {
    throw new Error(alreadyUndone > 0 ? `run ${targetRunId} has already been undone` : `run ${targetRunId} has no applied label changes to undo`);
  }

  const undoRunId = store.createRun({ kind: 'undo', params: { undoOf: targetRunId }, now: new Date(ctx.now()) });
  const result: UndoResult = {
    runId: undoRunId,
    undoOf: targetRunId,
    status: 'done',
    restored: 0,
    alreadyUndone,
    skipped: [],
    failed: [],
  };

  try {
    for (const change of applied) {
      if (change.op === 'draft') {
        await undoDraft(ctx, change, undoRunId, targetRunId, result);
        continue;
      }
      const meta = (await mail.getEmailMeta([change.emailId])).get(change.emailId);
      if (!meta) {
        result.skipped.push({ emailId: change.emailId, changeId: change.id, reason: 'email-gone' });
        continue;
      }
      // Archive, filing and reminder changes also restore what they removed and are not
      // blocked by unrelated edits (the owner reading or flagging the email).
      const isArchive = change.op === 'archive' || change.op === 'file' || change.op === 'reminder' || change.op === 'workflow';
      const removedKeywords = [...change.addedKeywords];
      const removedMailboxIds = [...change.addedMailboxIds];
      // An archive change also removed the email from its previous mailbox (Inbox); undo
      // puts it back there first, then removes it from Archive.
      const restoredKeywords = isArchive ? [...change.removedKeywords] : [];
      const restoredMailboxIds = isArchive ? [...change.removedMailboxIds] : [];
      if (removedKeywords.length === 0 && removedMailboxIds.length === 0 && restoredKeywords.length === 0 && restoredMailboxIds.length === 0) {
        result.skipped.push({ emailId: change.emailId, changeId: change.id, reason: 'nothing-added' });
        continue;
      }
      const curKw = new Set(meta.keywords);
      const curMb = new Set(meta.mailboxIds);
      const missing = [
        ...removedKeywords.filter((k) => !curKw.has(k)),
        ...removedMailboxIds.filter((m) => !curMb.has(m)),
      ];
      const edited = !isArchive && (
        !sameStringSet(change.afterKeywords, meta.keywords) ||
        !sameStringSet(change.afterMailboxIds, meta.mailboxIds)
      );
      if (missing.length > 0 || edited) {
        result.skipped.push({
          emailId: change.emailId,
          changeId: change.id,
          reason: 'changed-since',
          detail: missing.length ? `no longer present: ${missing.join(', ')}` : 'keywords or mailbox memberships changed',
        });
        continue;
      }

      const removedLabels = labelsFromKeywords(removedKeywords, config);
      const toAddKeywords = restoredKeywords.filter((k) => !curKw.has(k));
      const toAddMailboxIds = restoredMailboxIds.filter((m) => !curMb.has(m));
      const afterKeywords = [...new Set([...meta.keywords.filter((k) => !removedKeywords.includes(k)), ...toAddKeywords])];
      const afterMailboxIds = [...new Set([...meta.mailboxIds.filter((m) => !removedMailboxIds.includes(m)), ...toAddMailboxIds])];
      if (afterMailboxIds.length === 0) {
        result.skipped.push({ emailId: change.emailId, changeId: change.id, reason: 'changed-since', detail: 'undo would leave the email in no mailbox' });
        continue;
      }

      const undoRowId = store.insertPendingChange({
        runId: undoRunId,
        emailId: change.emailId,
        op: change.op === 'archive' ? 'archive-undo' : change.op === 'file' ? 'file-undo' : change.op === 'reminder' ? 'reminder-undo' : change.op === 'workflow' ? 'workflow-undo' : 'undo',
        beforeKeywords: meta.keywords,
        beforeMailboxIds: meta.mailboxIds,
        afterKeywords,
        afterMailboxIds,
        addedLabels: [],
        ...(isArchive
          ? {
              addedKeywords: toAddKeywords,
              addedMailboxIds: toAddMailboxIds,
              removedKeywords,
              removedMailboxIds,
              reason: {
                source: 'undo',
                undoOf: targetRunId,
                revertsChangeId: change.id,
                restoredMailboxIds,
                removedMailboxIds,
              },
            }
          : {
              addedKeywords: removedKeywords,
              addedMailboxIds: removedMailboxIds,
              reason: {
                source: 'undo',
                undoOf: targetRunId,
                revertsChangeId: change.id,
                removedLabels,
                removedFrom: { keywords: removedKeywords, mailboxIds: removedMailboxIds },
              },
            }),
        now: ctx.now(),
      });

      try {
        // Add first, then remove, so the email is never left in zero mailboxes.
        if (toAddKeywords.length > 0) await mail.setKeywords(change.emailId, { add: toAddKeywords });
        if (toAddMailboxIds.length > 0) await mail.addToMailboxes(change.emailId, toAddMailboxIds);
        if (removedKeywords.length > 0) await mail.setKeywords(change.emailId, { remove: removedKeywords });
        if (removedMailboxIds.length > 0) await mail.removeFromMailboxes(change.emailId, removedMailboxIds);
      } catch (err) {
        const message = (err as Error).message;
        store.markChangeStatus(undoRowId, 'failed', message);
        result.failed.push({ emailId: change.emailId, changeId: change.id, error: message });
        continue;
      }

      let fresh;
      try {
        fresh = (await mail.getEmailMeta([change.emailId])).get(change.emailId);
      } catch (err) {
        // The removal was sent but could not be verified; the pending undo row is resolved
        // by recovery on the next run. Stop now so we do not blindly continue.
        throw new Error(`undo was sent but could not be verified: ${(err as Error).message}`);
      }
      if (!fresh) {
        store.markChangeStatus(undoRowId, 'conflict', 'email disappeared after undo patch');
        result.failed.push({ emailId: change.emailId, changeId: change.id, error: 'email disappeared after undo patch' });
        continue;
      }
      const stillThere = [
        ...removedKeywords.filter((k) => fresh!.keywords.includes(k)),
        ...removedMailboxIds.filter((m) => fresh!.mailboxIds.includes(m)),
      ];
      const stillMissing = [
        ...toAddKeywords.filter((k) => !fresh!.keywords.includes(k)),
        ...toAddMailboxIds.filter((m) => !fresh!.mailboxIds.includes(m)),
      ];
      const notes = [...(stillThere.length > 0 ? [`not removed: ${stillThere.join(', ')}`] : []), ...(stillMissing.length > 0 ? [`not restored: ${stillMissing.join(', ')}`] : [])];
      store.markChangeApplied(undoRowId, { keywords: fresh.keywords, mailboxIds: fresh.mailboxIds }, notes.length > 0 ? notes.join('; ') : null, ctx.now());
      store.markChangeUndone(change.id, undoRunId, ctx.now());
      for (const label of removedLabels) store.addSuppression(change.emailId, label, 'undo', new Date(ctx.now()));
      mirrorFromMeta(store, fresh, undefined, ctx.now());
      result.restored++;
    }
    result.status = result.failed.length > 0 ? 'completed_with_errors' : 'done';
    store.finishRun(undoRunId, result.status, { ...result, skipped: result.skipped, failed: result.failed }, null, new Date(ctx.now()));
    return result;
  } catch (err) {
    result.status = 'failed';
    try {
      store.finishRun(undoRunId, 'failed', { ...result, error: (err as Error).message }, null, new Date(ctx.now()));
    } catch {
      /* ignore */
    }
    throw err;
  }
}

const UNDOABLE_OPS = new Set<string>(['label', 'archive', 'file', 'reminder', 'draft', 'workflow']);

/**
 * Undo an automatic reply draft: destroy it, but only while it is still the unchanged draft
 * the worker saved (same content, still a draft). A draft the owner edited, or one that was
 * sent, is left alone. This is the only deletion the worker ever makes.
 */
async function undoDraft(ctx: WorkerContext, change: ChangeRow, undoRunId: number, targetRunId: number, result: UndoResult): Promise<void> {
  const { store, mail } = ctx;
  const draftRow = store.getAutoDraftByDraftEmail(change.emailId);
  const meta = (await mail.getEmailMeta([change.emailId])).get(change.emailId);
  if (!meta) {
    result.skipped.push({ emailId: change.emailId, changeId: change.id, reason: 'email-gone' });
    return;
  }
  const blobId = typeof change.reason.blobId === 'string' ? change.reason.blobId : null;
  if (!meta.keywords.includes(DRAFT_KEYWORD) || (blobId !== null && meta.blobId !== blobId)) {
    result.skipped.push({ emailId: change.emailId, changeId: change.id, reason: 'changed-since', detail: 'the draft was edited or is no longer a draft; left as is' });
    return;
  }
  if (!mail.destroyDraft) {
    result.skipped.push({ emailId: change.emailId, changeId: change.id, reason: 'not-supported', detail: 'this mail backend cannot remove drafts; delete it by hand' });
    return;
  }
  const undoRowId = store.insertPendingChange({
    runId: undoRunId,
    emailId: change.emailId,
    op: 'draft-undo',
    beforeKeywords: meta.keywords,
    beforeMailboxIds: meta.mailboxIds,
    afterKeywords: [],
    afterMailboxIds: [],
    addedLabels: [],
    reason: { source: 'undo', undoOf: targetRunId, revertsChangeId: change.id, destroyedDraft: change.emailId, blobId: meta.blobId },
    now: ctx.now(),
  });
  try {
    await mail.destroyDraft(change.emailId);
  } catch (err) {
    const message = (err as Error).message;
    store.markChangeStatus(undoRowId, 'failed', message);
    result.failed.push({ emailId: change.emailId, changeId: change.id, error: message });
    return;
  }
  const still = (await mail.getEmailMeta([change.emailId])).get(change.emailId);
  if (still) {
    store.markChangeStatus(undoRowId, 'conflict', 'draft still present after destroy');
    result.failed.push({ emailId: change.emailId, changeId: change.id, error: 'draft still present after destroy' });
    return;
  }
  store.markChangeApplied(undoRowId, { keywords: [], mailboxIds: [] }, null, ctx.now());
  store.markChangeUndone(change.id, undoRunId, ctx.now());
  if (draftRow) store.markAutoDraft(draftRow.id, { status: 'undone', now: ctx.now() });
  store.deleteMirror(change.emailId);
  store.addAuditEvent({
    kind: 'draft-undone',
    emailId: typeof change.reason.sourceEmailId === 'string' ? change.reason.sourceEmailId : change.emailId,
    subject: typeof change.reason.subject === 'string' ? change.reason.subject : null,
    detail: { draftEmailId: change.emailId, undoRunId, undoOf: targetRunId },
    now: ctx.now(),
  });
  result.restored++;
}
