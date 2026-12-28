// Preview: what would the worker do to the newest N emails in the Inbox?
//
// Uses the same pieces as the worker and the backfill dry run (classifyEmail with the owner's
// corrections and suppressed labels, decidePriority, matchingFilingRules, matchingArchiveRules)
// but changes NOTHING: no mail is modified, no keyword or mailbox is touched, nothing is queued
// and nothing is written to the local database. Unlike `backfill --dry-run` it also shows mail
// the worker already processed, and the folder / archive decision for each email.

import { classifyEmail } from '../classify/classifier.ts';
import { formatAddress, metaFromEmail } from '../mail/email.ts';
import { hasArchiveCorrection } from '../worker/autopilot-util.ts';
import { matchingArchiveRules } from '../worker/archive.ts';
import { ruleHeaderNames, type WorkerContext } from '../worker/context.ts';
import { previewSuppressions } from '../worker/corrections.ts';
import { hasFilingCorrection, matchingFilingRules } from '../worker/filing.ts';
import { decidePriority } from '../worker/priority.ts';

export const PREVIEW_MAX = 50;

export interface PreviewFolder {
  ruleId: string;
  folder: string;
  action: 'move' | 'copy';
  approved: boolean;
  /** True when the worker would really do it now (rule switched on and nothing stops it). */
  willAct: boolean;
  note: string;
}

export interface PreviewArchive {
  ruleId: string;
  approved: boolean;
  willAct: boolean;
  note: string;
}

export interface PreviewItem {
  emailId: string;
  from: string;
  subject: string;
  receivedAt: string | null;
  labels: { id: string; name: string; source: 'rule' | 'model'; ruleId: string | null }[];
  important: boolean | null;
  priorityReason: string | null;
  folders: PreviewFolder[];
  archive: PreviewArchive | null;
  error: string | null;
}

export interface PreviewResult {
  generatedAt: string;
  requested: number;
  items: PreviewItem[];
  notes: string[];
}

export async function previewInbox(ctx: WorkerContext, requested: number): Promise<PreviewResult> {
  const { config, mail, store } = ctx;
  const limit = Math.max(1, Math.min(PREVIEW_MAX, Math.floor(requested)));
  const notes: string[] = [];
  if (!config.filing.enabled) notes.push('Filing into folders is switched off, so no folder is shown.');
  if (!config.autoArchive.enabled) notes.push('Auto-archive is switched off, so nothing would be archived.');
  if (!config.priority.enabled) notes.push('Priority is switched off, so important mail is not detected.');

  const boxes = (await mail.listMailboxes()).mailboxes;
  const inbox = boxes.find((m) => m.role === 'inbox') ?? boxes.find((m) => m.parentId === null && m.name.toLowerCase() === 'inbox');
  if (!inbox) return { generatedAt: new Date(ctx.now()).toISOString(), requested: limit, items: [], notes: [...notes, 'The mail server has no Inbox.'] };

  const ids = (await mail.queryEmails({ mailboxId: inbox.id, limit, position: 0 })).ids.slice(0, limit);
  const emails = ids.length > 0 ? (await mail.getEmails(ids, { headers: ruleHeaderNames(config) })).emails : [];
  const corrections = store.recentCorrections(config.corrections.fewShotLimit);
  const items: PreviewItem[] = [];

  for (const email of emails) {
    const item: PreviewItem = {
      emailId: email.id,
      from: email.from.map(formatAddress).join(', '),
      subject: email.subject,
      receivedAt: email.receivedAt ?? null,
      labels: [],
      important: null,
      priorityReason: null,
      folders: [],
      archive: null,
      error: null,
    };
    items.push(item);
    const meta = metaFromEmail(email);
    let decision;
    try {
      decision = await classifyEmail(email, { config, provider: ctx.provider, corrections, suppressedLabels: previewSuppressions(ctx, meta) });
    } catch (err) {
      item.error = (err as Error).message;
      continue;
    }
    if (decision.error) {
      item.error = decision.error;
      continue;
    }
    item.labels = decision.accepted.map((a) => ({
      id: a.label,
      name: config.labelIndex.defs.get(a.label)?.name ?? a.label,
      source: a.source,
      ruleId: a.ruleId ?? null,
    }));
    const labelIds = decision.accepted.map((a) => a.label);
    const ruleIds = decision.ruleMatches.map((r) => r.ruleId);

    if (config.priority.enabled) {
      try {
        const p = await decidePriority(ctx, email);
        item.important = p.priority === 'important';
        item.priorityReason = p.reason;
      } catch (err) {
        item.priorityReason = `priority could not be decided: ${(err as Error).message}`;
      }
    }
    const important = item.important === true;

    let movedOut = false;
    if (config.filing.enabled) {
      for (const rule of matchingFilingRules(config, labelIds, ruleIds)) {
        const base = { ruleId: rule.id, folder: rule.folder.join('/'), action: rule.action, approved: rule.approved };
        let note = '';
        if (hasFilingCorrection(store, email.id, rule.id)) note = 'You took this email back out of this rule before, so it stays put.';
        else if (rule.action === 'move' && movedOut) note = 'Another rule already moves it.';
        else if (rule.action === 'move' && important) note = 'Important mail stays in the Inbox.';
        else if (!rule.approved) note = 'Rule is not switched on: it would only be logged.';
        const willAct = note === '';
        if (willAct && rule.action === 'move') movedOut = true;
        item.folders.push({ ...base, willAct, note });
      }
    }

    if (config.autoArchive.enabled) {
      for (const rule of matchingArchiveRules(config, labelIds, ruleIds)) {
        let note = '';
        if (movedOut) note = 'A filing rule already moves it out of the Inbox.';
        else if (important) note = 'Important mail is never archived automatically.';
        else if (hasArchiveCorrection(store, email.id)) note = 'You moved it back to the Inbox before, so it stays.';
        else if (!rule.approved) note = 'Rule is not switched on: it would only be logged.';
        const willAct = note === '';
        if (!item.archive || willAct) item.archive = { ruleId: rule.id, approved: rule.approved, willAct, note };
        if (willAct) break;
      }
    }
  }
  return { generatedAt: new Date(ctx.now()).toISOString(), requested: limit, items, notes };
}
