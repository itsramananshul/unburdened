// Shared worker context: config, mail backend (MailStore), store, model provider and
// mailbox manager, plus small helpers used by several worker modules.

import type { AppConfig, EnvMap } from '../config.ts';
import type { ClassifierProvider } from '../classify/provider.ts';
import type { MailStore } from '../backends/mail-store.ts';
import type { Store } from '../store/store.ts';
import { MailboxManager } from './mailboxes.ts';

export interface WorkerContext {
  config: AppConfig;
  /** The only way the worker talks to the mail server. */
  mail: MailStore;
  store: Store;
  provider: ClassifierProvider;
  mailboxes: MailboxManager;
  /** Environment map; secrets are read from the named env vars only when needed and never logged. */
  env: EnvMap;
  /** Line logger. Callers must never pass secrets or email bodies. */
  log: (line: string) => void;
  /** Injectable clock (ms since epoch) for tests. */
  now: () => number;
  /** Injectable sleep for tests. */
  sleep: (ms: number) => Promise<void>;
  /** Fetch implementation used by the notification webhook (injectable for tests). */
  fetch: typeof fetch;
  /**
   * The held-send queue of the agent runtime, for approved workflow forwards and replies.
   * Absent (or returning null) when no runtime runs; send steps are then not run.
   */
  sends?: () => WorkflowSender | null;
}

/** A queued workflow send, as the agent runtime reports it. */
export interface WorkflowSendRow {
  id: string;
  status: string;
  releaseAt: number;
}

/** What workflows need from the agent runtime: the same undo window and audit as every send. */
export interface WorkflowSender {
  enqueueWorkflowSend(input: {
    workflowId: number;
    emailId: string;
    kind: 'forward' | 'reply';
    payload: { to: string[]; subject: string; textBody: string; inReplyTo?: string[]; references?: string[] };
  }): Promise<{ send: WorkflowSendRow; mode: string }>;
  cancelSend(sendId: string): Promise<{ send: WorkflowSendRow }>;
  getSend(sendId: string): WorkflowSendRow;
}

export function createWorkerContext(input: {
  config: AppConfig;
  mail: MailStore;
  store: Store;
  provider: ClassifierProvider;
  env?: EnvMap;
  log?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetch?: typeof fetch;
}): WorkerContext {
  return {
    config: input.config,
    mail: input.mail,
    store: input.store,
    provider: input.provider,
    mailboxes: new MailboxManager(input.mail, input.store, input.config),
    env: input.env ?? {},
    log: input.log ?? (() => {}),
    now: input.now ?? (() => Date.now()),
    sleep: input.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    fetch: input.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args)),
  };
}

/** Header names that the configured rules need, in addition to the always-fetched base headers. */
export function ruleHeaderNames(config: AppConfig): string[] {
  const names = new Set<string>();
  for (const rule of config.rules) {
    for (const h of rule.match.header ?? []) names.add(h.name);
  }
  for (const rule of config.priority.rules) {
    for (const h of rule.match.header ?? []) names.add(h.name);
  }
  for (const rule of config.followUps.rules) {
    for (const h of rule.match.header ?? []) names.add(h.name);
  }
  return [...names];
}

export function chunked<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
