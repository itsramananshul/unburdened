// Processes one classification job: fetch the email, classify it (rules first, then the
// model with recent corrections as few-shot examples and per-email suppressions), store
// the model output and the decision, then apply the accepted labels as keywords and
// mailbox memberships. Failures are thrown so the caller can retry with backoff.

import { classifyEmail, type ClassificationDecision } from '../classify/classifier.ts';
import type { CorrectionExample } from '../classify/prompt.ts';
import { emailContentHash } from '../mail/email.ts';
import type { JobRow } from '../store/store.ts';
import { applyDecision } from './apply.ts';
import { ruleHeaderNames, type WorkerContext } from './context.ts';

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

  store.saveDecision({
    emailId,
    contentHash,
    runId,
    applied: result.changed,
    payload: {
      ...payload,
      apply: {
        status: result.status,
        changeId: result.changeId,
        addedLabels: result.addedLabels,
        addedKeywords: result.addedKeywords,
        addedMailboxIds: result.addedMailboxIds,
        mailboxPaths: result.mailboxPaths,
        observed: result.observed,
      },
    },
    now: new Date(ctx.now()),
  });
  store.completeJob(job.id, ctx.now());

  if (result.status === 'applied') return { status: 'applied', changeId: result.changeId, addedLabels: result.addedLabels };
  if (result.status === 'email-gone') return { status: 'email-gone' };
  return { status: 'unchanged', reason: result.status };
}
