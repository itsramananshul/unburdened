// Change notifications: IDLE on the inbox over its own connection, plus periodic polling
// of the other mailboxes (IMAP can only IDLE on one selected mailbox).

import type { ImapFlow } from 'imapflow';
import type { MailWatcher, MailWatchOptions } from '../mail-store.ts';
import { newClient, type ImapConnectionOptions } from './connection.ts';

export interface ImapWatchSettings {
  connection: ImapConnectionOptions;
  pollIntervalMs: number;
  reconnectMinMs: number;
  reconnectMaxMs: number;
  /** A string that changes when any mailbox changes, or null when that cannot be told. */
  signature: () => Promise<string | null>;
}

export class ImapWatcher implements MailWatcher {
  private readonly settings: ImapWatchSettings;
  private readonly options: MailWatchOptions;
  private stopped = true;
  private connected = false;
  private waiters: (() => void)[] = [];
  private client: ImapFlow | null = null;
  private loopPromise: Promise<void> | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private polling: Promise<void> | null = null;
  private lastSignature: string | null = null;
  private wake: (() => void) | null = null;

  constructor(settings: ImapWatchSettings, options: MailWatchOptions) {
    this.settings = settings;
    this.options = options;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.loopPromise = this.loop();
    this.schedulePoll();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.connected = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.wake?.();
    this.client?.close();
    await this.loopPromise;
    await this.polling;
  }

  waitUntilConnected(timeoutMs = 5000): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('IMAP watch: timed out waiting to connect')), timeoutMs);
      this.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private changed(): void {
    if (!this.stopped) this.options.onChange();
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private async loop(): Promise<void> {
    let delay = this.settings.reconnectMinMs;
    while (!this.stopped) {
      let error: string | undefined;
      const client = newClient(this.settings.connection, { maxIdleTime: 4 * 60 * 1000, socketTimeout: 5 * 60 * 1000 });
      this.client = client;
      const closed = new Promise<void>((resolve) => client.once('close', () => resolve()));
      try {
        await client.connect();
        await client.mailboxOpen('INBOX', { readOnly: true });
        for (const event of ['exists', 'expunge', 'flags'] as const) client.on(event, () => this.changed());
        if (this.stopped) break;
        this.connected = true;
        delay = this.settings.reconnectMinMs;
        this.waiters.splice(0).forEach((w) => w());
        this.options.onStatus?.({ connected: true });
        if (client.capabilities.has('IDLE')) {
          while (client.usable && !this.stopped) {
            const started = Date.now();
            await client.idle();
            // A server that refuses IDLE returns at once; do not spin on it.
            if (client.usable && !this.stopped && Date.now() - started < 1000) await this.pause(1000);
          }
        }
        // Without IDLE the connection only reports liveness; polling covers the inbox too.
        await closed;
      } catch (err) {
        error = (err as Error).message;
      } finally {
        client.close();
      }
      if (this.stopped) break;
      this.connected = false;
      this.options.onStatus?.({ connected: false, ...(error ? { error } : {}) });
      await this.pause(delay);
      delay = Math.min(delay * 2, this.settings.reconnectMaxMs);
      // Anything may have changed while disconnected.
      this.changed();
    }
  }

  private schedulePoll(): void {
    this.pollTimer = setTimeout(() => {
      this.polling = this.poll().finally(() => {
        if (!this.stopped) this.schedulePoll();
      });
    }, this.settings.pollIntervalMs);
  }

  private async poll(): Promise<void> {
    try {
      const signature = await this.settings.signature();
      const same = signature !== null && signature === this.lastSignature;
      const first = this.lastSignature === null && signature !== null;
      this.lastSignature = signature;
      if (!same && !first) this.changed();
    } catch (err) {
      this.options.onStatus?.({ connected: this.connected, error: (err as Error).message });
    }
  }
}
