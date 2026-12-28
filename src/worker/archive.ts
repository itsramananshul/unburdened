// Auto-archive: move matching emails out of Inbox into the Archive mailbox.
//
// Archive means exactly two things: ADD the email to the Archive mailbox (role "archive",
// created if the server has none) and REMOVE it from Inbox. Mail is never deleted and no
// other mailbox membership is touched. A rule only acts when it is explicitly approved;
// unapproved rules only write an audit event saying what they would have archived.
// Emails marked important, and emails the user previously moved back to Inbox after an
// auto-archive, are never auto-archived. Every archive is its own run and can be undone.

import type { AutoArchiveRuleConfig, AppConfig } from '../config.ts';
import type { EmailMeta } from '../mail/email.ts';
import type { PriorityRow } from '../store/store.ts';
import { mirrorFromMeta } from './apply.ts';
import type { WorkerContext } from './context.ts';
import { hasArchiveCorrection } from './autopilot-util.ts';

export interface ArchiveOutcome {
  archived: boolean;
  ruleId: string | null;
  runId: number | null;
  changeId: number | null;
}

export function matchingArchiveRules(config: AppConfig, acceptedLabels: string[], matchedRuleIds: string[]): AutoArchiveRuleConfig[] {
  const labels = new Set(acceptedLabels);
  const rules = new Set(matchedRuleIds);
  return config.autoArchive.rules.filter((r) => r.labels.some((l) => labels.has(l)) || r.rules.some((id) => rules.has(id)));
}

async function inboxMailboxId(ctx: WorkerContext): Promise<string> {
  const byRole = await ctx.mailboxes.findByRole('inbox');
  if (byRole) return byRole.id;
  return ctx.mailboxes.ensurePath(['Inbox']);
}

export async function runAutoArchive(
  ctx: WorkerContext,
  input: {
    emailId: string;
    contentHash: string;
    acceptedLabels: string[];
    matchedRuleIds: string[];
    priority: PriorityRow | null;
  },
): Promise<ArchiveOutcome> {
  const { config, mail, store } = ctx;
  const outcome: ArchiveOutcome = { archived: false, ruleId: null, runId: null, changeId: null };
  if (!config.autoArchive.enabled || config.autoArchive.rules.length === 0) return outcome;
  const matched = matchingArchiveRules(config, input.acceptedLabels, input.matchedRuleIds);
  if (matched.length === 0) return outcome;

  const meta = (await mail.getEmailMeta([input.emailId])).get(input.emailId);
  if (!meta) return outcome;
  const inboxId = await inboxMailboxId(ctx);
  if (!meta.mailboxIds.includes(inboxId)) return outcome; // already out of Inbox

  const now = ctx.now();
  const important = input.priority?.priority === 'important';
  const corrected = hasArchiveCorrection(store, input.emailId);

  for (const rule of matched) {
    if (important) {
      store.addAuditEvent({
        kind: 'archive-skipped',
        emailId: input.emailId,
        subject: meta.subject,
        detail: { ruleId: rule.id, approved: rule.approved, reason: 'important' },
        now,
      });
      ctx.log(`auto-archive: not archiving ${input.emailId} (rule ${rule.id}): marked important`);
      continue;
    }
    if (corrected) {
      store.addAuditEvent({
        kind: 'archive-skipped',
        emailId: input.emailId,
        subject: meta.subject,
        detail: { ruleId: rule.id, approved: rule.approved, reason: 'user-moved-back' },
        now,
      });
      ctx.log(`auto-archive: not archiving ${input.emailId} (rule ${rule.id}): user moved it back to Inbox before`);
      continue;
    }
    if (!rule.approved) {
      store.addAuditEvent({
        kind: 'archive-would',
        emailId: input.emailId,
        subject: meta.subject,
        detail: {
          ruleId: rule.id,
          approved: false,
          labels: input.acceptedLabels,
          rules: input.matchedRuleIds,
          ...(rule.note ? { note: rule.note } : {}),
        },
        now: ctx.now(),
      });
      ctx.log(`auto-archive: not approved; would archive ${input.emailId} by rule ${rule.id}`);
      continue;
    }
    return archiveEmail(ctx, { meta, inboxId, rule, input, matchedRuleIds: matched.map((r) => r.id) });
  }
  return outcome;
}

async function archiveEmail(
  ctx: WorkerContext,
  args: {
    meta: EmailMeta;
    inboxId: string;
    rule: AutoArchiveRuleConfig;
    input: { emailId: string; contentHash: string; acceptedLabels: string[]; priority: PriorityRow | null };
    matchedRuleIds: string[];
  },
): Promise<ArchiveOutcome> {
  const { mail, store } = ctx;
  const { meta, inboxId, rule, input } = args;
  const archiveId = await ctx.mailboxes.ensureRole('archive', 'Archive');
  const now = ctx.now();
  const runId = store.createRun({ kind: 'archive', params: { emailId: input.emailId, ruleId: rule.id, trigger: 'auto-archive' }, now: new Date(now) });

  const addArchive = !meta.mailboxIds.includes(archiveId);
  const afterMailboxIds = [...meta.mailboxIds.filter((m) => m !== inboxId), ...(addArchive ? [archiveId] : [])];
  try {
    const changeId = store.insertPendingChange({
      runId,
      emailId: input.emailId,
      op: 'archive',
      beforeKeywords: meta.keywords,
      beforeMailboxIds: meta.mailboxIds,
      afterKeywords: meta.keywords,
      afterMailboxIds,
      addedLabels: [],
      addedKeywords: [],
      addedMailboxIds: addArchive ? [archiveId] : [],
      removedMailboxIds: [inboxId],
      reason: {
        source: 'auto-archive',
        ruleId: rule.id,
        labels: input.acceptedLabels,
        rules: args.matchedRuleIds,
        priority: input.priority?.priority ?? null,
        archiveMailboxId: archiveId,
        inboxMailboxId: inboxId,
        ...(rule.note ? { note: rule.note } : {}),
      },
      now,
    });

    try {
      // Add Archive first so the email always stays in at least one mailbox, then leave Inbox.
      if (addArchive) await mail.addToMailboxes(input.emailId, [archiveId]);
      await mail.removeFromMailboxes(input.emailId, [inboxId]);
    } catch (err) {
      const message = (err as Error).message;
      store.markChangeStatus(changeId, 'failed', message);
      throw err;
    }

    let fresh: EmailMeta | undefined;
    try {
      fresh = (await mail.getEmailMeta([input.emailId])).get(input.emailId);
    } catch (err) {
      throw new Error(`archive was sent but could not be verified: ${(err as Error).message}`);
    }
    if (!fresh) {
      store.markChangeStatus(changeId, 'conflict', 'email disappeared after the archive patch');
      store.finishRun(runId, 'failed', { emailId: input.emailId, ruleId: rule.id, error: 'email disappeared' }, null, new Date(ctx.now()));
      return { archived: false, ruleId: rule.id, runId, changeId };
    }
    const missing: string[] = [];
    if (!fresh.mailboxIds.includes(archiveId)) missing.push(archiveId);
    if (fresh.mailboxIds.includes(inboxId)) missing.push(`still in ${inboxId}`);
    store.markChangeApplied(changeId, { keywords: fresh.keywords, mailboxIds: fresh.mailboxIds }, missing.length > 0 ? `not observed after set: ${missing.join(', ')}` : null, ctx.now());
    mirrorFromMeta(store, fresh, input.contentHash, ctx.now());
    store.addAuditEvent({
      kind: 'archived',
      emailId: input.emailId,
      subject: fresh.subject,
      detail: {
        ruleId: rule.id,
        runId,
        changeId,
        archiveMailboxId: archiveId,
        inboxMailboxId: inboxId,
        labels: input.acceptedLabels,
      },
      now: ctx.now(),
    });
    store.finishRun(runId, 'done', { emailId: input.emailId, ruleId: rule.id, changeId, archiveMailboxId: archiveId, inboxMailboxId: inboxId }, null, new Date(ctx.now()));
    ctx.log(`auto-archive: archived ${input.emailId} by rule ${rule.id} (run ${runId})`);
    return { archived: true, ruleId: rule.id, runId, changeId };
  } catch (err) {
    try {
      store.finishRun(runId, 'failed', { emailId: input.emailId, ruleId: rule.id, error: (err as Error).message }, null, new Date(ctx.now()));
    } catch {
      /* ignore */
    }
    throw err;
  }
}
