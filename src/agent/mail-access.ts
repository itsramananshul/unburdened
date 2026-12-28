// Mail access the agent needs beyond the committed MailStore interface:
// search, threads, drafts, sending, folders, contacts, unsubscribe metadata and calendar.
//
// The agent never talks to a backend directly; it only uses AgentMailStore. The JMAP
// implementation lives in src/backends/jmap/agent-ext.ts.

import type { CreateEmailInput, MailStore, Mailbox } from '../backends/mail-store.ts';
import type { ClassificationEmail } from '../mail/email.ts';

/** Structured search filter for agent tools. All fields are optional and AND-combined. */
export interface AgentEmailFilter {
  /** Free-text search across subject, body and addresses. */
  text?: string;
  /** Substring match against From. */
  from?: string;
  /** Substring match against To/Cc. */
  to?: string;
  /** Substring match against the subject. */
  subject?: string;
  /** ISO 8601 timestamp: only emails strictly before this time. */
  before?: string;
  /** ISO 8601 timestamp: only emails strictly after this time. */
  after?: string;
  /** Restrict to one mailbox id. */
  inMailbox?: string;
  /** Restrict to emails that have this keyword (e.g. "$seen", "$label:work/clients"). */
  hasKeyword?: string;
  /** Restrict to emails that do NOT have this keyword. */
  notKeyword?: string;
  /** Restrict to emails that have all of these keywords. */
  hasKeywordsAll?: string[];
  limit?: number;
  position?: number;
}

export interface AgentEmailSearchResult {
  ids: string[];
  total?: number;
}

/** A draft to create directly in the Drafts mailbox. Never sent. */
export interface CreateDraftInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  textBody: string;
  /** Message-Ids this draft replies to (sets In-Reply-To). */
  inReplyTo?: string[];
  /** Message-Ids in the reference chain (sets References). */
  references?: string[];
  /** Optional From address; the server fills in the account's address when omitted. */
  from?: string;
  /** Optional HTML version (multipart/alternative with textBody). */
  htmlBody?: string;
  /** Uploaded blobs to attach. */
  attachments?: Array<{ blobId: string; name: string; type: string }>;
  /** Message-ID without angle brackets. */
  messageId?: string;
  /** Add Disposition-Notification-To (read receipt request) for this address. */
  receiptTo?: string;
}

export interface CreateDraftResult {
  id: string;
  threadId: string | null;
}

export interface AgentCapabilities {
  /** The server can send/submit mail (JMAP submission capability). */
  send: boolean;
  /** The server supports RFC 4865 FUTURERELEASE (scheduled submission with sendAt). */
  futureRelease: boolean;
  /** JMAP Contacts is available. */
  contacts: boolean;
  /** JMAP Calendars is available. */
  calendars: boolean;
  /**
   * RFC 8621 submission capability maxDelayedSend in seconds: 0 means the server does not
   * accept delayed sends, null means it did not say.
   */
  maxDelayedSend?: number | null;
}

export interface AgentIdentity {
  id: string;
  name: string | null;
  email: string;
  replyTo: string[] | null;
  bcc: string[] | null;
  isDefault: boolean;
}

export interface AgentSubmitEmailInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  textBody: string;
  inReplyTo?: string[];
  references?: string[];
  /** Preferred From address (must match one of the account's identities). */
  from?: string;
  /** Explicit identity id; wins over `from`. */
  identityId?: string;
  /** RFC 4865 scheduled submission time (ISO 8601). Only pass when capabilities.futureRelease. */
  sendAt?: string;
  /** Optional HTML version (multipart/alternative with textBody). */
  htmlBody?: string;
  /** Uploaded blobs to attach. */
  attachments?: Array<{ blobId: string; name: string; type: string }>;
  /** Message-ID without angle brackets. */
  messageId?: string;
  /** Ask for a read receipt to the sending identity's address. */
  requestReceipt?: boolean;
}

export interface AgentSubmitEmailResult {
  submissionId: string;
  /** Id of the email created on the server (moved to Sent by the submission). */
  emailId: string;
  identityId: string;
  identityEmail: string;
  sendAt: string | null;
}

export interface AgentContactMatch {
  name: string | null;
  email: string;
  source: 'contacts' | 'mail';
}

export interface AgentContactResolution {
  /** Query as typed by the user. */
  query: string;
  matches: AgentContactMatch[];
  source: 'contacts' | 'mail' | 'none';
}

export interface AgentCalendarEvent {
  id: string;
  title: string;
  /** ISO 8601 start. */
  start: string;
  /** ISO 8601 end. */
  end: string;
  allDay?: boolean;
  description?: string | null;
  location?: string | null;
  attendees?: string[];
}

export interface AgentEventRange {
  from?: string;
  to?: string;
  limit?: number;
}

export interface AgentCreateEventInput {
  title: string;
  start: string;
  end: string;
  description?: string;
  location?: string;
  attendees?: string[];
}

export interface AgentMailboxPatch {
  name?: string;
  parentId?: string | null;
}

/**
 * MailStore plus the capabilities the agent layer needs. Everything MailStore already
 * offers (listing/creating mailboxes, fetching emails, setting keywords, moving between
 * mailboxes, createEmail) is reused unchanged; additions are purely additive.
 */
export interface AgentMailStore extends MailStore {
  // ---- extended search / threads / drafts ----
  /** Keyword / address / date / mailbox / tag search. Newest first. */
  searchEmails(filter: AgentEmailFilter): Promise<AgentEmailSearchResult>;
  /** All emails of a thread, oldest first. Unknown thread id returns an empty list. */
  getThread(threadId: string): Promise<ClassificationEmail[]>;
  /** Create a draft in the Drafts mailbox only (with $draft). Server threads it from In-Reply-To/References. */
  createDraft(input: CreateDraftInput): Promise<CreateDraftResult>;

  // ---- destructive single-email operation (Trash only, enforced by the agent) ----
  deleteEmail(emailId: string): Promise<void>;

  // ---- folders ----
  renameMailbox(mailboxId: string, name: string): Promise<Mailbox>;
  /** Move a folder under a new parent; parentId null moves it to the top level. */
  moveMailbox(mailboxId: string, parentId: string | null): Promise<Mailbox>;
  /** Delete an empty folder. The agent refuses non-empty folders unless mail was moved first. */
  deleteMailbox(mailboxId: string): Promise<void>;

  // ---- capabilities, identities, sending ----
  capabilities(): Promise<AgentCapabilities>;
  listIdentities(): Promise<AgentIdentity[]>;
  /**
   * Create the message as a draft and submit it via the mail server's submission API
   * (JMAP EmailSubmission/set). The server moves it to Sent and marks it $submitted.
   * Nothing is sent over SMTP by this module itself.
   */
  submitEmail(input: AgentSubmitEmailInput): Promise<AgentSubmitEmailResult>;
  /**
   * Cancel a submission the server holds for a later sendAt (EmailSubmission undoStatus
   * "canceled") and put the email back in Drafts. Optional: only JMAP servers with delayed send.
   */
  cancelSubmission?(submissionId: string, emailId: string | null): Promise<void>;

  // ---- contacts ----
  /**
   * Resolve a name typed by the user to email addresses: JMAP Contacts when the server
   * has it, otherwise past correspondents from the mailbox.
   */
  resolveContact(name: string): Promise<AgentContactResolution>;

  // ---- calendar ----
  listCalendarEvents(range: AgentEventRange): Promise<AgentCalendarEvent[]>;
  createCalendarEvent(input: AgentCreateEventInput): Promise<AgentCalendarEvent>;
}

/** Convenience re-exports so tool modules only import from one place. */
export type { CreateEmailInput, Mailbox };
