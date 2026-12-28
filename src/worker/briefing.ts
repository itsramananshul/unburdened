// Daily briefing: once per local day, at the configured time, build a short summary of
// the last 24 hours (important mail, what needs a reply, upcoming deadlines, counts per
// label, what was auto-archived) and deliver it as an ordinary email created directly in
// Inbox through MailStore (never SMTP, never sent to anyone).
//
// Idempotence: one row per local date in SQLite plus a deterministic Message-ID; before
// creating the email the worker looks for an existing briefing email with that header, so
// a crash at any point cannot produce two briefings or lose one.
//
// Email content is untrusted data: subjects and senders are shown as short quoted plain
// lines, and the model-written summary is stripped of links, HTML and control characters.

import type { BriefingConfig } from '../config.ts';
import type { ClassificationEmail } from '../mail/email.ts';
import { buildBriefingMessages } from '../classify/prompt.ts';
import { parseBriefingOutput } from '../classify/parse.ts';
import type { EmailMirrorRow } from '../store/store.ts';
import type { WorkerContext } from './context.ts';
import { iso, labelKeyword, plainLine, priorityKeyword, sanitizeBriefingText } from './autopilot-util.ts';
import { localDateKey, localParts, localTimeToMs, nextAt } from './time.ts';

export interface BriefingResult {
  status: 'created' | 'exists' | 'dry-run' | 'failed' | 'skipped';
  localDate: string;
  emailId: string | null;
  subject: string | null;
  content: string | null;
  error?: string;
}

interface MirrorItem {
  emailId: string;
  subject: string | null;
  fromText: string | null;
  at: number;
  /** Stored one-line summary (summaries feature), when there is one. */
  summary?: string;
}

interface ArchivedItem extends MirrorItem {
  ruleId: string;
}

interface FiledItem extends MirrorItem {
  ruleId: string;
  folder: string;
  action: string;
}

export interface BriefingData {
  localDate: string;
  windowStart: number;
  windowEnd: number;
  important: MirrorItem[];
  needsReply: MirrorItem[];
  deadlines: MirrorItem[];
  labelCounts: Record<string, number>;
  archived: ArchivedItem[];
  /** Mail filed into folders; only present when filing is enabled. */
  filed?: FiledItem[];
}

export function briefingMessageId(localDate: string): string {
  return `<briefing-${localDate}@unburdened.invalid>`;
}

export function briefingSubject(localDate: string): string {
  return `Daily briefing for ${localDate}`;
}

function emptyEmail(): ClassificationEmail {
  return {
    id: '',
    threadId: null,
    blobId: null,
    size: null,
    messageId: [],
    receivedAt: null,
    sentAt: null,
    from: [],
    to: [],
    cc: [],
    subject: '',
    preview: '',
    textBody: '',
    headers: {},
    attachments: [],
    keywords: [],
    mailboxIds: [],
  };
}

function mirrorTime(m: EmailMirrorRow): number {
  if (m.receivedAt) {
    const t = Date.parse(m.receivedAt);
    if (Number.isFinite(t)) return t;
  }
  return m.updatedAt;
}

export function gatherBriefingData(ctx: WorkerContext, localDate: string, nowMs: number): BriefingData {
  const { store, config } = ctx;
  const windowEnd = nowMs;
  const windowStart = nowMs - 24 * 60 * 60 * 1000;
  const briefingIds = new Set<string>();
  for (const b of store.listBriefings(1000)) if (b.emailId) briefingIds.add(b.emailId);

  const importantKw = priorityKeyword(config, 'important');
  const needsReplyKw = labelKeyword(config, config.briefing.needsReplyLabel);
  const deadlineKw = labelKeyword(config, config.briefing.deadlineLabel);

  const important: MirrorItem[] = [];
  const needsReply: MirrorItem[] = [];
  const deadlines: MirrorItem[] = [];
  const labelCounts: Record<string, number> = {};

  for (const m of store.listMirrors(1000000)) {
    if (briefingIds.has(m.emailId)) continue;
    const at = mirrorTime(m);
    if (at < windowStart || at > windowEnd) continue;
    const item: MirrorItem = { emailId: m.emailId, subject: m.subject, fromText: m.fromText, at };
    if (config.summaries.enabled) {
      const summary = store.getSummary(m.emailId);
      if (summary) item.summary = summary.summary;
    }
    const priority = store.getPriority(m.emailId);
    if (priority?.priority === 'important' || m.keywords.includes(importantKw)) important.push(item);
    if (m.keywords.includes(needsReplyKw)) needsReply.push(item);
    if (m.keywords.includes(deadlineKw)) deadlines.push(item);
    for (const kw of m.keywords) {
      if (!kw.startsWith(config.labels.keywordPrefix)) continue;
      const id = kw.slice(config.labels.keywordPrefix.length);
      if (!config.labelIndex.defs.has(id)) continue;
      labelCounts[id] = (labelCounts[id] ?? 0) + 1;
    }
  }

  const archived: ArchivedItem[] = [];
  for (const ev of store.listAuditEvents({ kind: 'archived', limit: 1000 })) {
    if (ev.createdAt < windowStart || ev.createdAt > windowEnd) continue;
    const ruleId = typeof ev.detail.ruleId === 'string' ? ev.detail.ruleId : 'unknown';
    archived.push({ emailId: ev.emailId ?? '', subject: ev.subject, fromText: null, at: ev.createdAt, ruleId });
  }
  // Fill in sender text for archived items from the mirror when available.
  for (const a of archived) {
    const m = a.emailId ? store.getMirror(a.emailId) : null;
    if (m) a.fromText = m.fromText;
  }

  let filed: FiledItem[] | undefined;
  if (config.filing.enabled) {
    filed = [];
    for (const ev of store.listAuditEvents({ kind: 'filed', limit: 1000 })) {
      if (ev.createdAt < windowStart || ev.createdAt > windowEnd) continue;
      const m = ev.emailId ? store.getMirror(ev.emailId) : null;
      filed.push({
        emailId: ev.emailId ?? '',
        subject: ev.subject,
        fromText: m ? m.fromText : null,
        at: ev.createdAt,
        ruleId: typeof ev.detail.ruleId === 'string' ? ev.detail.ruleId : 'unknown',
        folder: typeof ev.detail.folder === 'string' ? ev.detail.folder : '',
        action: typeof ev.detail.action === 'string' ? ev.detail.action : 'move',
      });
    }
  }

  const byNewest = (a: MirrorItem, b: MirrorItem): number => b.at - a.at;
  const max = config.briefing.maxItems;
  important.sort(byNewest);
  needsReply.sort(byNewest);
  deadlines.sort(byNewest);
  archived.sort(byNewest);
  return {
    localDate,
    windowStart,
    windowEnd,
    important: important.slice(0, max),
    needsReply: needsReply.slice(0, max),
    deadlines: deadlines.slice(0, max),
    labelCounts,
    archived: archived.slice(0, max),
    ...(filed ? { filed: filed.sort(byNewest).slice(0, max) } : {}),
  };
}

function describeItem(item: MirrorItem): string {
  // Subjects and senders are untrusted too: quoted, single-line, with links and HTML removed.
  const subject = plainLine(sanitizeBriefingText(item.subject ?? ''), 120) || '(no subject)';
  const from = plainLine(sanitizeBriefingText(item.fromText ?? ''), 80) || 'unknown sender';
  const summary = item.summary ? plainLine(sanitizeBriefingText(item.summary), 160) : '';
  return summary ? `"${subject}" from ${from}. Summary: ${summary}` : `"${subject}" from ${from}`;
}

function renderFiled(lines: string[], data: BriefingData, colon: string): void {
  if (!data.filed) return;
  lines.push('', `Filed into folders (${data.filed.length})${colon}`);
  for (const f of data.filed) {
    const how = f.action === 'copy' ? 'copied to' : 'moved to';
    lines.push(`- ${describeItem(f)} (${how} ${plainLine(f.folder, 80)}, rule ${plainLine(f.ruleId, 60)})`);
  }
  if (data.filed.length === 0) lines.push('- (none)');
}

function renderActivity(data: BriefingData): string {
  const lines: string[] = [`Local date: ${data.localDate}`, `Window: last 24 hours`, ''];
  lines.push(`Important emails (${data.important.length}):`);
  for (const i of data.important) lines.push(`- ${describeItem(i)}`);
  if (data.important.length === 0) lines.push('- (none)');
  lines.push('', `Needs a reply (${data.needsReply.length}):`);
  for (const i of data.needsReply) lines.push(`- ${describeItem(i)}`);
  if (data.needsReply.length === 0) lines.push('- (none)');
  lines.push('', `Upcoming deadlines (${data.deadlines.length}):`);
  for (const i of data.deadlines) lines.push(`- ${describeItem(i)}`);
  if (data.deadlines.length === 0) lines.push('- (none)');
  lines.push('', 'Mail by label:');
  const labels = Object.keys(data.labelCounts).sort();
  for (const l of labels) lines.push(`- ${l}: ${data.labelCounts[l]}`);
  if (labels.length === 0) lines.push('- (none)');
  lines.push('', `Auto-archived (${data.archived.length}):`);
  for (const a of data.archived) lines.push(`- ${describeItem(a)} (rule ${plainLine(a.ruleId, 60)})`);
  if (data.archived.length === 0) lines.push('- (none)');
  renderFiled(lines, data, ':');
  return lines.join('\n');
}

function renderContent(data: BriefingData, summary: string): string {
  const lines: string[] = [`Daily briefing for ${data.localDate}`, '', 'Summary', summary || '(no summary available)', ''];
  lines.push(`Important emails (${data.important.length})`);
  for (const i of data.important) lines.push(`- ${describeItem(i)}`);
  if (data.important.length === 0) lines.push('- (none)');
  lines.push('', `Needs a reply (${data.needsReply.length})`);
  for (const i of data.needsReply) lines.push(`- ${describeItem(i)}`);
  if (data.needsReply.length === 0) lines.push('- (none)');
  lines.push('', `Upcoming deadlines (${data.deadlines.length})`);
  for (const i of data.deadlines) lines.push(`- ${describeItem(i)}`);
  if (data.deadlines.length === 0) lines.push('- (none)');
  lines.push('', 'Mail by label');
  const labels = Object.keys(data.labelCounts).sort();
  for (const l of labels) lines.push(`- ${l}: ${data.labelCounts[l]}`);
  if (labels.length === 0) lines.push('- (none)');
  lines.push('', `Auto-archived (${data.archived.length})`);
  for (const a of data.archived) lines.push(`- ${describeItem(a)} (rule ${plainLine(a.ruleId, 60)})`);
  if (data.archived.length === 0) lines.push('- (none)');
  renderFiled(lines, data, '');
  return lines.join('\n').trimEnd() + '\n';
}

export async function buildBriefingContent(ctx: WorkerContext, localDate: string, nowMs: number): Promise<{ subject: string; content: string; data: BriefingData }> {
  const data = gatherBriefingData(ctx, localDate, nowMs);
  const messages = buildBriefingMessages(renderActivity(data));
  const res = await ctx.provider.classify({ task: 'briefing', email: emptyEmail(), messages, allowedLabelIds: [] });
  const parsed = parseBriefingOutput(res.raw);
  if (!parsed.ok) throw new Error(`briefing model output was invalid: ${parsed.error}`);
  const summary = sanitizeBriefingText(parsed.summary).slice(0, 4000);
  if (!summary) throw new Error('briefing summary was empty after sanitising');
  return { subject: briefingSubject(localDate), content: renderContent(data, summary), data };
}

async function findBriefingEmail(ctx: WorkerContext, localDate: string, inboxId: string, nowMs: number): Promise<string | null> {
  const { mail } = ctx;
  const expectedMessageId = briefingMessageId(localDate);
  const since = iso(nowMs - 3 * 24 * 60 * 60 * 1000);
  const seen = new Set<string>();
  const ids: string[] = [];
  let position = 0;
  for (let guard = 0; guard < 50; guard++) {
    const res = await mail.queryEmails({ mailboxId: inboxId, since, limit: 100, position });
    let added = 0;
    for (const id of res.ids) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
        added++;
      }
    }
    position += res.ids.length;
    if (res.ids.length === 0 || added === 0) break;
    if (typeof res.total === 'number') {
      if (position >= res.total) break;
    } else if (res.limit !== undefined && res.ids.length < res.limit) {
      break;
    }
  }
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const res = await mail.getEmails(chunk, { headers: ['X-Unburdened-Briefing', 'Message-ID'] });
    for (const email of res.emails) {
      const headerDate = email.headers['x-unburdened-briefing'];
      if (headerDate === localDate) return email.id;
      if (email.messageId.some((m) => m.includes(expectedMessageId))) return email.id;
    }
  }
  return null;
}

export async function runBriefing(ctx: WorkerContext, opts: { dryRun?: boolean; localDate?: string } = {}): Promise<BriefingResult> {
  const { store, config, mail } = ctx;
  const now = ctx.now();
  const localDate = opts.localDate ?? localDateKey(now, config.timezone);
  if (!config.briefing.enabled) {
    return { status: 'skipped', localDate, emailId: null, subject: null, content: null, error: 'briefing is disabled' };
  }
  if (opts.dryRun) {
    try {
      const built = await buildBriefingContent(ctx, localDate, now);
      return { status: 'dry-run', localDate, emailId: null, subject: built.subject, content: built.content };
    } catch (err) {
      return { status: 'failed', localDate, emailId: null, subject: null, content: null, error: (err as Error).message };
    }
  }

  let row = store.getBriefing(localDate);
  if (row?.status === 'created') {
    return { status: 'exists', localDate, emailId: row.emailId, subject: row.subject, content: row.content };
  }
  if (row?.status === 'failed') {
    store.retryBriefing(localDate, now);
    row = store.getBriefing(localDate);
  }
  if (!row) {
    const claimed = store.claimBriefing(localDate, now);
    row = claimed.row;
    if (row.status === 'created') {
      return { status: 'exists', localDate, emailId: row.emailId, subject: row.subject, content: row.content };
    }
  }

  const inbox = await ctx.mailboxes.findByRole('inbox');
  const inboxId = inbox ? inbox.id : await ctx.mailboxes.ensurePath(['Inbox']);

  // A previous attempt may have created the email before crashing or failing to record it.
  try {
    const existing = await findBriefingEmail(ctx, localDate, inboxId, now);
    if (existing) {
      store.markBriefingCreated(localDate, existing, ctx.now());
      store.addAuditEvent({
        kind: 'briefing-created',
        emailId: existing,
        subject: row.subject ?? briefingSubject(localDate),
        detail: { localDate, messageId: briefingMessageId(localDate), recovered: true },
        now: ctx.now(),
      });
      return { status: 'exists', localDate, emailId: existing, subject: row.subject, content: row.content };
    }
  } catch (err) {
    // Could not check; creating is still guarded by the stored row, so report failure to retry.
    const message = (err as Error).message;
    store.markBriefingFailed(localDate, `could not check for an existing briefing: ${message}`, ctx.now());
    return { status: 'failed', localDate, emailId: null, subject: row.subject, content: row.content, error: message };
  }

  let subject = row.subject;
  let content = row.content;
  if (!subject || !content) {
    try {
      const built = await buildBriefingContent(ctx, localDate, now);
      subject = built.subject;
      content = built.content;
      store.saveBriefingContent(localDate, { subject, content, now: ctx.now() });
    } catch (err) {
      const message = (err as Error).message;
      store.markBriefingFailed(localDate, message, ctx.now());
      ctx.log(`briefing: could not build ${localDate} briefing: ${message}`);
      return { status: 'failed', localDate, emailId: null, subject: null, content: null, error: message };
    }
  }

  try {
    const created = await mail.createEmail({
      mailboxIds: [inboxId],
      from: config.briefing.from,
      to: [config.briefing.to],
      subject,
      textBody: content,
      receivedAt: iso(ctx.now()),
      messageId: briefingMessageId(localDate),
      headers: { 'X-Unburdened-Briefing': localDate },
    });
    store.markBriefingCreated(localDate, created.id, ctx.now());
    store.addAuditEvent({
      kind: 'briefing-created',
      emailId: created.id,
      subject,
      detail: { localDate, messageId: briefingMessageId(localDate), inboxMailboxId: inboxId },
      now: ctx.now(),
    });
    ctx.log(`briefing: created ${localDate} briefing as email ${created.id}`);
    return { status: 'created', localDate, emailId: created.id, subject, content };
  } catch (err) {
    const message = (err as Error).message;
    store.markBriefingFailed(localDate, message, ctx.now());
    ctx.log(`briefing: could not create ${localDate} briefing email: ${message}`);
    return { status: 'failed', localDate, emailId: null, subject, content, error: message };
  }
}

/** True once the configured local briefing time has passed for the current local date. */
export function briefingIsDue(nowMs: number, cfg: BriefingConfig, tz: string): boolean {
  if (!cfg.enabled) return false;
  return briefingTimeToday(nowMs, cfg, tz) <= nowMs;
}

/** Epoch ms of today's (in the configured timezone) briefing time. */
export function briefingTimeToday(nowMs: number, cfg: BriefingConfig, tz: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(cfg.time) ?? [];
  const hour = Number(m[1] ?? 8) % 24;
  const minute = Number(m[2] ?? 0) % 60;
  const p = localParts(nowMs, tz);
  return localTimeToMs(p.year, p.month, p.day, hour, minute, tz);
}

/** Next instant at which the briefing schedule needs attention (today's time, or tomorrow's). */
export function nextBriefingWake(nowMs: number, cfg: BriefingConfig, tz: string): number {
  return nextAt(nowMs, cfg.time, tz);
}
