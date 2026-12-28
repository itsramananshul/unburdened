// Applying classifications to the mail server.
//
// Label changes only ever ADD: label keywords like "$label:career/interviews" and, when
// mailbox mirroring is enabled, memberships in real mailboxes like AI/Career/Interviews.
// Existing keywords and mailbox memberships are kept, so an email is never made exclusive
// to one mailbox, and mailboxes are never deleted. Archive, snooze and follow-up changes
// move emails between mailboxes and are described in their own modules. Every change is
// written to the audit log as 'pending' before the server is touched and marked 'applied'
// once verified, so a crash can be recovered.
// All server access goes through the MailStore interface.

import type { EmailMeta } from '../mail/email.ts';
import { labelIdFromKeyword, type AppConfig, type LabelDef } from '../config.ts';
import type { AcceptedLabel, ClassificationDecision } from '../classify/classifier.ts';
import type { ChangeRow, Store } from '../store/store.ts';
import { recordCorrections } from './corrections.ts';
import type { WorkerContext } from './context.ts';

export type ObservedMeta = EmailMeta;

/** Update the mirror of server state. When contentHash is omitted the previous hash is kept. */
export function mirrorFromMeta(store: Store, meta: ObservedMeta, contentHash?: string, now: number = Date.now()): void {
  store.upsertMirror({
    emailId: meta.emailId,
    threadId: meta.threadId,
    ...(contentHash !== undefined ? { contentHash } : {}),
    blobId: meta.blobId,
    size: meta.size,
    subject: meta.subject,
    fromText: meta.fromText,
    receivedAt: meta.receivedAt,
    keywords: meta.keywords,
    mailboxIds: meta.mailboxIds,
    now,
  });
}

export function sameStringSet(a: string[], b: string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

/** Structured reason for the audit log: which labels were added, by rule or model, with confidence. */
export function buildChangeReason(decision: ClassificationDecision, addedLabels: string[]): Record<string, unknown> {
  const added = new Set(addedLabels);
  const labels = decision.accepted
    .filter((a) => added.has(a.label))
    .map((a) => ({
      label: a.label,
      source: a.source,
      confidence: a.confidence,
      ...(a.ruleId ? { ruleId: a.ruleId } : {}),
      ...(a.reason ? { reason: a.reason } : {}),
    }));
  const sources = new Set(labels.map((l) => l.source));
  return {
    source: sources.size > 1 ? 'rule+model' : (labels[0]?.source ?? 'none'),
    labels,
    model: decision.model.called
      ? { provider: decision.model.provider, model: decision.model.model, promptVersion: decision.model.promptVersion }
      : null,
    rejected: decision.rejected,
  };
}

export type ApplyStatus = 'applied' | 'no-labels' | 'already-labeled' | 'email-gone' | 'stale';

export interface ApplyResult {
  status: ApplyStatus;
  changed: boolean;
  changeId: number | null;
  addedLabels: string[];
  addedKeywords: string[];
  addedMailboxIds: string[];
  mailboxPaths: string[];
  observed: { keywords: string[]; mailboxIds: string[] } | null;
}

export interface ApplyInput {
  emailId: string;
  decision: ClassificationDecision;
  runId: number;
  contentHash: string;
  /** blobId of the email the decision was made from; if the server has a different blob now, skip. */
  expectedBlobId: string | null;
}

function emptyResult(status: ApplyStatus, observed: ApplyResult['observed']): ApplyResult {
  return { status, changed: false, changeId: null, addedLabels: [], addedKeywords: [], addedMailboxIds: [], mailboxPaths: [], observed };
}

export async function planLabelChanges(
  config: AppConfig,
  meta: EmailMeta,
  decision: ClassificationDecision,
  suppressedLabels: string[],
  findPath: (path: string[]) => Promise<string | null>,
) {
  const curKw = new Set(meta.keywords);
  const curMb = new Set(meta.mailboxIds);
  const suppressed = new Set(suppressedLabels);
  // A label may be missing its keyword, its mailbox membership (e.g. keyed earlier without
  // mirroring), or both. Each missing piece is added; labels with nothing missing are skipped.
  const toAdd: { def: LabelDef; accepted: AcceptedLabel; addKeyword: boolean; addMailbox: boolean }[] = [];
  for (const accepted of decision.accepted) {
    const def = config.labelIndex.defs.get(accepted.label);
    if (!def) continue;
    if (suppressed.has(def.id)) continue;
    const addKeyword = !curKw.has(def.keyword);
    let addMailbox = false;
    if (config.apply.mirrorMailboxes) {
      const existingId = await findPath(def.mailboxPath);
      addMailbox = existingId === null || !curMb.has(existingId);
    }
    if (!addKeyword && !addMailbox) continue;
    toAdd.push({ def, accepted, addKeyword, addMailbox });
  }
  return toAdd;
}

export async function applyDecision(ctx: WorkerContext, input: ApplyInput): Promise<ApplyResult> {
  const { mail, store, config } = ctx;
  const meta = (await mail.getEmailMeta([input.emailId])).get(input.emailId);
  if (!meta) return emptyResult('email-gone', null);
  if ((meta.blobId ?? null) !== (input.expectedBlobId ?? null)) {
    // The content changed between classification and apply; the newer content gets its own job.
    return emptyResult('stale', { keywords: meta.keywords, mailboxIds: meta.mailboxIds });
  }

  // A user may have edited the labels while the model was running.
  recordCorrections(ctx, input.runId, meta, store.getMirror(input.emailId));
  const toAdd = await planLabelChanges(config, meta, input.decision, store.getSuppressions(input.emailId), path => ctx.mailboxes.findPath(path));
  if (toAdd.length === 0) {
    mirrorFromMeta(store, meta, input.contentHash, ctx.now());
    return emptyResult(input.decision.accepted.length > 0 ? 'already-labeled' : 'no-labels', {
      keywords: meta.keywords,
      mailboxIds: meta.mailboxIds,
    });
  }

  const addedLabels: string[] = [];
  const addedKeywords: string[] = [];
  const addedMailboxIds: string[] = [];
  const mailboxPaths: string[] = [];
  for (const t of toAdd) {
    let contributed = false;
    if (t.addKeyword) {
      addedKeywords.push(t.def.keyword);
      contributed = true;
    }
    if (t.addMailbox) {
      const mailboxId = await ctx.mailboxes.ensurePath(t.def.mailboxPath);
      mailboxPaths.push(t.def.mailboxPath.join('/'));
      if (!meta.mailboxIds.includes(mailboxId) && !addedMailboxIds.includes(mailboxId)) {
        addedMailboxIds.push(mailboxId);
        contributed = true;
      }
    }
    if (contributed) addedLabels.push(t.def.id);
  }
  if (addedKeywords.length === 0 && addedMailboxIds.length === 0) {
    // Everything already matches (e.g. created concurrently by another client).
    mirrorFromMeta(store, meta, input.contentHash, ctx.now());
    return emptyResult('already-labeled', { keywords: meta.keywords, mailboxIds: meta.mailboxIds });
  }

  const changeId = store.insertPendingChange({
    runId: input.runId,
    emailId: input.emailId,
    op: 'label',
    beforeKeywords: meta.keywords,
    beforeMailboxIds: meta.mailboxIds,
    afterKeywords: [...meta.keywords, ...addedKeywords],
    afterMailboxIds: [...meta.mailboxIds, ...addedMailboxIds],
    addedLabels,
    addedKeywords,
    addedMailboxIds,
    reason: { ...buildChangeReason(input.decision, addedLabels), mailboxPaths },
    now: ctx.now(),
  });

  try {
    if (addedKeywords.length > 0) await mail.setKeywords(input.emailId, { add: addedKeywords });
    if (addedMailboxIds.length > 0) await mail.addToMailboxes(input.emailId, addedMailboxIds);
  } catch (err) {
    store.markChangeStatus(changeId, 'failed', (err as Error).message);
    throw err;
  }

  let fresh: ObservedMeta | undefined;
  try {
    fresh = (await mail.getEmailMeta([input.emailId])).get(input.emailId);
  } catch (err) {
    // The patch was accepted but could not be verified. Leave the audit row 'pending' so
    // recovery resolves it once the server is reachable again; the job will be retried.
    throw new Error(`labels were sent but could not be verified: ${(err as Error).message}`);
  }
  if (!fresh) {
    store.markChangeStatus(changeId, 'conflict', 'email disappeared after the patch was applied');
    return {
      status: 'email-gone',
      changed: true,
      changeId,
      addedLabels,
      addedKeywords,
      addedMailboxIds,
      mailboxPaths,
      observed: null,
    };
  }
  const missing = [...addedKeywords.filter((k) => !fresh!.keywords.includes(k)), ...addedMailboxIds.filter((m) => !fresh!.mailboxIds.includes(m))];
  const notes = missing.length > 0 ? `not observed after set: ${missing.join(', ')}` : null;
  store.markChangeApplied(changeId, { keywords: fresh.keywords, mailboxIds: fresh.mailboxIds }, notes, ctx.now());
  mirrorFromMeta(store, fresh, input.contentHash, ctx.now());
  return {
    status: 'applied',
    changed: true,
    changeId,
    addedLabels,
    addedKeywords,
    addedMailboxIds,
    mailboxPaths,
    observed: { keywords: fresh.keywords, mailboxIds: fresh.mailboxIds },
  };
}

export interface RecoverSummary {
  applied: number;
  skipped: number;
  conflicts: number;
  failed: number;
}

/**
 * Resolve audit rows left 'pending' by a crash (the process died between writing the audit
 * row and recording the outcome). Label and undo rows are resolved observationally and
 * never patch the server. Archive, snooze and follow-up rows may finish their remaining
 * removals (never additions) when all their additions are already present.
 */
export async function recoverPendingChanges(ctx: WorkerContext): Promise<RecoverSummary> {
  const summary: RecoverSummary = { applied: 0, skipped: 0, conflicts: 0, failed: 0 };
  const { store, mail } = ctx;
  const pending = store.listPendingChanges();
  if (pending.length === 0) return summary;
  const metas = await mail.getEmailMeta([...new Set(pending.map((c) => c.emailId))]);
  const now = ctx.now();

  for (const row of pending) {
    const meta = metas.get(row.emailId);
    if (!meta && row.op === 'draft-undo') {
      // The draft was destroyed before the crash: the undo did happen.
      store.markChangeApplied(row.id, { keywords: [], mailboxIds: [] }, 'recovered after restart', now);
      const revertsId = typeof row.reason.revertsChangeId === 'number' ? row.reason.revertsChangeId : null;
      const original = revertsId !== null ? store.getChange(revertsId) : null;
      if (original && original.status === 'applied') store.markChangeUndone(original.id, row.runId, now);
      const draftRow = store.getAutoDraftByDraftEmail(row.emailId);
      if (draftRow) store.markAutoDraft(draftRow.id, { status: 'undone', now });
      store.deleteMirror(row.emailId);
      summary.applied++;
      continue;
    }
    if (meta && row.op === 'draft-undo') {
      store.markChangeStatus(row.id, 'skipped', 'recovered: the draft was never removed');
      summary.skipped++;
      continue;
    }
    if (!meta) {
      store.markChangeStatus(row.id, 'failed', 'recovered: email no longer exists');
      summary.failed++;
      continue;
    }
    const curKw = new Set(meta.keywords);
    const curMb = new Set(meta.mailboxIds);
    const removedItems = [...row.addedKeywords, ...row.addedMailboxIds];
    const stillPresent = removedItems.filter((x) => curKw.has(x) || curMb.has(x));
    const unchangedFromBefore = sameStringSet(row.beforeKeywords, meta.keywords) && sameStringSet(row.beforeMailboxIds, meta.mailboxIds);

    if (row.op === 'undo') {
      if (stillPresent.length === 0) {
        store.markChangeApplied(row.id, { keywords: meta.keywords, mailboxIds: meta.mailboxIds }, 'recovered after restart', now);
        const revertsId = typeof row.reason.revertsChangeId === 'number' ? row.reason.revertsChangeId : null;
        if (revertsId !== null) {
          const original = store.getChange(revertsId);
          if (original && original.status === 'applied') store.markChangeUndone(original.id, row.runId, now);
        }
        const labels = Array.isArray(row.reason.removedLabels) ? (row.reason.removedLabels as string[]) : [];
        for (const label of labels) store.addSuppression(row.emailId, label, 'undo', new Date(now));
        mirrorFromMeta(store, meta, undefined, now);
        summary.applied++;
      } else if (unchangedFromBefore) {
        store.markChangeStatus(row.id, 'skipped', 'recovered: undo was never applied');
        summary.skipped++;
      } else {
        store.markChangeStatus(row.id, 'conflict', 'recovered: server state differs from before and after the undo; left untouched');
        summary.conflicts++;
      }
      continue;
    }

    const allAdditionsPresent =
      row.addedKeywords.every((k) => curKw.has(k)) && row.addedMailboxIds.every((m) => curMb.has(m));
    if (row.op === 'label') {
      if (allAdditionsPresent) {
        store.markChangeApplied(row.id, { keywords: meta.keywords, mailboxIds: meta.mailboxIds }, 'recovered after restart', now);
        mirrorFromMeta(store, meta, undefined, now);
        summary.applied++;
      } else if (unchangedFromBefore) {
        store.markChangeStatus(row.id, 'skipped', 'recovered: change was never applied');
        summary.skipped++;
      } else {
        store.markChangeStatus(row.id, 'conflict', 'recovered: server state differs from before and after the change; left untouched');
        summary.conflicts++;
      }
      continue;
    }

    // Archive, snooze-return, follow-up and archive-undo changes both add and remove items.
    // They are resolved observationally too, except that a crash after the additions were
    // applied but before all removals finished lets recovery complete the missing removals
    // (an idempotent finish of the same change; nothing is ever added out of thin air).
    const allRemovalsDone =
      row.removedKeywords.every((k) => !curKw.has(k)) && row.removedMailboxIds.every((m) => !curMb.has(m));
    const finishUndoBookkeeping = () => {
      const revertsId = typeof row.reason.revertsChangeId === 'number' ? row.reason.revertsChangeId : null;
      if (revertsId !== null) {
        const original = store.getChange(revertsId);
        if (original && original.status === 'applied') store.markChangeUndone(original.id, row.runId, now);
      }
      const labels = Array.isArray(row.reason.removedLabels) ? (row.reason.removedLabels as string[]) : [];
      for (const label of labels) store.addSuppression(row.emailId, label, 'undo', new Date(now));
    };
    if (allAdditionsPresent && allRemovalsDone) {
      store.markChangeApplied(row.id, { keywords: meta.keywords, mailboxIds: meta.mailboxIds }, 'recovered after restart', now);
      finishUndoBookkeeping();
      mirrorFromMeta(store, meta, undefined, now);
      summary.applied++;
    } else if (unchangedFromBefore) {
      store.markChangeStatus(row.id, 'skipped', 'recovered: change was never applied');
      summary.skipped++;
    } else if (allAdditionsPresent) {
      const removeKw = row.removedKeywords.filter((k) => curKw.has(k));
      const removeMb = row.removedMailboxIds.filter((m) => curMb.has(m));
      try {
        if (removeKw.length > 0) await mail.setKeywords(row.emailId, { remove: removeKw });
        if (removeMb.length > 0) await mail.removeFromMailboxes(row.emailId, removeMb);
        const fresh = (await mail.getEmailMeta([row.emailId])).get(row.emailId);
        if (!fresh) {
          store.markChangeStatus(row.id, 'failed', 'recovered: email no longer exists');
          summary.failed++;
          continue;
        }
        const freshKw = new Set(fresh.keywords);
        const freshMb = new Set(fresh.mailboxIds);
        const complete = row.removedKeywords.every((k) => !freshKw.has(k)) && row.removedMailboxIds.every((m) => !freshMb.has(m));
        if (complete) {
          store.markChangeApplied(row.id, { keywords: fresh.keywords, mailboxIds: fresh.mailboxIds }, 'recovered after restart (completed remaining removals)', now);
          finishUndoBookkeeping();
          mirrorFromMeta(store, fresh, undefined, now);
          summary.applied++;
        } else {
          store.markChangeStatus(row.id, 'conflict', 'recovered: removals still missing after recovery; left for inspection');
          summary.conflicts++;
        }
      } catch {
        // Leave the row pending so the next cycle can try again.
        summary.failed++;
      }
    } else {
      store.markChangeStatus(row.id, 'conflict', 'recovered: server state differs from before and after the change; left untouched');
      summary.conflicts++;
    }
  }
  return summary;
}

/** Labels whose keyword is in the given keyword list (for undo suppressions). */
export function labelsFromKeywords(keywords: string[], config: AppConfig): string[] {
  const out: string[] = [];
  for (const kw of keywords) {
    const id = labelIdFromKeyword(kw, config.labels.keywordPrefix);
    if (id !== null && config.labelIndex.defs.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

export type { ChangeRow };
