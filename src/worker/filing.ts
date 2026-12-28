// Filing into named folders: "everything from GitHub goes into the GitHub folder".
//
// A filing rule names a folder (created if missing) and triggers on label ids and/or
// top-level rule ids, like auto-archive. Two actions:
//  - move: ADD the folder and REMOVE the email from Inbox. Nothing else changes.
//  - copy: ADD the folder and keep the email in Inbox (a split view of the Inbox: the folder
//    shows that kind of mail while it also stays in the Inbox).
// Mail is never deleted and no other mailbox membership or keyword is touched. Only approved
// rules act; unapproved rules only write an audit event saying what they would do. Important
// mail is never moved out of Inbox, and an email the owner took back out of a filing (moved it
// back to Inbox, or removed it from the folder) is never filed again by that rule. Every filing
// is its own run and can be undone with `undo <run-id>`; an undone filing is not redone.

import type { AppConfig, FilingRuleConfig } from '../config.ts';
import type { EmailMeta } from '../mail/email.ts';
import type { ChangeRow, PriorityRow, Store } from '../store/store.ts';
import { mirrorFromMeta } from './apply.ts';
import type { WorkerContext } from './context.ts';

export interface FilingOutcome {
  ruleId: string;
  action: 'move' | 'copy';
  status: 'filed' | 'would-file' | 'skipped';
  reason: string | null;
  folder: string;
  runId: number | null;
  changeId: number | null;
}

export function matchingFilingRules(config: AppConfig, acceptedLabels: string[], matchedRuleIds: string[]): FilingRuleConfig[] {
  const labels = new Set(acceptedLabels);
  const rules = new Set(matchedRuleIds);
  return config.filing.rules.filter((r) => r.labels.some((l) => labels.has(l)) || r.rules.some((id) => rules.has(id)));
}

/** Applied filing changes for an email, newest first. */
export function appliedFilingChanges(store: Store, emailId: string): ChangeRow[] {
  return store
    .listChangesByEmail(emailId)
    .filter((c) => c.op === 'file' && c.status === 'applied')
    .sort((a, b) => b.id - a.id);
}

/** True when the owner took this email back out of a filing done by this rule. */
export function hasFilingCorrection(store: Store, emailId: string, ruleId: string): boolean {
  return store.listAuditEvents({ emailId, kind: 'filing-correction', limit: 50 }).some((e) => e.detail.ruleId === ruleId);
}

function alreadyFiledByRule(store: Store, emailId: string, ruleId: string): boolean {
  return appliedFilingChanges(store, emailId).some((c) => c.reason.ruleId === ruleId);
}

/** True when a filing by this rule was undone: undo counts as "do not file this one". */
function filingWasUndone(store: Store, emailId: string, ruleId: string): boolean {
  return store.listChangesByEmail(emailId).some((c) => c.op === 'file' && c.status === 'undone' && c.reason.ruleId === ruleId);
}

async function inboxMailboxId(ctx: WorkerContext): Promise<string> {
  const byRole = await ctx.mailboxes.findByRole('inbox');
  if (byRole) return byRole.id;
  return ctx.mailboxes.ensurePath(['Inbox']);
}

export async function runFiling(
  ctx: WorkerContext,
  input: {
    emailId: string;
    contentHash: string;
    acceptedLabels: string[];
    matchedRuleIds: string[];
    priority: PriorityRow | null;
  },
): Promise<FilingOutcome[]> {
  const { config, mail, store } = ctx;
  const outcomes: FilingOutcome[] = [];
  if (!config.filing.enabled || config.filing.rules.length === 0) return outcomes;
  const matched = matchingFilingRules(config, input.acceptedLabels, input.matchedRuleIds);
  if (matched.length === 0) return outcomes;

  let meta = (await mail.getEmailMeta([input.emailId])).get(input.emailId);
  if (!meta) return outcomes;
  const inboxId = await inboxMailboxId(ctx);
  const important = input.priority?.priority === 'important';
  let moved = false;

  for (const rule of matched) {
    const folder = rule.folder.join('/');
    const base = { ruleId: rule.id, action: rule.action, folder, runId: null, changeId: null };
    const skip = (reason: string, audit: boolean): void => {
      outcomes.push({ ...base, status: 'skipped', reason });
      if (!audit) return;
      store.addAuditEvent({
        kind: 'filing-skipped',
        emailId: input.emailId,
        subject: meta!.subject,
        detail: { ruleId: rule.id, action: rule.action, folder, approved: rule.approved, reason },
        now: ctx.now(),
      });
    };
    if (filingWasUndone(store, input.emailId, rule.id)) {
      skip('undone-before', false);
      continue;
    }
    if (hasFilingCorrection(store, input.emailId, rule.id)) {
      skip('user-moved-back', true);
      ctx.log(`filing: not filing ${input.emailId} (rule ${rule.id}): the owner took it back out before`);
      continue;
    }
    if (alreadyFiledByRule(store, input.emailId, rule.id)) {
      skip('already-filed', false);
      continue;
    }
    if (rule.action === 'move') {
      if (moved) {
        skip('already-moved-by-another-rule', false);
        continue;
      }
      if (important) {
        skip('important', true);
        ctx.log(`filing: not moving ${input.emailId} (rule ${rule.id}): marked important`);
        continue;
      }
      if (!meta.mailboxIds.includes(inboxId)) {
        skip('not-in-inbox', false);
        continue;
      }
    }
    if (!rule.approved) {
      outcomes.push({ ...base, status: 'would-file', reason: 'not-approved' });
      store.addAuditEvent({
        kind: 'filing-would',
        emailId: input.emailId,
        subject: meta.subject,
        detail: {
          ruleId: rule.id,
          action: rule.action,
          folder,
          approved: false,
          labels: input.acceptedLabels,
          rules: input.matchedRuleIds,
          ...(rule.note ? { note: rule.note } : {}),
        },
        now: ctx.now(),
      });
      ctx.log(`filing: not approved; would ${rule.action} ${input.emailId} to ${folder} by rule ${rule.id}`);
      continue;
    }
    const folderId = await ctx.mailboxes.ensurePath(rule.folder);
    if (folderId === inboxId) {
      skip('folder-is-inbox', false);
      continue;
    }
    if (meta.mailboxIds.includes(folderId) && (rule.action === 'copy' || !meta.mailboxIds.includes(inboxId))) {
      skip('already-in-folder', false);
      continue;
    }
    const res = await fileEmail(ctx, { meta, inboxId, folderId, rule, input, matchedRuleIds: matched.map((r) => r.id) });
    outcomes.push(res.outcome);
    if (res.fresh) meta = res.fresh;
    if (rule.action === 'move' && res.outcome.status === 'filed') moved = true;
  }
  return outcomes;
}

async function fileEmail(
  ctx: WorkerContext,
  args: {
    meta: EmailMeta;
    inboxId: string;
    folderId: string;
    rule: FilingRuleConfig;
    input: { emailId: string; contentHash: string; acceptedLabels: string[]; priority: PriorityRow | null };
    matchedRuleIds: string[];
  },
): Promise<{ outcome: FilingOutcome; fresh: EmailMeta | null }> {
  const { mail, store } = ctx;
  const { meta, inboxId, folderId, rule, input } = args;
  const folder = rule.folder.join('/');
  const move = rule.action === 'move';
  const now = ctx.now();
  const runId = store.createRun({ kind: 'file', params: { emailId: input.emailId, ruleId: rule.id, action: rule.action, folder }, now: new Date(now) });

  const addFolder = !meta.mailboxIds.includes(folderId);
  const removeInbox = move && meta.mailboxIds.includes(inboxId);
  const afterMailboxIds = [...meta.mailboxIds.filter((m) => !(removeInbox && m === inboxId)), ...(addFolder ? [folderId] : [])];
  try {
    const changeId = store.insertPendingChange({
      runId,
      emailId: input.emailId,
      op: 'file',
      beforeKeywords: meta.keywords,
      beforeMailboxIds: meta.mailboxIds,
      afterKeywords: meta.keywords,
      afterMailboxIds,
      addedLabels: [],
      addedKeywords: [],
      addedMailboxIds: addFolder ? [folderId] : [],
      removedMailboxIds: removeInbox ? [inboxId] : [],
      reason: {
        source: 'filing',
        ruleId: rule.id,
        action: rule.action,
        folder,
        folderMailboxId: folderId,
        inboxMailboxId: inboxId,
        labels: input.acceptedLabels,
        rules: args.matchedRuleIds,
        priority: input.priority?.priority ?? null,
        ...(rule.note ? { note: rule.note } : {}),
      },
      now,
    });

    try {
      // Add the folder first so the email always stays in at least one mailbox, then leave Inbox.
      if (addFolder) await mail.addToMailboxes(input.emailId, [folderId]);
      if (removeInbox) await mail.removeFromMailboxes(input.emailId, [inboxId]);
    } catch (err) {
      store.markChangeStatus(changeId, 'failed', (err as Error).message);
      throw err;
    }

    let fresh: EmailMeta | undefined;
    try {
      fresh = (await mail.getEmailMeta([input.emailId])).get(input.emailId);
    } catch (err) {
      throw new Error(`filing was sent but could not be verified: ${(err as Error).message}`);
    }
    if (!fresh) {
      store.markChangeStatus(changeId, 'conflict', 'email disappeared after the filing patch');
      store.finishRun(runId, 'failed', { emailId: input.emailId, ruleId: rule.id, error: 'email disappeared' }, null, new Date(ctx.now()));
      return { outcome: { ruleId: rule.id, action: rule.action, folder, status: 'skipped', reason: 'email-gone', runId, changeId }, fresh: null };
    }
    const missing: string[] = [];
    if (!fresh.mailboxIds.includes(folderId)) missing.push(folderId);
    if (removeInbox && fresh.mailboxIds.includes(inboxId)) missing.push(`still in ${inboxId}`);
    store.markChangeApplied(changeId, { keywords: fresh.keywords, mailboxIds: fresh.mailboxIds }, missing.length > 0 ? `not observed after set: ${missing.join(', ')}` : null, ctx.now());
    mirrorFromMeta(store, fresh, input.contentHash, ctx.now());
    store.addAuditEvent({
      kind: 'filed',
      emailId: input.emailId,
      subject: fresh.subject,
      detail: { ruleId: rule.id, action: rule.action, folder, folderMailboxId: folderId, inboxMailboxId: inboxId, runId, changeId, labels: input.acceptedLabels },
      now: ctx.now(),
    });
    store.finishRun(runId, 'done', { emailId: input.emailId, ruleId: rule.id, action: rule.action, folder, changeId }, null, new Date(ctx.now()));
    ctx.log(`filing: ${move ? 'moved' : 'copied'} ${input.emailId} to ${folder} by rule ${rule.id} (run ${runId})`);
    return { outcome: { ruleId: rule.id, action: rule.action, folder, status: 'filed', reason: null, runId, changeId }, fresh };
  } catch (err) {
    try {
      store.finishRun(runId, 'failed', { emailId: input.emailId, ruleId: rule.id, error: (err as Error).message }, null, new Date(ctx.now()));
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * Called for every observed email state change: when the owner moves a filed email back to
 * Inbox, or takes it out of the folder, that rule never files the email again.
 */
export function observeFilingState(ctx: WorkerContext, meta: { emailId: string; subject: string | null; mailboxIds: string[] }): number {
  const { store } = ctx;
  let corrections = 0;
  for (const change of appliedFilingChanges(store, meta.emailId)) {
    const ruleId = typeof change.reason.ruleId === 'string' ? change.reason.ruleId : null;
    if (ruleId === null || hasFilingCorrection(store, meta.emailId, ruleId)) continue;
    const inboxId = change.removedMailboxIds[0] ?? null;
    const folderId = change.addedMailboxIds[0] ?? (typeof change.reason.folderMailboxId === 'string' ? change.reason.folderMailboxId : null);
    const backInInbox = inboxId !== null && !change.afterMailboxIds.includes(inboxId) && meta.mailboxIds.includes(inboxId);
    const leftFolder = folderId !== null && change.afterMailboxIds.includes(folderId) && !meta.mailboxIds.includes(folderId);
    if (!backInInbox && !leftFolder) continue;
    store.addAuditEvent({
      kind: 'filing-correction',
      emailId: meta.emailId,
      subject: meta.subject,
      detail: {
        ruleId,
        changeId: change.id,
        runId: change.runId,
        folder: change.reason.folder ?? null,
        how: backInInbox ? 'moved-back-to-inbox' : 'removed-from-folder',
        note: 'the owner took the email back out of this filing; this rule will not file it again',
      },
      now: ctx.now(),
    });
    ctx.log(`filing: owner took ${meta.emailId} back out of rule ${ruleId}; it will not be filed by that rule again`);
    corrections++;
  }
  return corrections;
}
