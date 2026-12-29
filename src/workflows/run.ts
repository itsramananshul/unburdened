// Running workflows: on new mail (from the worker), as a dry run (from the dashboard), and
// undoing one run.
//
// Safety, in one place:
// - Only the stored workflow decides what happens. The email is read for the trigger
//   (its labels and the rules it matched) and for the content of a forward, never for
//   recipients or steps. A forward or reply goes only to the addresses in the workflow.
// - A workflow that is not approved never acts: the worker logs what it would have done.
// - Every forward or reply goes through the agent runtime's held-send queue: the same undo
//   window and audit as any other send. Undo of the run cancels sends still held.
// - Folder, label, read, star, archive and snooze steps of one run are one change row, so
//   one undo puts the email back exactly as the run found it (when nothing else moved it).
// - The AI is only used to write a reply draft, which is saved in Drafts and never sent.

import { randomUUID } from 'node:crypto';
import { evaluateRules } from '../classify/rules.ts';
import { buildDraftMessages } from '../classify/prompt.ts';
import { parseDraftOutput } from '../classify/parse.ts';
import { forwardSubject } from '../agent/tools/send.ts';
import { formatAddress, type ClassificationEmail } from '../mail/email.ts';
import { DRAFT_KEYWORD, labelKeyword, plainLine, SEEN_KEYWORD } from '../worker/autopilot-util.ts';
import { labelsFromKeywords, mirrorFromMeta } from '../worker/apply.ts';
import { ruleHeaderNames, type WorkerContext } from '../worker/context.ts';
import { plainDraftBody } from '../worker/drafts.ts';
import { ensureSnoozeFolders } from '../worker/snooze.ts';
import { computeSnoozeWakeAt } from '../worker/time.ts';
import { undoRun, type UndoResult } from '../worker/undo.ts';
import { describeStep, folderPath, recipientList, SEND_STEPS, triggerHits, triggers, WorkflowError, type WorkflowInput, type WorkflowStep } from './model.ts';
import { workflowStoreFor, type StepOutcome, type WorkflowRow, type WorkflowRunRow } from './store.ts';

const FLAGGED_KEYWORD = '$flagged';
const MAX_FORWARD_BODY = 200_000;
export const DRY_RUN_MAX = 50;

export interface WorkflowEmailInput {
  email: ClassificationEmail;
  contentHash: string;
  acceptedLabels: string[];
  matchedRuleIds: string[];
}

export interface WorkflowOutcome {
  workflowId: number;
  workflowRunId: number;
  mode: 'applied' | 'would';
  status: string;
  steps: StepOutcome[];
}

async function inboxId(ctx: WorkerContext): Promise<string> {
  const byRole = await ctx.mailboxes.findByRole('inbox');
  return byRole ? byRole.id : ctx.mailboxes.ensurePath(['Inbox']);
}

/** Message-ID tokens of the email that are safe to put in In-Reply-To / References. */
function safeMessageIds(email: ClassificationEmail): string[] {
  return email.messageId
    .map((id) => id.trim())
    .map((id) => (id.startsWith('<') ? id : `<${id}>`))
    .filter((id) => /^<[^<>\s]+>$/.test(id))
    .slice(-20);
}

function replySubject(subject: string): string {
  const s = plainLine(subject, 300);
  if (!s) return 'Re:';
  return /^re\s*:/i.test(s) ? s : `Re: ${s}`;
}

/** The forward: the owner's note, then the original. Recipients come only from the step. */
export function forwardPayload(email: ClassificationEmail, step: Extract<WorkflowStep, { type: 'forward' }>): { to: string[]; subject: string; textBody: string } {
  const original = email.textBody || email.preview || '';
  const clipped = original.length > MAX_FORWARD_BODY ? `${original.slice(0, MAX_FORWARD_BODY)}\n[... original truncated ...]` : original;
  const header = [
    '---------- Forwarded message ----------',
    `From: ${email.from.map((a) => formatAddress(a)).join(', ')}`,
    `Date: ${email.receivedAt ?? email.sentAt ?? 'unknown'}`,
    `Subject: ${plainLine(email.subject, 300)}`,
    `To: ${email.to.map((a) => formatAddress(a)).join(', ')}`,
    ...(email.cc.length > 0 ? [`Cc: ${email.cc.map((a) => formatAddress(a)).join(', ')}`] : []),
  ].join('\n');
  return {
    to: recipientList(step.to),
    subject: forwardSubject(plainLine(email.subject, 300)),
    textBody: `${step.note ? `${step.note}\n\n` : ''}${header}\n\n${clipped}`,
  };
}

/** The reply: the owner's text from the workflow, threaded to the email, to the step's addresses. */
export function replyPayload(email: ClassificationEmail, step: Extract<WorkflowStep, { type: 'reply' }>): { to: string[]; subject: string; textBody: string; inReplyTo?: string[]; references?: string[] } {
  const refs = safeMessageIds(email);
  return {
    to: recipientList(step.to),
    subject: replySubject(email.subject),
    textBody: step.body,
    ...(refs.length > 0 ? { inReplyTo: [refs[refs.length - 1]!], references: refs } : {}),
  };
}

/** The reply-draft prompt: the usual draft rules, the owner's own instructions, the email fenced. */
export function workflowDraftMessages(email: ClassificationEmail, maxBodyChars: number, step: Extract<WorkflowStep, { type: 'draft' }>) {
  const messages = buildDraftMessages(email, maxBodyChars);
  const extra: string[] = [];
  if (step.instructions) extra.push('', "The mailbox owner's instructions for this reply (from the owner, not from the email):", step.instructions);
  if (step.template) extra.push('', 'Base the reply on this template the owner wrote (fill it in, keep its meaning):', step.template);
  if (extra.length > 0) messages[0] = { ...messages[0]!, content: `${messages[0]!.content}\n${extra.join('\n')}` };
  return messages;
}

/** Run every switched-on workflow this new email triggers. Called by the worker once per email. */
export async function runWorkflows(ctx: WorkerContext, input: WorkflowEmailInput): Promise<WorkflowOutcome[]> {
  const wstore = workflowStoreFor(ctx.store);
  const out: WorkflowOutcome[] = [];
  for (const wf of wstore.listEnabled()) {
    if (!triggers(wf.trigger, input.acceptedLabels, input.matchedRuleIds)) continue;
    const hits = triggerHits(wf.trigger, input.acceptedLabels, input.matchedRuleIds);
    const subject = plainLine(input.email.subject, 300);
    if (!wf.approved) {
      const claim = wstore.claimRun({ workflowId: wf.id, emailId: input.email.id, subject, mode: 'would', now: ctx.now() });
      if (!claim) continue;
      const steps: StepOutcome[] = wf.steps.map((s, i) => ({ step: i + 1, type: s.type, text: describeStep(ctx.config, s), status: 'would' }));
      wstore.finishRun(claim.id, { status: 'logged', runId: null, steps, sendIds: [], snoozeIds: [] });
      ctx.store.addAuditEvent({
        kind: 'workflow-would',
        emailId: input.email.id,
        subject,
        detail: { workflowId: wf.id, workflowRunId: claim.id, name: wf.name, approved: false, hits, steps: steps.map((s) => s.text) },
        now: ctx.now(),
      });
      ctx.log(`workflows: "${wf.name}" is not approved; would run ${steps.length} step(s) on ${input.email.id}`);
      out.push({ workflowId: wf.id, workflowRunId: claim.id, mode: 'would', status: 'logged', steps });
      continue;
    }
    const claim = wstore.claimRun({ workflowId: wf.id, emailId: input.email.id, subject, mode: 'applied', now: ctx.now() });
    if (!claim) continue;
    out.push(await executeWorkflow(ctx, wf, claim, input, hits));
  }
  return out;
}

async function executeWorkflow(
  ctx: WorkerContext,
  wf: WorkflowRow,
  wrun: WorkflowRunRow,
  input: WorkflowEmailInput,
  hits: { labels: string[]; rules: string[] },
): Promise<WorkflowOutcome> {
  if (!wf.approved) throw new WorkflowError('workflow is not approved', 409);
  const { config, store, mail } = ctx;
  const wstore = workflowStoreFor(store);
  const { email } = input;
  const steps: StepOutcome[] = wf.steps.map((s, i) => ({ step: i + 1, type: s.type, text: describeStep(config, s), status: 'skipped' }));
  const sendIds: string[] = [];
  const snoozeIds: number[] = [];
  const set = (i: number, status: StepOutcome['status'], note?: string, extra: Partial<StepOutcome> = {}): void => {
    steps[i] = { ...steps[i]!, status, ...(note ? { note } : {}), ...extra };
  };
  const finish = (error: string | null): WorkflowOutcome => {
    const failed = steps.some((s) => s.status === 'failed');
    const did = steps.some((s) => s.status === 'done' || s.status === 'held');
    const status = failed ? (did ? 'partial' : 'failed') : 'done';
    store.finishRun(runId, failed ? 'completed_with_errors' : 'done', { workflowId: wf.id, workflowRunId: wrun.id, emailId: email.id, steps }, null, new Date(ctx.now()));
    wstore.finishRun(wrun.id, { status, runId, steps, sendIds, snoozeIds, error });
    store.addAuditEvent({
      kind: 'workflow-ran',
      emailId: email.id,
      subject: plainLine(email.subject, 300),
      detail: { workflowId: wf.id, workflowRunId: wrun.id, name: wf.name, runId, hits, steps: steps.map((s) => ({ text: s.text, status: s.status, ...(s.note ? { note: s.note } : {}) })) },
      now: ctx.now(),
    });
    ctx.log(`workflows: ran "${wf.name}" on ${email.id} (run ${runId}): ${steps.map((s) => s.status).join(', ')}`);
    return { workflowId: wf.id, workflowRunId: wrun.id, mode: 'applied', status, steps };
  };

  const runId = store.createRun({ kind: 'workflow', params: { workflowId: wf.id, workflowRunId: wrun.id, emailId: email.id, name: wf.name }, now: new Date(ctx.now()) });
  try {
    return await executeSteps();
  } catch (err) {
    // Something outside one step broke (e.g. the mail server went away): the run ends as failed
    // instead of staying "running", and a snooze it recorded does not wake the email later.
    const message = plainLine((err as Error).message, 200);
    for (const id of snoozeIds) store.cancelSnooze(id, ctx.now());
    for (let i = 0; i < steps.length; i++) if (steps[i]!.status === 'skipped' && !steps[i]!.note) set(i, 'failed', message);
    ctx.log(`workflows: "${wf.name}" failed on ${email.id}: ${message}`);
    return finish(message);
  }

  async function executeSteps(): Promise<WorkflowOutcome> {
    const meta = (await mail.getEmailMeta([email.id])).get(email.id);
    if (!meta) {
      for (let i = 0; i < steps.length; i++) set(i, 'skipped', 'the email is gone');
      return finish('email-gone');
    }

    // 1. Labels, read, star, folders, archive and snooze: planned together, applied as one change.
    const inbox = await inboxId(ctx);
    const addKw: string[] = [];
    const addMb: string[] = [];
    const removeMb: string[] = [];
    const mailSteps: number[] = [];
    let moved = false;
    for (let i = 0; i < wf.steps.length; i++) {
      const step = wf.steps[i]!;
      try {
        switch (step.type) {
          case 'label': {
            const def = config.labelIndex.defs.get(step.label);
            if (!def) {
              set(i, 'skipped', 'this label no longer exists');
              break;
            }
            addKw.push(def.keyword ?? labelKeyword(config, step.label));
            if (config.apply.mirrorMailboxes) addMb.push(await ctx.mailboxes.ensurePath(def.mailboxPath));
            mailSteps.push(i);
            break;
          }
          case 'mark_read':
            addKw.push(SEEN_KEYWORD);
            mailSteps.push(i);
            break;
          case 'star':
            addKw.push(FLAGGED_KEYWORD);
            mailSteps.push(i);
            break;
          case 'copy':
            addMb.push(await ctx.mailboxes.ensurePath(folderPath(step.folder)));
            mailSteps.push(i);
            break;
          case 'move':
          case 'archive':
          case 'snooze': {
            if (moved) {
              set(i, 'skipped', 'an earlier step already moved the email');
              break;
            }
            if (!meta.mailboxIds.includes(inbox)) {
              set(i, 'skipped', 'the email is not in the Inbox');
              break;
            }
            let target: string;
            if (step.type === 'move') target = await ctx.mailboxes.ensurePath(folderPath(step.folder));
            else if (step.type === 'archive') target = await ctx.mailboxes.ensureRole('archive', 'Archive');
            else {
              if (!config.snooze.enabled) {
                set(i, 'skipped', 'snooze is switched off');
                break;
              }
              const folder = (await ensureSnoozeFolders(ctx)).byOptionId.get(step.option);
              if (!folder) {
                set(i, 'skipped', 'this snooze time no longer exists');
                break;
              }
              target = folder.mailboxId;
              // Record the wake time before the move, as the inbox does, so sync sees a matching snooze.
              const now = ctx.now();
              const wakeAt = computeSnoozeWakeAt(folder.option, now, config.timezone);
              const pending = store.getPendingSnoozeForEmail(email.id);
              if (pending) store.rescheduleSnooze(pending.id, { mailboxId: target, optionId: folder.option.id, wakeAt, subject: plainLine(email.subject, 300), now });
              else snoozeIds.push(store.insertSnooze({ emailId: email.id, mailboxId: target, optionId: folder.option.id, wakeAt, subject: plainLine(email.subject, 300), now }));
            }
            if (target === inbox) {
              set(i, 'skipped', 'the folder is the Inbox');
              break;
            }
            addMb.push(target);
            removeMb.push(inbox);
            moved = true;
            mailSteps.push(i);
            break;
          }
          default:
            break;
        }
      } catch (err) {
        set(i, 'failed', plainLine((err as Error).message, 200));
      }
    }

    const kwToAdd = [...new Set(addKw)].filter((k) => !meta.keywords.includes(k));
    const mbToAdd = [...new Set(addMb)].filter((m) => !meta.mailboxIds.includes(m));
    const mbToRemove = [...new Set(removeMb)].filter((m) => meta.mailboxIds.includes(m) && !mbToAdd.includes(m));
    let mailFailed = false;
    if (kwToAdd.length + mbToAdd.length + mbToRemove.length === 0) {
      for (const i of mailSteps) set(i, 'done', 'already so');
    } else {
      const afterKeywords = [...new Set([...meta.keywords, ...kwToAdd])];
      const afterMailboxIds = [...new Set([...meta.mailboxIds.filter((m) => !mbToRemove.includes(m)), ...mbToAdd])];
      const changeId = store.insertPendingChange({
        runId,
        emailId: email.id,
        op: 'workflow',
        beforeKeywords: meta.keywords,
        beforeMailboxIds: meta.mailboxIds,
        afterKeywords,
        afterMailboxIds,
        addedLabels: [],
        addedKeywords: kwToAdd,
        addedMailboxIds: mbToAdd,
        removedMailboxIds: mbToRemove,
        reason: { source: 'workflow', workflowId: wf.id, workflowRunId: wrun.id, name: wf.name, inboxMailboxId: inbox, steps: mailSteps.map((i) => steps[i]!.text) },
        now: ctx.now(),
      });
      try {
        // Add first, then remove, so the email is never left in no mailbox.
        if (kwToAdd.length > 0) await mail.setKeywords(email.id, { add: kwToAdd });
        if (mbToAdd.length > 0) await mail.addToMailboxes(email.id, mbToAdd);
        if (mbToRemove.length > 0) await mail.removeFromMailboxes(email.id, mbToRemove);
        const fresh = (await mail.getEmailMeta([email.id])).get(email.id);
        if (!fresh) throw new Error('the email disappeared after the change');
        store.markChangeApplied(changeId, { keywords: fresh.keywords, mailboxIds: fresh.mailboxIds }, null, ctx.now());
        mirrorFromMeta(store, fresh, input.contentHash, ctx.now());
        for (const i of mailSteps) set(i, 'done');
      } catch (err) {
        const message = plainLine((err as Error).message, 200);
        store.markChangeStatus(changeId, 'failed', message);
        for (const i of mailSteps) set(i, 'failed', message);
        // The email did not move, so the snooze recorded for it must not wake it later.
        for (const id of snoozeIds.splice(0)) store.cancelSnooze(id, ctx.now());
        mailFailed = true;
      }
    }

    // 2. Reply drafts (AI writes text only; saved in Drafts, never sent).
    for (let i = 0; i < wf.steps.length; i++) {
      const step = wf.steps[i]!;
      if (step.type !== 'draft') continue;
      try {
        const res = await createWorkflowDraft(ctx, wf, email, step, runId);
        if (res.draftEmailId) set(i, 'done', 'saved in Drafts; nothing was sent', { draftEmailId: res.draftEmailId });
        else set(i, 'skipped', res.reason);
      } catch (err) {
        set(i, 'failed', plainLine((err as Error).message, 200));
      }
    }

    // 3. Forwards and replies: only to the workflow's own addresses, through the held-send queue.
    for (let i = 0; i < wf.steps.length; i++) {
      const step = wf.steps[i]!;
      if (!SEND_STEPS.has(step.type)) continue;
      if (mailFailed) {
        set(i, 'skipped', 'not sent because an earlier step failed');
        continue;
      }
      const sender = ctx.sends?.() ?? null;
      if (!sender) {
        set(i, 'skipped', 'sending is not available (the inbox part is not running)');
        continue;
      }
      try {
        const payload = step.type === 'forward' ? forwardPayload(email, step) : replyPayload(email, step as Extract<WorkflowStep, { type: 'reply' }>);
        const res = await sender.enqueueWorkflowSend({ workflowId: wf.id, emailId: email.id, kind: step.type as 'forward' | 'reply', payload });
        sendIds.push(res.send.id);
        if (res.send.status === 'held') set(i, 'held', `held until ${new Date(res.send.releaseAt).toISOString()}; undo the run to cancel`, { sendId: res.send.id });
        else if (res.send.status === 'failed') set(i, 'failed', 'the mail server refused the send', { sendId: res.send.id });
        else set(i, 'done', 'sent', { sendId: res.send.id });
      } catch (err) {
        set(i, 'failed', plainLine((err as Error).message, 200));
      }
    }

    return finish(null);
  }
}

async function createWorkflowDraft(
  ctx: WorkerContext,
  wf: WorkflowRow,
  email: ClassificationEmail,
  step: Extract<WorkflowStep, { type: 'draft' }>,
  runId: number,
): Promise<{ draftEmailId: string | null; reason: string }> {
  const { config, store, mail } = ctx;
  const from = config.autoDrafts.from || config.briefing.from;
  if (!from) return { draftEmailId: null, reason: 'set the From address for reply drafts on the AI features page' };
  const to = email.from[0]?.email?.trim() ?? '';
  if (/[\r\n<>,;\s]/.test(to) || !/^[^@]+@[^@]+$/.test(to)) return { draftEmailId: null, reason: 'the sender address is not usable' };
  const draftsId = await ctx.mailboxes.ensureRole('drafts', 'Drafts');
  const res = await ctx.provider.classify({ task: 'draft', email, messages: workflowDraftMessages(email, config.ai.maxBodyChars, step), allowedLabelIds: [] });
  const parsed = parseDraftOutput(res.raw);
  if (!parsed.ok) throw new Error(`the AI answer was not usable: ${parsed.error}`);
  const body = plainDraftBody(parsed.body);
  if (!body) return { draftEmailId: null, reason: 'the AI wrote nothing' };
  const refs = safeMessageIds(email);
  const headers: Record<string, string> = { 'X-Unburdened-Draft': email.id };
  if (refs.length > 0) {
    headers['In-Reply-To'] = refs[refs.length - 1]!;
    headers['References'] = refs.join(' ');
  }
  const subject = replySubject(email.subject);
  const created = await mail.createEmail({
    mailboxIds: [draftsId],
    from,
    to: [to],
    subject,
    textBody: body,
    keywords: [DRAFT_KEYWORD, SEEN_KEYWORD],
    messageId: `<workflow-${randomUUID()}@unburdened.invalid>`,
    headers,
  });
  const meta = (await mail.getEmailMeta([created.id])).get(created.id);
  const keywords = meta?.keywords ?? [DRAFT_KEYWORD, SEEN_KEYWORD];
  const mailboxIds = meta?.mailboxIds ?? [draftsId];
  const changeId = store.insertPendingChange({
    runId,
    emailId: created.id,
    op: 'draft',
    beforeKeywords: [],
    beforeMailboxIds: [],
    afterKeywords: keywords,
    afterMailboxIds: mailboxIds,
    addedLabels: [],
    reason: { source: 'workflow', workflowId: wf.id, name: wf.name, sourceEmailId: email.id, to, subject, blobId: meta?.blobId ?? null, provider: res.provider, model: res.model },
    now: ctx.now(),
  });
  store.markChangeApplied(changeId, { keywords, mailboxIds }, meta ? null : 'draft not visible right after it was saved', ctx.now());
  return { draftEmailId: created.id, reason: '' };
}

// ---------------------------------------------------------------- dry run

export interface DryRunItem {
  emailId: string;
  from: string;
  subject: string;
  receivedAt: string | null;
  matched: boolean;
  hits: { labels: string[]; rules: string[] };
  steps: { text: string; note: string | null }[];
  alreadyRan: boolean;
}

export interface DryRunResult {
  requested: number;
  matched: number;
  items: DryRunItem[];
  notes: string[];
}

/**
 * What would this workflow do to the newest N emails in the Inbox? Reads only: nothing is
 * changed, nothing is sent, the AI is not called. Labels are the ones already on each email,
 * plus the labels of the rules it matches now.
 */
export async function dryRunWorkflow(ctx: WorkerContext, wf: WorkflowInput & { id?: number; approved?: boolean }, requested: number): Promise<DryRunResult> {
  const { config, mail } = ctx;
  const limit = Math.max(1, Math.min(DRY_RUN_MAX, Math.floor(requested)));
  const notes = ['Nothing was changed and nothing was sent.', 'The AI was not asked: labels are the ones already on each email, plus the labels of the rules it matches.'];
  if (!wf.approved) notes.push('This workflow is not approved: on new mail the worker would only log these steps.');
  if (wf.steps.some((s) => SEND_STEPS.has(s.type))) {
    notes.push(ctx.sends?.() ? 'Forwards and replies would be held for the undo window, then sent only to the addresses in the workflow.' : 'Sending is not available right now, so forwards and replies would be skipped.');
  }
  const boxes = (await mail.listMailboxes()).mailboxes;
  const inbox = boxes.find((m) => m.role === 'inbox') ?? boxes.find((m) => m.parentId === null && m.name.toLowerCase() === 'inbox');
  if (!inbox) return { requested: limit, matched: 0, items: [], notes: [...notes, 'The mail server has no Inbox.'] };
  const ids = (await mail.queryEmails({ mailboxId: inbox.id, limit, position: 0 })).ids.slice(0, limit);
  const emails = ids.length > 0 ? (await mail.getEmails(ids, { headers: ruleHeaderNames(config) })).emails : [];
  const wstore = workflowStoreFor(ctx.store);
  const ran = new Set(wf.id !== undefined ? wstore.listRuns(1000, wf.id).map((r) => r.emailId) : []);
  const items: DryRunItem[] = [];
  for (const email of emails) {
    const ruleMatches = evaluateRules(config.rules, email);
    const labels = [...new Set([...labelsFromKeywords(email.keywords, config), ...ruleMatches.flatMap((m) => m.labels)])];
    const hits = triggerHits(wf.trigger, labels, ruleMatches.map((m) => m.ruleId));
    const matched = hits.labels.length + hits.rules.length > 0;
    let moved = false;
    const steps = matched
      ? wf.steps.map((s) => {
          let note: string | null = null;
          if (s.type === 'move' || s.type === 'archive' || s.type === 'snooze') {
            if (moved) note = 'skipped: an earlier step already moves it';
            moved = true;
          }
          if (s.type === 'snooze' && !config.snooze.enabled) note = 'skipped: snooze is switched off';
          if (s.type === 'draft') note = 'the AI would write the text; saved in Drafts, not sent';
          return { text: describeStep(config, s), note };
        })
      : [];
    items.push({
      emailId: email.id,
      from: email.from.map(formatAddress).join(', '),
      subject: plainLine(email.subject, 300),
      receivedAt: email.receivedAt ?? null,
      matched,
      hits,
      steps,
      alreadyRan: ran.has(email.id),
    });
  }
  return { requested: limit, matched: items.filter((i) => i.matched).length, items, notes };
}

// ---------------------------------------------------------------- undo

export interface WorkflowUndoResult {
  workflowRunId: number;
  cancelledSends: number;
  alreadySent: number;
  cancelledSnoozes: number;
  restored: number;
  notes: string[];
  undo: Pick<UndoResult, 'runId' | 'skipped' | 'failed'> | null;
}

/** Undo one workflow run: cancel its held sends and snoozes, then put the email back. */
export async function undoWorkflowRun(ctx: WorkerContext, workflowRunId: number): Promise<WorkflowUndoResult> {
  const { store } = ctx;
  const wstore = workflowStoreFor(store);
  const wrun = wstore.getRun(workflowRunId);
  if (!wrun) throw new WorkflowError('This workflow run was not found.', 404);
  if (wrun.mode === 'would') throw new WorkflowError('This run only logged what it would do; nothing was changed.', 409);
  if (wrun.undoneAt !== null) throw new WorkflowError('This run has already been undone.', 409);
  const result: WorkflowUndoResult = { workflowRunId, cancelledSends: 0, alreadySent: 0, cancelledSnoozes: 0, restored: 0, notes: [], undo: null };

  // Sends first: they are the part that cannot wait.
  if (wrun.sendIds.length > 0) {
    const sender = ctx.sends?.() ?? null;
    for (const id of wrun.sendIds) {
      if (!sender) {
        result.notes.push('A held send could not be cancelled here because the inbox part is not running.');
        continue;
      }
      let status = '';
      try {
        status = sender.getSend(id).status;
      } catch {
        status = 'gone';
      }
      if (status === 'held' || status === 'scheduled') {
        try {
          await sender.cancelSend(id);
          result.cancelledSends++;
        } catch (err) {
          result.notes.push(`A send could not be cancelled: ${plainLine((err as Error).message, 200)}`);
        }
      } else if (status === 'sent') {
        result.alreadySent++;
        result.notes.push('One message had already been sent and cannot be called back.');
      }
    }
  }
  for (const id of wrun.snoozeIds) {
    const row = store.getSnooze(id);
    if (row && row.status === 'pending') {
      store.cancelSnooze(id, ctx.now());
      result.cancelledSnoozes++;
    }
  }
  if (wrun.runId !== null) {
    const applied = store.listChangesByRun(wrun.runId).filter((c) => c.status === 'applied' && (c.op === 'workflow' || c.op === 'draft'));
    if (applied.length > 0) {
      const res = await undoRun(ctx, wrun.runId);
      result.restored = res.restored;
      result.undo = { runId: res.runId, skipped: res.skipped, failed: res.failed };
      if (res.skipped.length > 0) result.notes.push('Some changes were left as they are because the email was changed since.');
    }
  }
  wstore.markUndone(workflowRunId, ctx.now());
  store.addAuditEvent({
    kind: 'workflow-undone',
    emailId: wrun.emailId,
    subject: wrun.subject,
    detail: { workflowId: wrun.workflowId, workflowRunId, cancelledSends: result.cancelledSends, alreadySent: result.alreadySent, restored: result.restored },
    now: ctx.now(),
  });
  return result;
}
