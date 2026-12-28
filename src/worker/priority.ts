// Priority: decide whether an email is "important" or "other".
//
// Deterministic configured rules win; otherwise the model is asked with the same
// fenced, untrusted-data prompt rules as labels. A model answer below the configured
// confidence threshold does not make an email important (it becomes "other"). The
// decision and a short reason are stored locally; the visible result for important mail
// is the keyword "$label:priority/important" (using the configured keyword prefix, and
// optionally membership in the configured AI/Important mailbox). Emails judged "other"
// carry no priority keyword. Every keyword/mailbox change is audited and undoable.

import { buildPriorityMessages } from '../classify/prompt.ts';
import { parsePriorityOutput } from '../classify/parse.ts';
import { matchesRuleMatch } from '../classify/rules.ts';
import type { ClassificationEmail } from '../mail/email.ts';
import type { PriorityRow } from '../store/store.ts';
import { mirrorFromMeta } from './apply.ts';
import type { WorkerContext } from './context.ts';
import { plainLine, priorityKeyword } from './autopilot-util.ts';

export interface PriorityOutcome {
  row: PriorityRow;
  keyword: string | null;
  changed: boolean;
  changeId: number | null;
}

interface PriorityDecision {
  priority: 'important' | 'other';
  confidence: number;
  source: 'rule' | 'model' | 'default';
  reason: string;
  ruleId: string | null;
}

export async function decidePriority(ctx: WorkerContext, email: ClassificationEmail): Promise<PriorityDecision> {
  const cfg = ctx.config.priority;
  for (const rule of cfg.rules) {
    if (!matchesRuleMatch(rule.match, email)) continue;
    return {
      priority: rule.priority,
      confidence: 1,
      source: 'rule',
      reason: plainLine(rule.reason ?? `matched priority rule ${rule.id}`, 300),
      ruleId: rule.id,
    };
  }
  const messages = buildPriorityMessages(email, ctx.config.ai.maxBodyChars);
  const res = await ctx.provider.classify({ task: 'priority', email, messages, allowedLabelIds: [] });
  const parsed = parsePriorityOutput(res.raw);
  if (!parsed.ok) throw new Error(`priority model output was invalid: ${parsed.error}`);
  const why = plainLine(parsed.reason, 300);
  if (parsed.confidence < cfg.minConfidence) {
    return {
      priority: 'other',
      confidence: parsed.confidence,
      source: 'default',
      reason: plainLine(`below confidence threshold (${parsed.confidence} < ${cfg.minConfidence})`, 300),
      ruleId: null,
    };
  }
  return {
    priority: parsed.priority,
    confidence: parsed.confidence,
    source: 'model',
    reason: why || `model judged the email ${parsed.priority}`,
    ruleId: null,
  };
}

export async function applyPriority(
  ctx: WorkerContext,
  input: { email: ClassificationEmail; runId: number; contentHash: string },
): Promise<PriorityOutcome> {
  const { mail, store, config } = ctx;
  const email = input.email;
  const now = ctx.now();
  const decision = await decidePriority(ctx, email);

  store.savePriority({
    emailId: email.id,
    contentHash: input.contentHash,
    priority: decision.priority,
    confidence: decision.confidence,
    source: decision.source,
    reason: decision.reason,
    ruleId: decision.ruleId,
    now: new Date(now),
  });
  const row = store.getPriority(email.id)!;

  const important = decision.priority === 'important';
  const targetKw = important ? priorityKeyword(config, 'important') : null;
  const otherKw = priorityKeyword(config, 'other');
  const importantKw = priorityKeyword(config, 'important');

  const meta = (await mail.getEmailMeta([email.id])).get(email.id);
  if (!meta) {
    const outcome: PriorityOutcome = { row, keyword: targetKw, changed: false, changeId: null };
    return outcome;
  }
  const curKw = new Set(meta.keywords);
  const curMb = new Set(meta.mailboxIds);
  const addKeyword = targetKw !== null && !curKw.has(targetKw);
  const removeKeywords = [importantKw, otherKw].filter((k) => k !== targetKw && curKw.has(k));
  let importantMailboxId: string | null = null;
  let mailboxPath: string | null = null;
  if (important && config.priority.mailbox) {
    mailboxPath = `${config.apply.mailboxRoot}/Important`;
    importantMailboxId = await ctx.mailboxes.ensurePath([config.apply.mailboxRoot, 'Important']);
  }
  const addMailbox = importantMailboxId !== null && !curMb.has(importantMailboxId);

  if (!addKeyword && removeKeywords.length === 0 && !addMailbox) {
    store.addAuditEvent({
      kind: 'priority',
      emailId: email.id,
      subject: meta.subject,
      detail: {
        priority: decision.priority,
        confidence: decision.confidence,
        source: decision.source,
        reason: decision.reason,
        ruleId: decision.ruleId,
        keyword: targetKw,
        changed: false,
      },
      now,
    });
    return { row, keyword: targetKw, changed: false, changeId: null };
  }

  const afterKeywords = [...new Set([...meta.keywords.filter((k) => !removeKeywords.includes(k)), ...(addKeyword && targetKw ? [targetKw] : [])])];
  const afterMailboxIds = [...new Set([...meta.mailboxIds, ...(addMailbox && importantMailboxId ? [importantMailboxId] : [])])];
  const changeId = store.insertPendingChange({
    runId: input.runId,
    emailId: email.id,
    op: 'label',
    beforeKeywords: meta.keywords,
    beforeMailboxIds: meta.mailboxIds,
    afterKeywords,
    afterMailboxIds,
    addedLabels: [],
    addedKeywords: addKeyword && targetKw ? [targetKw] : [],
    removedKeywords: removeKeywords,
    addedMailboxIds: addMailbox && importantMailboxId ? [importantMailboxId] : [],
    reason: {
      source: 'priority',
      priority: decision.priority,
      confidence: decision.confidence,
      reason: decision.reason,
      ruleId: decision.ruleId,
      keyword: targetKw,
      ...(mailboxPath ? { mailboxPaths: [mailboxPath] } : {}),
    },
    now,
  });

  try {
    if (addKeyword || removeKeywords.length > 0) {
      const patch: { add?: string[]; remove?: string[] } = {};
      if (addKeyword && targetKw) patch.add = [targetKw];
      if (removeKeywords.length > 0) patch.remove = removeKeywords;
      await mail.setKeywords(email.id, patch);
    }
    if (addMailbox && importantMailboxId) await mail.addToMailboxes(email.id, [importantMailboxId]);
  } catch (err) {
    store.markChangeStatus(changeId, 'failed', (err as Error).message);
    throw err;
  }

  let fresh;
  try {
    fresh = (await mail.getEmailMeta([email.id])).get(email.id);
  } catch (err) {
    throw new Error(`priority was sent but could not be verified: ${(err as Error).message}`);
  }
  if (!fresh) {
    store.markChangeStatus(changeId, 'conflict', 'email disappeared after the priority patch');
    return { row, keyword: targetKw, changed: false, changeId };
  }
  const missing: string[] = [];
  if (addKeyword && targetKw && !fresh.keywords.includes(targetKw)) missing.push(targetKw);
  for (const k of removeKeywords) if (fresh.keywords.includes(k)) missing.push(`still has ${k}`);
  if (addMailbox && importantMailboxId && !fresh.mailboxIds.includes(importantMailboxId)) missing.push(importantMailboxId);
  store.markChangeApplied(changeId, { keywords: fresh.keywords, mailboxIds: fresh.mailboxIds }, missing.length > 0 ? `not observed after set: ${missing.join(', ')}` : null, ctx.now());
  mirrorFromMeta(store, fresh, input.contentHash, ctx.now());
  store.addAuditEvent({
    kind: 'priority',
    emailId: email.id,
    subject: fresh.subject,
    detail: {
      priority: decision.priority,
      confidence: decision.confidence,
      source: decision.source,
      reason: decision.reason,
      ruleId: decision.ruleId,
      keyword: targetKw,
      changeId,
      changed: true,
    },
    now: ctx.now(),
  });
  return { row, keyword: targetKw, changed: true, changeId };
}
