// Mailbox manager: creates the label mailboxes (e.g. AI/Career/Interviews) on demand,
// reuses existing ones by name, and caches the mailbox list in memory and in the store.
// It never deletes or renames a mailbox, and it only uses the MailStore interface.

import type { AppConfig } from '../config.ts';
import type { Mailbox, MailStore } from '../backends/mail-store.ts';
import type { MailboxRow, Store } from '../store/store.ts';

function toRow(m: Mailbox): MailboxRow {
  return {
    id: m.id,
    name: m.name,
    parentId: m.parentId,
    role: m.role,
    sortOrder: m.sortOrder,
  };
}

function findChild(mailboxes: Mailbox[], parentId: string | null, name: string): Mailbox | undefined {
  const lower = name.toLowerCase();
  return mailboxes.find(m => (m.parentId ?? null) === parentId && m.name.toLowerCase() === lower);
}

export function resolveMailboxPath(mailboxes: Mailbox[], path: string[]): string | null {
  let parentId: string | null = null;
  for (const segment of path) {
    const found = findChild(mailboxes, parentId, segment);
    if (!found) return null;
    parentId = found.id;
  }
  return parentId;
}

export class MailboxManager {
  private readonly mail: MailStore;
  private readonly store: Store;
  private readonly config: AppConfig;
  private cache: Mailbox[] | null = null;
  private state: string | null = null;

  constructor(mail: MailStore, store: Store, config: AppConfig) {
    this.mail = mail;
    this.store = store;
    this.config = config;
  }

  get lastState(): string | null {
    return this.state;
  }

  invalidate(): void {
    this.cache = null;
    this.state = null;
  }

  /** Reload the full mailbox list from the server and refresh the local cache. */
  async refresh(): Promise<{ state: string; mailboxes: Mailbox[] }> {
    const { state, mailboxes } = await this.mail.listMailboxes();
    const list = mailboxes.map((m) => ({ ...m }));
    this.cache = list;
    this.state = state;
    this.store.replaceMailboxes(list.map(toRow));
    return { state, mailboxes: list };
  }

  private async ensureLoaded(): Promise<Mailbox[]> {
    if (!this.cache) await this.refresh();
    return this.cache ?? [];
  }

  /** Resolve an existing path without creating anything. */
  async findPath(path: string[]): Promise<string | null> {
    return resolveMailboxPath(await this.ensureLoaded(), path);
  }

  /**
   * Ensure every segment of the path exists ('AI' -> 'Career' -> 'Interviews') and return
   * the id of the last one. Missing mailboxes are created; existing ones are reused.
   */
  async ensurePath(path: string[]): Promise<string> {
    if (path.length === 0) throw new Error('mailbox path is empty');
    await this.ensureLoaded();
    let parentId: string | null = null;
    for (const segment of path) {
      let found: Mailbox | undefined = findChild(this.cache ?? [], parentId, segment);
      if (!found) {
        try {
          const created = await this.mail.createMailbox({ name: segment, parentId });
          found = { ...created, parentId, name: segment };
          if (!this.cache) this.cache = [];
          this.cache.push(found);
          this.store.upsertMailbox(toRow(found));
        } catch (err) {
          // Most likely created concurrently by another client: reload and look again.
          try {
            await this.refresh();
          } catch {
            /* keep the original error */
          }
          found = findChild(this.cache ?? [], parentId, segment);
          if (!found) throw err;
        }
      }
      parentId = found.id;
    }
    return parentId as string;
  }

  /** Current cached mailbox list (loaded from the server on first use). */
  async list(): Promise<Mailbox[]> {
    return [...(await this.ensureLoaded())];
  }

  /** Find a mailbox by its special-use role (e.g. "inbox", "archive", "sent"), or null. */
  async findByRole(role: string): Promise<Mailbox | null> {
    const list = await this.ensureLoaded();
    const lower = role.toLowerCase();
    return list.find((m) => typeof m.role === 'string' && m.role.toLowerCase() === lower) ?? null;
  }

  /**
   * Find the mailbox with the given role; when the server has none, reuse or create a
   * top-level mailbox with the fallback name. Never deletes or renames anything.
   */
  async ensureRole(role: string, fallbackName: string): Promise<string> {
    const byRole = await this.findByRole(role);
    if (byRole) return byRole.id;
    return this.ensurePath([fallbackName]);
  }

  /** Resolve a mailbox id to its full path of display names (for reports), or null. */
  async pathOf(mailboxId: string): Promise<string | null> {
    const list = await this.ensureLoaded();
    const byId = new Map(list.map((m) => [m.id, m]));
    const parts: string[] = [];
    let cur = byId.get(mailboxId);
    let guard = 0;
    while (cur && guard++ < 50) {
      parts.unshift(String(cur.name));
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return parts.length > 0 ? parts.join('/') : null;
  }
}
