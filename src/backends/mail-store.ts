// Backend-neutral mail server interface.
//
// Everything above this layer (worker, jobs, classifier input, audit/undo, corrections)
// talks to the mail server ONLY through MailStore, never through a backend's own client.
// The JMAP implementation lives in src/backends/jmap/; an IMAP backend can be added later
// in src/backends/imap/ without touching the worker.

import type { ClassificationEmail, EmailMeta } from '../mail/email.ts';

export interface Mailbox {
  id: string;
  name: string;
  parentId: string | null;
  role: string | null;
  sortOrder: number | null;
}

/** Result of a "changes since state" call (JMAP Email/changes, Mailbox/changes; IMAP later). */
export interface StateChanges {
  oldState: string;
  newState: string;
  hasMoreChanges: boolean;
  created: string[];
  updated: string[];
  destroyed: string[];
}

/**
 * Thrown by getEmailChanges/getMailboxChanges when the server can no longer compute the
 * changes from the given state (the state is too old or unknown). Callers then fall back
 * to a full reconciliation.
 */
export class CannotCalculateChangesError extends Error {
  constructor(message = 'the server cannot calculate changes from the given state') {
    super(message);
    this.name = 'CannotCalculateChangesError';
  }
}

export function isCannotCalculateChanges(err: unknown): boolean {
  return err instanceof CannotCalculateChangesError;
}

export interface EmailQuery {
  /** Only emails received after this ISO 8601 timestamp. */
  since?: string | null;
  /** Only emails currently in this mailbox. */
  mailboxId?: string | null;
  /** Page size. */
  limit?: number;
  /** Offset into the result list. */
  position?: number;
}

/** A new plain-text email to create directly in the mailbox (never sent over SMTP). */
export interface CreateEmailInput {
  /** Mailboxes the new email is filed in; at least one. */
  mailboxIds: string[];
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  textBody: string;
  keywords?: string[];
  /** ISO 8601 timestamp; defaults to now on the server. */
  receivedAt?: string;
  messageId?: string;
  headers?: Record<string, string>;
}

export interface EmailQueryResult {
  ids: string[];
  total?: number;
  limit?: number;
}

export interface GetEmailsOptions {
  /** Extra header names to include in ClassificationEmail.headers (base headers are always included). */
  headers?: string[];
}

export interface GetEmailsResult {
  emails: ClassificationEmail[];
  notFound: string[];
}

export interface KeywordChange {
  add?: string[];
  remove?: string[];
}

export interface MailWatchStatus {
  connected: boolean;
  error?: string;
}

export interface MailWatchOptions {
  /** Called whenever the server reports that mail or mailboxes may have changed. */
  onChange: () => void;
  onStatus?: (status: MailWatchStatus) => void;
}

/** A handle for the change-notification stream; the worker also reconciles on a timer. */
export interface MailWatcher {
  start(): void;
  stop(): Promise<void>;
  /** Resolves once the stream is connected; rejects after the timeout. */
  waitUntilConnected(timeoutMs?: number): Promise<void>;
}

/**
 * The one mail-server interface used by the worker. Implementations must never delete mail
 * (apart from destroyDraft), send mail, delete mailboxes or change subscriptions; the write methods only add/remove
 * the explicitly named items and never replace an email's whole keyword or mailbox set.
 */
export interface MailStore {
  // ---- mailboxes ----
  /** All mailboxes and the current mailbox state token. */
  listMailboxes(): Promise<{ state: string; mailboxes: Mailbox[] }>;
  createMailbox(input: { name: string; parentId?: string | null }): Promise<Mailbox>;
  getMailboxChanges(sinceState: string): Promise<StateChanges>;

  // ---- emails (read) ----
  /** Ids of all emails, newest first (by received date), optionally filtered/paginated. */
  queryEmails(query?: EmailQuery): Promise<EmailQueryResult>;
  /** Current email state token (for change tracking). */
  getEmailState(): Promise<string>;
  getEmailChanges(sinceState: string): Promise<StateChanges>;
  /** Full email content for classification; unknown ids are returned in notFound. */
  getEmails(ids: string[], options?: GetEmailsOptions): Promise<GetEmailsResult>;
  /** Lightweight metadata (no body) for the given ids; unknown ids are simply absent. */
  getEmailMeta(ids: string[]): Promise<Map<string, EmailMeta>>;
  /** Create a new plain-text email filed in the given mailboxes; returns its new id. Never sends mail. */
  createEmail(input: CreateEmailInput): Promise<{ id: string }>;

  // ---- emails (write) ----
  /** Add and/or remove keywords (JMAP keywords, IMAP flags). */
  setKeywords(emailId: string, change: KeywordChange): Promise<void>;
  /** Add the email to the given mailboxes without removing it from any mailbox it is in. */
  addToMailboxes(emailId: string, mailboxIds: string[]): Promise<void>;
  /** Remove the email from the given mailboxes only. */
  removeFromMailboxes(emailId: string, mailboxIds: string[]): Promise<void>;

  /**
   * Destroy one draft the worker created itself (undo of an automatic reply draft). Callers
   * must first check that the email is still that unchanged draft. This is the only deletion
   * the worker may do. Optional: backends without it cannot undo automatic drafts.
   */
  destroyDraft?(emailId: string): Promise<void>;

  // ---- change notifications ----
  watchChanges(options: MailWatchOptions): MailWatcher;
}
