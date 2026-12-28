import { labelIdFromKeyword } from '../config.ts';
import type { EmailMeta } from '../mail/email.ts';
import type { EmailMirrorRow } from '../store/store.ts';
import type { WorkerContext } from './context.ts';

function edits(prefix: string, before: string[], after: string[]) {
  const labels = (keywords: string[]) => new Set(keywords.map(k => labelIdFromKeyword(k, prefix)).filter(id => id !== null));
  const oldLabels = labels(before);
  const current = labels(after);
  return [
    ...[...oldLabels].filter(id => !current.has(id)).map(label => ({ label, action: 'removed' as const })),
    ...[...current].filter(id => !oldLabels.has(id)).map(label => ({ label, action: 'added' as const })),
  ];
}

// Preview unsynced edits without advancing the mirror or saving corrections.
export function previewSuppressions(ctx: WorkerContext, meta: EmailMeta): string[] {
  const suppressed = new Set(ctx.store.getSuppressions(meta.emailId));
  const prev = ctx.store.getMirror(meta.emailId);
  if (prev) {
    for (const { label, action } of edits(ctx.config.labels.keywordPrefix, prev.keywords, meta.keywords)) {
      if (action === 'removed') suppressed.add(label);
      else suppressed.delete(label);
    }
  }
  return [...suppressed];
}

// Compare incoming mail before replacing the mirror. Never use this on the result
// of a worker patch, which would teach the classifier its own changes.
export function recordCorrections(ctx: WorkerContext, runId: number, meta: EmailMeta, prev: EmailMirrorRow | null): number {
  if (!prev) return 0;
  const { store, config } = ctx;
  const changes = edits(config.labels.keywordPrefix, prev.keywords, meta.keywords);
  if (!changes.length) return 0;
  return store.transaction(() => {
    const now = new Date(ctx.now());
    let count = 0;
    for (const { label, action } of changes) {
      if (config.labelIndex.defs.has(label)) {
        store.insertCorrection({ emailId: meta.emailId, label, action, subject: meta.subject, fromText: meta.fromText, runId, now });
        count++;
      }
      if (action === 'removed') store.addSuppression(meta.emailId, label, 'user-removed', now);
      else store.removeSuppression(meta.emailId, label);
    }
    // Commit the observed keywords together with the correction for crash-safe retries.
    store.upsertMirror({ ...prev, keywords: meta.keywords, now: now.getTime() });
    return count;
  });
}
