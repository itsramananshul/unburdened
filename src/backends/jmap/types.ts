// JMAP (RFC 8620 / RFC 8621) types used by the client. Only the subset milestone 1 needs.

export const CORE_CAPABILITY = 'urn:ietf:params:jmap:core';
export const MAIL_CAPABILITY = 'urn:ietf:params:jmap:mail';

export interface JmapAccount {
  name: string;
  isPersonal?: boolean;
  isReadOnly?: boolean;
  accountCapabilities?: Record<string, unknown>;
}

export interface JmapSession {
  capabilities: Record<string, unknown>;
  accounts: Record<string, JmapAccount>;
  primaryAccounts: Record<string, string>;
  username?: string;
  apiUrl: string;
  downloadUrl?: string;
  uploadUrl?: string;
  eventSourceUrl?: string;
  state: string;
}

export interface JmapEmailAddress {
  name?: string | null;
  email?: string | null;
}

export interface JmapBodyPart {
  partId?: string | null;
  blobId?: string | null;
  size?: number;
  name?: string | null;
  type?: string;
  charset?: string | null;
  disposition?: string | null;
  [key: string]: unknown;
}

export interface JmapBodyValue {
  value: string;
  isEncodingProblem?: boolean;
  isTruncated?: boolean;
}

export interface JmapEmail {
  id: string;
  blobId?: string | null;
  threadId?: string;
  mailboxIds?: Record<string, boolean>;
  keywords?: Record<string, boolean>;
  size?: number;
  receivedAt?: string;
  sentAt?: string | null;
  messageId?: string[] | null;
  inReplyTo?: string[] | null;
  references?: string[] | null;
  from?: JmapEmailAddress[] | null;
  to?: JmapEmailAddress[] | null;
  cc?: JmapEmailAddress[] | null;
  bcc?: JmapEmailAddress[] | null;
  replyTo?: JmapEmailAddress[] | null;
  subject?: string | null;
  preview?: string;
  textBody?: JmapBodyPart[];
  htmlBody?: JmapBodyPart[];
  bodyValues?: Record<string, JmapBodyValue>;
  attachments?: JmapBodyPart[];
  hasAttachment?: boolean;
  headers?: string[];
  [property: string]: unknown;
}

export interface JmapMailbox {
  id: string;
  name: string;
  parentId: string | null;
  role: string | null;
  sortOrder?: number;
  totalEmails?: number;
  unreadEmails?: number;
  isSubscribed?: boolean;
  [key: string]: unknown;
}

export interface ChangesResult {
  oldState: string;
  newState: string;
  hasMoreChanges: boolean;
  created: string[];
  updated: string[];
  destroyed: string[];
}

export interface QueryResult {
  accountId: string;
  queryState: string;
  canCalculateChanges: boolean;
  position: number;
  ids: string[];
  total?: number;
  limit?: number;
}

export interface GetResult<T> {
  accountId?: string;
  state: string;
  list: T[];
  notFound?: string[];
}

export type JmapPatch = Record<string, unknown>;
