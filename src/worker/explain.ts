// `explain <email-id>`: a human-readable account of why an email got its labels,
// built only from local state (mirror, decision, recorded model outputs, audit log,
// corrections and suppressions). Makes no network calls.

import { labelIdFromKeyword, type AppConfig } from '../config.ts';
import type { Store } from '../store/store.ts';

function oneLine(text: string, max: number): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

interface ReasonLabel {
  label: string;
  source: string;
  confidence: number;
  ruleId?: string;
  reason?: string;
}

export function describeReason(reason: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof reason.source === 'string') parts.push(`source=${reason.source}`);
  const labels = Array.isArray(reason.labels) ? (reason.labels as ReasonLabel[]) : [];
  for (const l of labels) {
    const bits = [l.label, l.source];
    if (l.ruleId) bits.push(`rule=${l.ruleId}`);
    if (l.source === 'model') bits.push(`confidence=${l.confidence}`);
    if (l.reason) bits.push(`"${l.reason}"`);
    parts.push(`{${bits.join(' ')}}`);
  }
  if (reason.source === 'undo') {
    if (typeof reason.undoOf === 'number') parts.push(`undoOf=run ${reason.undoOf}`);
    if (typeof reason.revertsChangeId === 'number') parts.push(`reverts=change #${reason.revertsChangeId}`);
  }
  const model = reason.model as { provider?: string | null; model?: string | null; promptVersion?: string } | null | undefined;
  if (model && model.model) parts.push(`model=${model.provider}/${model.model} promptVersion=${model.promptVersion}`);
  return parts.join(' ') || JSON.stringify(reason);
}

export function explainEmail(store: Store, config: AppConfig, emailId: string): string {
  const mirror = store.getMirror(emailId);
  const decision = store.getDecision(emailId);
  const changes = store.listChangesByEmail(emailId);
  const modelOutputs = store.listModelOutputs(emailId);
  const corrections = store.correctionsForEmail(emailId);
  const suppressions = store.getSuppressions(emailId);
  const priority = store.getPriority(emailId);
  const auditEvents = store.listAuditEvents({ emailId, limit: 200 }).reverse();
  const snoozes = store.listSnoozes({ emailId, limit: 50 });
  const followUps = store.listFollowUps({ emailId, limit: 50 });
  const summary = store.getSummary(emailId);
  const reminders = store.listReminders({ emailId, limit: 50 });
  const autoDraft = store.getAutoDraftBySource(emailId) ?? store.getAutoDraftByDraftEmail(emailId);
  const followUpOptout =
    store.listFollowUpOptouts().find((o) => o.emailId === emailId || (mirror !== null && mirror.threadId !== null && o.threadId === mirror.threadId)) ?? null;

  if (
    !mirror &&
    !decision &&
    changes.length === 0 &&
    modelOutputs.length === 0 &&
    corrections.length === 0 &&
    suppressions.length === 0 &&
    priority === null &&
    auditEvents.length === 0 &&
    snoozes.length === 0 &&
    followUps.length === 0 &&
    followUpOptout === null &&
    summary === null &&
    reminders.length === 0 &&
    autoDraft === null
  ) {
    return `No local information about email ${emailId}. It may not have been seen by this worker yet (run backfill or sync first).`;
  }

  const lines: string[] = [];
  lines.push(`Email ${emailId}`);
  if (mirror) {
    lines.push(`  Subject: ${mirror.subject ?? '(none)'}`);
    lines.push(`  From: ${mirror.fromText ?? '(unknown)'}`);
    if (mirror.receivedAt) lines.push(`  Received: ${mirror.receivedAt}`);
    const withIds = mirror.keywords.map((k) => {
      const id = labelIdFromKeyword(k, config.labels.keywordPrefix);
      return id !== null ? `${k}` : k;
    });
    lines.push(`  Last observed keywords: ${withIds.join(', ') || '(none)'}`);
    lines.push(`  Last observed mailbox ids: ${mirror.mailboxIds.join(', ') || '(none)'}`);
    lines.push(`  Content hash: ${mirror.contentHash || '(not classified yet)'}`);
  }
  if (summary) lines.push(`  Summary: ${summary.summary}`);

  if (decision) {
    lines.push('');
    lines.push(
      `Decision (${decision.decidedAt}, run ${decision.runId ?? '-'}, applied=${decision.applied ? 'yes' : 'no'}, hash ${decision.contentHash.slice(0, 16)}):`,
    );
    const ruleMatches = Array.isArray(decision.payload.ruleMatches)
      ? (decision.payload.ruleMatches as { ruleId: string; labels: string[]; note?: string }[])
      : [];
    if (ruleMatches.length > 0) {
      lines.push(`  Rule matches: ${ruleMatches.map((m) => `${m.ruleId} -> ${m.labels.join(', ')}`).join('; ')}`);
    }
    const accepted = Array.isArray(decision.payload.accepted) ? (decision.payload.accepted as ReasonLabel[]) : [];
    if (accepted.length === 0) {
      lines.push('  Accepted labels: (none)');
    } else {
      lines.push('  Accepted labels:');
      for (const a of accepted) {
        const bits = [a.label, `source=${a.source}`];
        if (a.ruleId) bits.push(`rule=${a.ruleId}`);
        if (a.source === 'model') bits.push(`confidence=${a.confidence}`);
        if (a.reason) bits.push(`reason="${a.reason}"`);
        lines.push(`    - ${bits.join(' ')}`);
      }
    }
    const rejected = Array.isArray(decision.payload.rejected)
      ? (decision.payload.rejected as { label: string; confidence: number | null; source: string; rejectReason: string; detail?: string }[])
      : [];
    if (rejected.length > 0) {
      lines.push('  Rejected suggestions:');
      for (const r of rejected) {
        const conf = r.confidence !== null ? `, confidence=${r.confidence}` : '';
        lines.push(`    - ${r.label} (${r.source}${conf}): ${r.rejectReason}${r.detail ? ` (${r.detail})` : ''}`);
      }
    }
    const model = decision.payload.model as
      | { called: boolean; provider?: string | null; model?: string | null; promptVersion?: string; error?: string | null }
      | undefined;
    if (model) {
      lines.push(
        model.called
          ? `  Model call: provider=${model.provider} model=${model.model} promptVersion=${model.promptVersion}${model.error ? ` error="${model.error}"` : ''}`
          : '  Model call: not called',
      );
    }
    if (decision.payload.error) lines.push(`  Error: ${String(decision.payload.error)}`);
    const apply = decision.payload.apply as
      | { status?: string; error?: string; addedLabels?: string[]; mailboxPaths?: string[] }
      | null
      | undefined;
    if (apply) {
      if (apply.error) lines.push(`  Apply: error "${apply.error}"`);
      else {
        const added = apply.addedLabels && apply.addedLabels.length > 0 ? ` added=${apply.addedLabels.join(', ')}` : '';
        const boxes = apply.mailboxPaths && apply.mailboxPaths.length > 0 ? ` mailboxes=${apply.mailboxPaths.join(', ')}` : '';
        lines.push(`  Apply: status=${apply.status ?? 'unknown'}${added}${boxes}`);
      }
    }
  }

  let shownPriority: { priority: string; confidence: number; source: string; reason: string; ruleId?: string | null } | null = null;
  if (priority) {
    shownPriority = { priority: priority.priority, confidence: priority.confidence, source: priority.source, reason: priority.reason, ruleId: priority.ruleId };
  } else if (decision && decision.payload.priority && typeof decision.payload.priority === 'object') {
    const p = decision.payload.priority as { priority?: string; confidence?: number; source?: string; reason?: string; ruleId?: string | null };
    if (p.priority && p.reason) {
      shownPriority = { priority: p.priority, confidence: p.confidence ?? 0, source: p.source ?? 'model', reason: p.reason, ruleId: p.ruleId ?? null };
    }
  }
  if (shownPriority) {
    lines.push('');
    lines.push(
      `Priority: ${shownPriority.priority} (source=${shownPriority.source}, confidence=${shownPriority.confidence}${shownPriority.ruleId ? `, rule=${shownPriority.ruleId}` : ''})`,
    );
    lines.push(`  Why: ${shownPriority.reason}`);
  }

  if (modelOutputs.length > 0) {
    lines.push('');
    lines.push('Model outputs recorded:');
    for (const m of modelOutputs) {
      lines.push(`  #${m.id} ${m.createdAt} run=${m.runId ?? '-'} provider=${m.provider} model=${m.model} promptVersion=${m.promptVersion}`);
      lines.push(`    raw: ${m.rawOutput === null ? '(no output)' : oneLine(m.rawOutput, 400)}`);
    }
  }

  if (changes.length > 0) {
    lines.push('');
    lines.push('Audited changes:');
    for (const c of changes) {
      const when = new Date(c.appliedAt ?? c.createdAt).toISOString();
      lines.push(
        `  change #${c.id} run=${c.runId} op=${c.op} status=${c.status} at=${when}${c.undoneByRun !== null ? ` undoneByRun=${c.undoneByRun}` : ''}${c.notes ? ` notes="${c.notes}"` : ''}`,
      );
      lines.push(`    keywords: [${c.beforeKeywords.join(', ')}] -> [${c.afterKeywords.join(', ')}]`);
      lines.push(`    mailboxes: [${c.beforeMailboxIds.join(', ')}] -> [${c.afterMailboxIds.join(', ')}]`);
      if (c.op === 'label') {
        lines.push(`    added labels: ${c.addedLabels.join(', ') || '(none)'}`);
        lines.push(`    reason: ${describeReason(c.reason)}`);
      } else if (c.op === 'undo') {
        lines.push(`    undo of: ${describeReason(c.reason)}`);
      } else if (c.op === 'archive-undo') {
        lines.push(`    archive undo of: ${describeReason(c.reason)}`);
      } else if (c.op === 'archive') {
        lines.push(`    archive: ${describeReason(c.reason)}`);
      } else if (c.op === 'snooze') {
        lines.push(`    snooze: ${describeReason(c.reason)}`);
      } else if (c.op === 'file') {
        lines.push(`    filing: rule=${String(c.reason.ruleId)} action=${String(c.reason.action)} folder=${String(c.reason.folder)}`);
      } else if (c.op === 'reminder') {
        lines.push(`    reminder: needs a reply, due ${String(c.reason.dueAt)}`);
      } else if (c.op === 'draft') {
        lines.push(`    reply draft for email ${String(c.reason.sourceEmailId)} to ${String(c.reason.to)} (saved only, never sent)`);
      } else if (c.op === 'file-undo' || c.op === 'reminder-undo' || c.op === 'draft-undo') {
        lines.push(`    undo of: ${describeReason(c.reason)}`);
      } else {
        lines.push(`    follow-up: ${describeReason(c.reason)}`);
      }
    }
  }

  if (corrections.length > 0) {
    lines.push('');
    lines.push('User corrections detected on this email:');
    for (const c of corrections) {
      lines.push(`  ${c.detectedAt} (run ${c.runId ?? '-'}): user ${c.action} label "${c.label}"`);
    }
  }

  if (suppressions.length > 0) {
    lines.push('');
    lines.push(`Suppressed labels (never re-added to this email): ${suppressions.join(', ')}`);
  }

  if (snoozes.length > 0) {
    lines.push('');
    lines.push('Snoozes:');
    for (const s of snoozes) {
      lines.push(
        `  #${s.id} status=${s.status} option=${s.optionId} mailbox=${s.mailboxId} wakeAt=${new Date(s.wakeAt).toISOString()}${s.firedAt !== null ? ` firedAt=${new Date(s.firedAt).toISOString()}` : ''}`,
      );
    }
  }

  if (followUps.length > 0) {
    lines.push('');
    lines.push('Follow-ups:');
    for (const f of followUps) {
      lines.push(
        `  #${f.id} status=${f.status} asks=${f.asks ? 'yes' : 'no'} dueAt=${new Date(f.dueAt).toISOString()}${f.toText ? ` to=${f.toText}` : ''}${f.reason ? ` reason="${oneLine(f.reason, 160)}"` : ''}`,
      );
    }
  }
  if (reminders.length > 0) {
    lines.push('');
    lines.push('Reply reminders:');
    for (const r of reminders) {
      lines.push(`  #${r.id} status=${r.status} dueAt=${new Date(r.dueAt).toISOString()}${r.firedAt !== null ? ` firedAt=${new Date(r.firedAt).toISOString()}` : ''}`);
    }
  }
  if (autoDraft) {
    lines.push('');
    lines.push(
      autoDraft.sourceEmailId === emailId
        ? `Reply draft: status=${autoDraft.status}${autoDraft.draftEmailId ? ` draft=${autoDraft.draftEmailId}` : ''} to=${autoDraft.toText} run=${autoDraft.runId ?? '-'} (never sent by Unburdened)`
        : `This is an automatic reply draft for email ${autoDraft.sourceEmailId} (status=${autoDraft.status}, run=${autoDraft.runId ?? '-'}); Unburdened never sends it.`,
    );
  }
  if (followUpOptout !== null) {
    lines.push('');
    lines.push(`Follow-up reminders opted out for this thread${followUpOptout.threadId ? ` ${followUpOptout.threadId}` : ''}.`);
  }

  if (auditEvents.length > 0) {
    lines.push('');
    lines.push('Autopilot audit events:');
    for (const e of auditEvents) {
      lines.push(`  ${new Date(e.createdAt).toISOString()} ${e.kind} ${oneLine(JSON.stringify(e.detail), 300)}`);
    }
  }

  return lines.join('\n');
}
