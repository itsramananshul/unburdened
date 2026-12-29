// Processes one classification job: fetch the email, classify it (rules first, then the
// model with recent corrections as few-shot examples and per-email suppressions), store
// the model output and the decision, then apply the accepted labels as keywords and
// mailbox memberships. Failures are thrown so the caller can retry with backoff.

import { classifyEmail, type ClassificationDecision } from '../classify/classifier.ts';
import type { CorrectionExample } from '../classify/prompt.ts';
import { emailContentHash, formatAddress } from '../mail/email.ts';
import type { JobRow, PriorityRow } from '../store/store.ts';
import { applyDecision } from './apply.ts';
import { runAutoArchive, type ArchiveOutcome } from './archive.ts';
import { isIncomingMail } from './autopilot-util.ts';
import { ruleHeaderNames, type WorkerContext } from './context.ts';
import { maybeCreateDraft, type DraftOutcome } from './drafts.ts';
import { runFiling, type FilingOutcome } from './filing.ts';
import { runWorkflows, type WorkflowOutcome } from '../workflows/run.ts';
import { workflowStoreFor } from '../workflows/store.ts';
import { evaluateFollowUp, sentMailboxIds, type FollowUpEvalOutcome } from './followup.ts';
import { applyPriority, type PriorityOutcome } from './priority.ts';
import { scheduleReminder, type ReminderScheduleOutcome } from './reminders.ts';
import { summarizeEmail, type SummaryOutcome } from './summaries.ts';
import { deliverImportantWebhook } from './webhook.ts';

export type ProcessOutcome =
  | { status: 'applied'; changeId: number | null; addedLabels: string[] }
  | { status: 'unchanged'; reason: 'no-labels' | 'already-labeled' | 'stale' }
  | { status: 'email-gone' }
  | { status: 'duplicate' };

export function decisionPayload(decision: ClassificationDecision): Record<string, unknown> {
  return {
    contentHash: decision.contentHash,
    ruleMatches: decision.ruleMatches,
    accepted: decision.accepted,
    rejected: decision.rejected,
    model: {
      called: decision.model.called,
      provider: decision.model.provider,
      model: decision.model.model,
      promptVersion: decision.model.promptVersion,
      raw: decision.model.raw,
      parsed: decision.model.parsed,
      error: decision.model.error,
    },
    error: decision.error,
  };
}

export async function processJob(ctx: WorkerContext, job: JobRow, runId: number): Promise<ProcessOutcome> {
  const { mail, store, config, provider } = ctx;
  const emailId = job.emailId;
  let contentHash = job.contentHash;

  const res = await mail.getEmails([emailId], { headers: ruleHeaderNames(config) });
  const email = res.emails[0];
  if (!email) {
    store.completeJob(job.id, ctx.now());
    store.deleteMirror(emailId);
    return { status: 'email-gone' };
  }
  const actualHash = emailContentHash(email);
  if (actualHash !== contentHash) {
    // The email changed after the job was enqueued: follow the new content.
    const ok = store.retargetJobHash(job.id, actualHash, ctx.now());
    if (!ok) {
      // Another job for the same content already exists; this one is redundant.
      store.completeJob(job.id, ctx.now());
      return { status: 'duplicate' };
    }
    contentHash = actualHash;
  }

  const suppressed = store.getSuppressions(emailId);
  const corrections: CorrectionExample[] = store.recentCorrections(config.corrections.fewShotLimit);
  const decision = await classifyEmail(email, { config, provider, corrections, suppressedLabels: suppressed });

  if (decision.model.called) {
    store.insertModelOutput({
      emailId,
      contentHash,
      runId,
      provider: decision.model.provider ?? provider.name,
      model: decision.model.model ?? provider.model,
      promptVersion: decision.model.promptVersion,
      rawOutput: decision.model.raw,
      parsedOutput: decision.model.parsed,
      acceptedLabels: decision.accepted.map((a) => a.label),
      rejectedLabels: decision.rejected,
      now: new Date(ctx.now()),
    });
  }

  const payload = decisionPayload(decision);
  if (decision.error) {
    store.saveDecision({ emailId, contentHash, runId, applied: false, payload: { ...payload, apply: null }, now: new Date(ctx.now()) });
    throw new Error(decision.error);
  }

  let result;
  try {
    result = await applyDecision(ctx, { emailId, decision, runId, contentHash, expectedBlobId: email.blobId });
  } catch (err) {
    store.saveDecision({
      emailId,
      contentHash,
      runId,
      applied: false,
      payload: { ...payload, apply: { error: (err as Error).message } },
      now: new Date(ctx.now()),
    });
    throw err;
  }

  const applyPayload = {
    status: result.status,
    changeId: result.changeId,
    addedLabels: result.addedLabels,
    addedKeywords: result.addedKeywords,
    addedMailboxIds: result.addedMailboxIds,
    mailboxPaths: result.mailboxPaths,
    observed: result.observed,
  };

  // Inbox-autopilot steps run after labels are applied and are idempotent, so a retry
  // after a later failure does not duplicate keywords, mailboxes or audit rows.
  let priorityOutcome: PriorityOutcome | null = null;
  let archiveOutcome: ArchiveOutcome | null = null;
  let followUpOutcome: FollowUpEvalOutcome | null = null;
  let filingOutcomes: FilingOutcome[] = [];
  let summaryOutcome: SummaryOutcome | null = null;
  let reminderOutcome: ReminderScheduleOutcome | null = null;
  let draftOutcome: DraftOutcome | null = null;
  let workflowOutcomes: WorkflowOutcome[] = [];
  // Only present when the feature ran, so decisions without these features look as before.
  const autoPayload = (): Record<string, unknown> => ({
    ...(filingOutcomes.length > 0 ? { filing: filingOutcomes } : {}),
    ...(summaryOutcome ? { summary: summaryOutcome } : {}),
    ...(reminderOutcome ? { reminder: reminderOutcome } : {}),
    ...(draftOutcome ? { draft: draftOutcome } : {}),
    ...(workflowOutcomes.length > 0 ? { workflows: workflowOutcomes.map((w) => ({ workflowId: w.workflowId, workflowRunId: w.workflowRunId, mode: w.mode, status: w.status })) } : {}),
  });
  try {
    if (result.status !== 'email-gone') {
      if (config.priority.enabled) {
        priorityOutcome = await applyPriority(ctx, { email, runId, contentHash });
      }
      const acceptedLabels = decision.accepted.map((a) => a.label);
      const matchedRuleIds = decision.ruleMatches.map((m) => m.ruleId);
      // Only new mail: a backfill of old mail never starts workflows.
      const hasWorkflows = store.getRun(runId)?.kind !== 'backfill' && workflowStoreFor(store).hasEnabled();
      const needsSent = config.followUps.enabled || config.reminders.enabled || config.autoDrafts.enabled || config.filing.enabled || config.summaries.enabled || hasWorkflows;
      const sentIds = needsSent ? await sentMailboxIds(ctx) : new Set<string>();
      const existingDrafts = needsSent ? await ctx.mailboxes.findByRole('drafts') : null;
      const outgoing = new Set([...sentIds, ...(existingDrafts ? [existingDrafts.id] : [])]);
      const incoming = needsSent && isIncomingMail(store, email, outgoing);
      // Filing runs before auto-archive: a moved email has left Inbox and is not archived too.
      if (config.filing.enabled && incoming) {
        filingOutcomes = await runFiling(ctx, {
          emailId,
          contentHash,
          acceptedLabels,
          matchedRuleIds,
          priority: priorityOutcome ? priorityOutcome.row : null,
        });
      }
      // Workflows run on new mail after filing, with the labels and rules this email matched.
      if (hasWorkflows && incoming) {
        workflowOutcomes = await runWorkflows(ctx, { email, contentHash, acceptedLabels, matchedRuleIds });
      }
      archiveOutcome = await runAutoArchive(ctx, {
        emailId,
        contentHash,
        acceptedLabels,
        matchedRuleIds,
        priority: priorityOutcome ? priorityOutcome.row : null,
      });
      if (config.webhook.enabled && priorityOutcome && priorityOutcome.row.priority === 'important') {
        await deliverImportantWebhook(ctx, {
          emailId,
          contentHash,
          fromText: email.from.map((a) => formatAddress(a)).filter(Boolean).join(', ') || null,
          subject: email.subject,
          labels: acceptedLabels,
          reason: priorityOutcome.row.reason,
        });
      }
      if (config.followUps.enabled) {
        followUpOutcome = await evaluateFollowUp(ctx, { email, contentHash, sentIds });
      }
      if (incoming && config.summaries.enabled) {
        summaryOutcome = await summarizeEmail(ctx, { email, contentHash });
      }
      if (incoming && config.reminders.enabled) {
        reminderOutcome = scheduleReminder(ctx, { email, acceptedLabels, sentIds });
      }
      if (incoming && config.autoDrafts.enabled) {
        const draftsMailboxId = await ctx.mailboxes.ensureRole('drafts', 'Drafts');
        draftOutcome = await maybeCreateDraft(ctx, { email, acceptedLabels, sentIds, draftsMailboxId });
      }
    }
  } catch (err) {
    store.saveDecision({
      emailId,
      contentHash,
      runId,
      applied: result.changed,
      payload: {
        ...payload,
        apply: applyPayload,
        priority: priorityOutcome ? priorityRecord(priorityOutcome.row) : null,
        archive: archiveOutcome,
        followUp: followUpOutcome,
        ...autoPayload(),
        autopilotError: (err as Error).message,
      },
      now: new Date(ctx.now()),
    });
    throw err;
  }

  store.saveDecision({
    emailId,
    contentHash,
    runId,
    applied: result.changed,
    payload: {
      ...payload,
      apply: applyPayload,
      priority: priorityOutcome
        ? { ...priorityRecord(priorityOutcome.row), keyword: priorityOutcome.keyword, changeId: priorityOutcome.changeId }
        : null,
      archive: archiveOutcome,
      followUp: followUpOutcome,
      ...autoPayload(),
    },
    now: new Date(ctx.now()),
  });
  store.completeJob(job.id, ctx.now());

  if (result.status === 'applied') return { status: 'applied', changeId: result.changeId, addedLabels: result.addedLabels };
  if (result.status === 'email-gone') return { status: 'email-gone' };
  return { status: 'unchanged', reason: result.status };
}

function priorityRecord(row: PriorityRow): Record<string, unknown> {
  return {
    priority: row.priority,
    confidence: row.confidence,
    source: row.source,
    reason: row.reason,
    ruleId: row.ruleId,
    decidedAt: row.decidedAt,
  };
}
