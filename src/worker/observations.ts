// Reactions to email states observed during sync: snooze folder moves, replies and
// opt-outs for follow-ups, and the auto-archive correction (user moved back to Inbox).
// Also: filing corrections (owner took a filed email back out) and reminder cancellations
// (owner replied) and opt-outs (owner removed the reminder keyword).

import type { EmailMirrorRow } from '../store/store.ts';
import { sameStringSet } from './apply.ts';
import type { WorkerContext } from './context.ts';
import { appliedArchiveChanges, hasArchiveCorrection } from './autopilot-util.ts';
import { observeFilingState } from './filing.ts';
import { observeFollowUpState } from './followup.ts';
import { observeReminderState } from './reminders.ts';
import { observeSnoozeState, type SnoozeFolders } from './snooze.ts';

export interface AutopilotObs {
  folders: SnoozeFolders | null;
  sentIds: Set<string>;
}

export interface ObservedState {
  emailId: string;
  threadId: string | null;
  subject: string | null;
  keywords: string[];
  mailboxIds: string[];
  receivedAt?: string | null;
}

export function observeAutopilot(ctx: WorkerContext, meta: ObservedState, prev: EmailMirrorRow | null, obs: AutopilotObs): { archiveCorrections: number } {
  const out = { archiveCorrections: 0 };
  if (obs.folders) observeSnoozeState(ctx, meta, obs.folders);
  if (ctx.config.followUps.enabled) observeFollowUpState(ctx, meta, prev ? prev.keywords : null, obs.sentIds);
  if (ctx.config.reminders.enabled) observeReminderState(ctx, meta, prev ? prev.keywords : null, obs.sentIds);
  if (ctx.config.filing.enabled && prev && !sameStringSet(prev.mailboxIds, meta.mailboxIds)) observeFilingState(ctx, meta);

  if (prev && !sameStringSet(prev.mailboxIds, meta.mailboxIds)) {
    const changes = appliedArchiveChanges(ctx.store, meta.emailId);
    const latest = changes[0];
    if (latest) {
      const inboxId = latest.removedMailboxIds[0] ?? null;
      const wasOutOfInboxAfterApply = inboxId !== null && !latest.afterMailboxIds.includes(inboxId);
      if (inboxId !== null && wasOutOfInboxAfterApply && meta.mailboxIds.includes(inboxId)) {
        if (!hasArchiveCorrection(ctx.store, meta.emailId)) {
          ctx.store.addAuditEvent({
            kind: 'archive-correction',
            emailId: meta.emailId,
            subject: meta.subject,
            detail: {
              archiveChangeId: latest.id,
              archiveRunId: latest.runId,
              archiveMailboxId: latest.addedMailboxIds[0] ?? null,
              inboxMailboxId: inboxId,
              note: 'user moved the email back to Inbox after auto-archive; it will not be auto-archived again',
            },
            now: ctx.now(),
          });
          ctx.log(`auto-archive: user moved ${meta.emailId} back to Inbox; it will not be auto-archived again`);
        }
        out.archiveCorrections = 1;
      }
    }
  }
  return out;
}
