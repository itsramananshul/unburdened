// Reactions to email states observed during sync: snooze folder moves, replies and
// opt-outs for follow-ups, and the auto-archive correction (user moved back to Inbox).

import type { EmailMirrorRow } from '../store/store.ts';
import { sameStringSet } from './apply.ts';
import type { WorkerContext } from './context.ts';
import { appliedArchiveChanges, hasArchiveCorrection } from './autopilot-util.ts';
import { observeFollowUpState } from './followup.ts';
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
}

export function observeAutopilot(ctx: WorkerContext, meta: ObservedState, prev: EmailMirrorRow | null, obs: AutopilotObs): { archiveCorrections: number } {
  const out = { archiveCorrections: 0 };
  if (obs.folders) observeSnoozeState(ctx, meta, obs.folders);
  if (ctx.config.followUps.enabled) observeFollowUpState(ctx, meta, prev ? prev.keywords : null, obs.sentIds);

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
