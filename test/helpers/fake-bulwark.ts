// In-process stand-in for the two Bulwark webmail routes the tag sync uses, with Bulwark 1.26's
// rules: POST /api/auth/session checks the login and the Origin and sets session cookies;
// /api/settings needs those cookies plus the identity headers (GET) or body (POST), answers 404
// when settings sync is off, and a POST merges per setting by its `settingsModifiedAt` stamp, the
// newer stamp winning (lib/settings-sync-stamps.ts).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface FakeBulwarkOptions {
  username: string;
  password: string;
  serverUrl: string;
  syncEnabled?: boolean;
  settings?: Record<string, unknown> | null;
}

type Blob = Record<string, unknown>;

function stampsOf(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Blob)) if (typeof v === 'number' && v > 0) out[k] = v;
  }
  return out;
}

const UNSTAMPED = new Set(['settingsModifiedAt', 'explicitSettings', 'templates', 'deletedTemplateIds', 'templatesInMetadata', 'icalSubscriptions', 'deletedSubscriptionIds', 'pluginSync']);

/** Bulwark's mergeStoredSettingStamps, for blobs that carry stamps. */
export function mergeLikeBulwark(stored: Blob | null, incoming: Blob): Blob {
  if (!stored) return incoming;
  const pushed = Object.hasOwn(incoming, 'settingsModifiedAt') ? stampsOf(incoming.settingsModifiedAt) : null;
  const storedStamps = stampsOf(stored.settingsModifiedAt);
  const out: Blob = { ...incoming };
  const stamps: Record<string, number> = {};
  for (const key of Object.keys(incoming)) {
    if (UNSTAMPED.has(key)) continue;
    const storedAt = storedStamps[key] ?? 0;
    if (pushed === null) continue;
    const pushedAt = pushed[key] ?? 0;
    if (storedAt > pushedAt && Object.hasOwn(stored, key)) {
      out[key] = stored[key];
      stamps[key] = storedAt;
    } else if (pushedAt) {
      stamps[key] = pushedAt;
    }
  }
  if (Object.keys(stamps).length > 0) out.settingsModifiedAt = stamps;
  else delete out.settingsModifiedAt;
  return out;
}

export class FakeBulwark {
  readonly opts: FakeBulwarkOptions;
  settings: Blob | null;
  syncEnabled: boolean;
  signIns = 0;
  posts: Blob[] = [];
  private server: Server | null = null;
  private readonly cookie = 'bulwark_session=s3ss10n';
  url = '';

  constructor(opts: FakeBulwarkOptions) {
    this.opts = opts;
    this.settings = opts.settings === undefined ? null : opts.settings;
    this.syncEnabled = opts.syncEnabled ?? true;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => this.json(res, 500, { error: 'Internal server error' }));
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = this.server.address();
    this.url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  private json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): void {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  }

  private async body(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return null;
    }
  }

  private sameOrigin(req: IncomingMessage): boolean {
    return req.headers.origin === this.url;
  }

  private signedIn(req: IncomingMessage): boolean {
    return (req.headers.cookie ?? '').split(';').map((c) => c.trim()).includes(this.cookie);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0];
    if (path === '/api/auth/session' && req.method === 'POST') {
      if (!this.sameOrigin(req)) return this.json(res, 403, { error: 'Cross-origin request refused' });
      const b = await this.body(req);
      if (!b?.serverUrl || !b?.username || !b?.password) return this.json(res, 400, { error: 'Missing required fields' });
      if (b.username !== this.opts.username || b.password !== this.opts.password || b.serverUrl !== this.opts.serverUrl) {
        return this.json(res, 401, { error: 'invalid_credentials' });
      }
      this.signIns++;
      return this.json(res, 200, { ok: true }, { 'Set-Cookie': [`${this.cookie}; Path=/; HttpOnly; SameSite=Lax`, 'stalwart_ctx_0=ctx; Path=/; HttpOnly'] });
    }
    if (path === '/api/settings') {
      if (req.method === 'POST' && !this.sameOrigin(req)) return this.json(res, 403, { error: 'Cross-origin request refused' });
      if (!this.syncEnabled) return this.json(res, 404, { error: 'Settings sync is disabled' });
      if (req.method === 'GET') {
        const u = req.headers['x-settings-username'];
        const s = req.headers['x-settings-server'];
        if (!u || !s) return this.json(res, 400, { error: 'Missing identity headers' });
        if (!this.signedIn(req) || u !== this.opts.username || s !== this.opts.serverUrl) return this.json(res, 403, { error: 'Identity mismatch' });
        return this.json(res, 200, { settings: this.settings });
      }
      if (req.method === 'POST') {
        const b = await this.body(req);
        if (!b?.username || !b?.serverUrl || !b?.settings) return this.json(res, 400, { error: 'Missing required fields' });
        if (!this.signedIn(req) || b.username !== this.opts.username || b.serverUrl !== this.opts.serverUrl) return this.json(res, 403, { error: 'Identity mismatch' });
        this.posts.push(b.settings);
        this.settings = mergeLikeBulwark(this.settings, b.settings);
        return this.json(res, 200, { ok: true });
      }
    }
    return this.json(res, 404, { error: 'Not found' });
  }
}
