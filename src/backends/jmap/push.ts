// JMAP push via the session's EventSource endpoint (RFC 8620 section 7.3),
// with reconnect and exponential backoff. The worker additionally reconciles
// periodically in case push events are missed for any reason.

import type { JmapClient } from './client.ts';

export interface PushStateChange {
  '@type'?: string;
  changed: Record<string, Record<string, string>>;
}

export interface PushListenerOptions {
  onStateChange: (event: PushStateChange) => void;
  onStatus?: (status: { connected: boolean; error?: string }) => void;
  minDelayMs?: number;
  maxDelayMs?: number;
  pingSeconds?: number;
  types?: string[];
}

interface SseEvent {
  event: string;
  data: string;
}

export async function* readSseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName = '';
  let dataLines: string[] = [];
  // Avoid pathological memory growth on garbage streams.
  const MAX_BUFFER = 256 * 1024;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_BUFFER) {
        buffer = buffer.slice(buffer.length - 4096);
      }
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          if (dataLines.length > 0 || eventName !== '') {
            yield { event: eventName || 'message', data: dataLines.join('\n') };
          }
          eventName = '';
          dataLines = [];
          continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let val = colon === -1 ? '' : line.slice(colon + 1);
        if (val.startsWith(' ')) val = val.slice(1);
        if (field === 'event') eventName = val;
        else if (field === 'data') dataLines.push(val);
        // 'id' and 'retry' are accepted but not needed here.
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class PushListener {
  private readonly client: JmapClient;
  private readonly opts: PushListenerOptions;
  private readonly minDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly pingSeconds: number;
  private abort: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private connected = false;
  private connectedWaiters: (() => void)[] = [];
  private reconnectCount = 0;

  constructor(client: JmapClient, opts: PushListenerOptions) {
    this.client = client;
    this.opts = opts;
    this.minDelayMs = opts.minDelayMs ?? 1000;
    this.maxDelayMs = opts.maxDelayMs ?? 30000;
    this.pingSeconds = opts.pingSeconds ?? 60;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get reconnects(): number {
    return this.reconnectCount;
  }

  start(): void {
    if (this.abort) return;
    this.abort = new AbortController();
    this.loopPromise = this.loop(this.abort.signal);
  }

  async stop(): Promise<void> {
    if (!this.abort) return;
    this.abort.abort();
    const p = this.loopPromise;
    this.abort = null;
    this.loopPromise = null;
    this.connected = false;
    if (p) await p.catch(() => undefined);
  }

  /** Resolves once the event stream is connected (or rejects after timeout). */
  waitUntilConnected(timeoutMs = 5000): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('push: timed out waiting for the event stream to connect')), timeoutMs);
      this.connectedWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private async loop(signal: AbortSignal): Promise<void> {
    let delay = this.minDelayMs;
    let first = true;
    while (!signal.aborted) {
      if (!first) this.reconnectCount++;
      first = false;
      let lastError: string | undefined;
      try {
        const res = await this.client.eventSourceRequest(
          this.opts.types ?? ['Email', 'Mailbox'],
          { pingSeconds: this.pingSeconds },
          signal,
        );
        if (!res.body) throw new Error('push: event source response has no body');
        this.connected = true;
        delay = this.minDelayMs;
        this.connectedWaiters.splice(0).forEach((w) => w());
        this.opts.onStatus?.({ connected: true });
        for await (const evt of readSseEvents(res.body)) {
          if (signal.aborted) break;
          if (evt.event === 'state') {
            try {
              const parsed = JSON.parse(evt.data) as PushStateChange;
              if (parsed && typeof parsed.changed === 'object' && parsed.changed !== null) {
                this.opts.onStateChange(parsed);
              }
            } catch {
              // Malformed push data is ignored; reconciliation is the fallback.
            }
          }
        }
      } catch (err) {
        if (signal.aborted) break;
        lastError = (err as Error).message;
      }
      if (signal.aborted) break;
      this.connected = false;
      this.opts.onStatus?.({ connected: false, ...(lastError ? { error: lastError } : {}) });
      await sleep(delay, signal);
      delay = Math.min(delay * 2, this.maxDelayMs);
    }
  }
}
