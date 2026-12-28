// Automatic one-line summaries of incoming mail.
//
// For each newly processed incoming email the model writes one plain line about it. The email
// is fenced as untrusted data in the prompt, and whatever the model returns is cut to one line
// of at most `summaries.maxChars` characters with links, HTML and control characters removed.
// Summaries are stored in SQLite only; the email itself is never changed.
//
// Read API (for `explain`, the daily briefing and a later dashboard): getEmailSummary and
// listRecentSummaries. Both read local state only and make no network calls.

import { buildSummaryMessages } from '../classify/prompt.ts';
import { parseSummaryOutput } from '../classify/parse.ts';
import type { ClassificationEmail } from '../mail/email.ts';
import type { Store, SummaryRow } from '../store/store.ts';
import type { WorkerContext } from './context.ts';
import { plainLineNoLinks } from './autopilot-util.ts';

export interface EmailSummary {
  emailId: string;
  summary: string;
  createdAt: number;
  subject: string | null;
  fromText: string | null;
  receivedAt: string | null;
}

function view(store: Store, row: SummaryRow): EmailSummary {
  const mirror = store.getMirror(row.emailId);
  return {
    emailId: row.emailId,
    summary: row.summary,
    createdAt: row.createdAt,
    subject: mirror?.subject ?? null,
    fromText: mirror?.fromText ?? null,
    receivedAt: mirror?.receivedAt ?? null,
  };
}

/** The stored one-line summary of one email, or null. */
export function getEmailSummary(store: Store, emailId: string): EmailSummary | null {
  const row = store.getSummary(emailId);
  return row ? view(store, row) : null;
}

/** Stored summaries, newest first, with subject and sender from the local mirror. */
export function listRecentSummaries(store: Store, opts: { sinceMs?: number; limit?: number } = {}): EmailSummary[] {
  return store.listSummaries(opts).map((row) => view(store, row));
}

export interface SummaryOutcome {
  status: 'saved' | 'unchanged' | 'empty';
  summary: string | null;
}

/** Write and store the summary of one incoming email (idempotent per content hash). */
export async function summarizeEmail(ctx: WorkerContext, input: { email: ClassificationEmail; contentHash: string }): Promise<SummaryOutcome> {
  const { store, config } = ctx;
  const existing = store.getSummary(input.email.id);
  if (existing && existing.contentHash === input.contentHash) return { status: 'unchanged', summary: existing.summary };
  const messages = buildSummaryMessages(input.email, config.ai.maxBodyChars, config.summaries.maxChars);
  const res = await ctx.provider.classify({ task: 'summary', email: input.email, messages, allowedLabelIds: [] });
  const parsed = parseSummaryOutput(res.raw);
  if (!parsed.ok) throw new Error(`summary model output was invalid: ${parsed.error}`);
  const summary = plainLineNoLinks(parsed.summary, config.summaries.maxChars);
  if (!summary) {
    store.addAuditEvent({ kind: 'summary-empty', emailId: input.email.id, subject: input.email.subject, detail: { reason: 'nothing left after removing links and markup' }, now: ctx.now() });
    return { status: 'empty', summary: null };
  }
  store.saveSummary({ emailId: input.email.id, contentHash: input.contentHash, summary, provider: res.provider, model: res.model, now: ctx.now() });
  return { status: 'saved', summary };
}
