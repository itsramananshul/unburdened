// Adds tags to the owner's Bulwark tag list, so a "$label:<id>" keyword the agent puts on mail
// shows up in Bulwark's sidebar and tag picker. Bulwark (bulwarkmail/webmail) keeps that list in
// its synced settings (`emailKeywords`), which live on the Bulwark server only when its settings
// sync is on (SETTINGS_SYNC_ENABLED). For a personal mailbox it does not list keywords it finds
// on mail by itself.
//
// Only ever adds a tag; never removes, renames or recolours one, and changes no other setting.
// The edited setting is stamped with the current time, so Bulwark's per-setting merge keeps it
// over an older copy in an open browser tab. Every failure is returned as a reason, never thrown:
// tagging the mail must not fail because Bulwark could not be updated.

export interface BulwarkTagSyncOptions {
  /** Bulwark's own address, e.g. https://webmail.example.com */
  url: string;
  /** The JMAP server address as Bulwark knows it (the account's settings are stored under it). */
  serverUrl: string;
  username: string;
  password: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export type BulwarkTagResult =
  | { status: 'added'; tags: string[] }
  | { status: 'already_there' }
  | { status: 'skipped'; reason: string };

export interface BulwarkTagSync {
  /** Make sure each tag id is in the Bulwark tag list. */
  ensureTags(ids: string[]): Promise<BulwarkTagResult>;
}

/** Bulwark's built-in tag list, used when the stored settings have none yet. */
export const BULWARK_DEFAULT_TAGS: ReadonlyArray<{ id: string; label: string; color: string }> = [
  { id: 'red', label: 'Red', color: 'red' },
  { id: 'orange', label: 'Orange', color: 'orange' },
  { id: 'yellow', label: 'Yellow', color: 'yellow' },
  { id: 'green', label: 'Green', color: 'green' },
  { id: 'blue', label: 'Blue', color: 'blue' },
  { id: 'purple', label: 'Purple', color: 'purple' },
  { id: 'pink', label: 'Pink', color: 'pink' },
];

const NEW_TAG_COLOR = 'gray';
const TIMEOUT_MS = 15_000;

/** "receipts" -> "Receipts", "work/needs-reply" -> "Needs reply". */
export function bulwarkTagLabel(id: string): string {
  const leaf = id.split('/').filter(Boolean).pop() ?? id;
  const words = leaf.replace(/[-_]+/g, ' ').trim();
  return words.length > 0 ? words[0].toUpperCase() + words.slice(1) : id;
}

/** Every id plus its parents ("a/b/c" -> "a", "a/b", "a/b/c"), parents first. */
function withParents(ids: string[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    const parts = id.split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join('/');
      if (!out.includes(p)) out.push(p);
    }
  }
  return out;
}

function cookieHeader(res: Response): string {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return raw
    .map((c) => c.split(';')[0].trim())
    .filter((c) => c.includes('=') && !c.endsWith('='))
    .join('; ');
}

async function errorText(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body?.error === 'string') return body.error.slice(0, 120);
  } catch {
    /* not JSON */
  }
  return `HTTP ${res.status}`;
}

export function createBulwarkTagSync(opts: BulwarkTagSyncOptions): BulwarkTagSync {
  const base = opts.url.replace(/\/+$/, '');
  const origin = new URL(base).origin;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => Date.now());
  let cookie: string | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const request = (path: string, init: RequestInit & { headers?: Record<string, string> }) =>
    fetchImpl(`${base}${path}`, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });

  async function signIn(): Promise<string | { reason: string }> {
    const res = await request('/api/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ serverUrl: opts.serverUrl, username: opts.username, password: opts.password, remember: false }),
    });
    if (!res.ok) return { reason: `Bulwark sign-in failed: ${await errorText(res)}` };
    const c = cookieHeader(res);
    if (!c) return { reason: 'Bulwark sign-in returned no session cookie' };
    return c;
  }

  async function loadSettings(c: string): Promise<{ settings: Record<string, unknown> | null } | { status: number; reason: string }> {
    const res = await request('/api/settings', {
      method: 'GET',
      headers: { Cookie: c, 'x-settings-username': opts.username, 'x-settings-server': opts.serverUrl },
    });
    if (!res.ok) return { status: res.status, reason: await errorText(res) };
    const body = (await res.json()) as { settings?: unknown };
    const s = body?.settings;
    return { settings: s && typeof s === 'object' && !Array.isArray(s) ? (s as Record<string, unknown>) : null };
  }

  async function run(ids: string[]): Promise<BulwarkTagResult> {
    const wanted = withParents(ids.map((i) => i.trim().toLowerCase()).filter((i) => i.length > 0));
    if (wanted.length === 0) return { status: 'already_there' };
    let loaded: Awaited<ReturnType<typeof loadSettings>> | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!cookie) {
        const signed = await signIn();
        if (typeof signed !== 'string') return { status: 'skipped', reason: signed.reason };
        cookie = signed;
      }
      loaded = await loadSettings(cookie);
      // A stale session gets one fresh sign-in.
      if ('status' in loaded && (loaded.status === 401 || loaded.status === 403) && attempt === 0) {
        cookie = null;
        continue;
      }
      break;
    }
    if (!loaded || 'status' in loaded) {
      const status = loaded && 'status' in loaded ? loaded.status : 0;
      if (status === 404) return { status: 'skipped', reason: 'settings sync is off in Bulwark (SETTINGS_SYNC_ENABLED)' };
      return { status: 'skipped', reason: `could not read Bulwark settings: ${loaded && 'reason' in loaded ? loaded.reason : 'unknown error'}` };
    }
    const settings = loaded.settings;
    if (!settings) {
      // Writing a blob now would stand in for settings the browser has not uploaded yet.
      return { status: 'skipped', reason: 'Bulwark has no saved settings for this account yet; open Bulwark once so it saves them' };
    }
    const current = Array.isArray(settings.emailKeywords)
      ? (settings.emailKeywords as unknown[]).filter((t): t is Record<string, unknown> => !!t && typeof t === 'object' && typeof (t as any).id === 'string')
      : BULWARK_DEFAULT_TAGS.map((t) => ({ ...t }));
    const have = new Set(current.map((t) => String(t.id).toLowerCase()));
    const added = wanted.filter((id) => !have.has(id));
    if (added.length === 0) return { status: 'already_there' };

    const stamps: Record<string, number> = {};
    const rawStamps = settings.settingsModifiedAt;
    if (rawStamps && typeof rawStamps === 'object' && !Array.isArray(rawStamps)) {
      for (const [k, v] of Object.entries(rawStamps as Record<string, unknown>)) if (typeof v === 'number' && v > 0) stamps[k] = v;
    }
    stamps.emailKeywords = Math.max(now(), (stamps.emailKeywords ?? 0) + 1);
    const explicit = Array.isArray(settings.explicitSettings) ? (settings.explicitSettings as unknown[]).filter((k) => typeof k === 'string') : [];
    const next = {
      ...settings,
      emailKeywords: [...current, ...added.map((id) => ({ id, label: bulwarkTagLabel(id), color: NEW_TAG_COLOR }))],
      settingsModifiedAt: stamps,
      explicitSettings: [...new Set([...explicit, 'emailKeywords'])],
    };
    const res = await request('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie! },
      body: JSON.stringify({ username: opts.username, serverUrl: opts.serverUrl, settings: next }),
    });
    if (!res.ok) return { status: 'skipped', reason: `could not save Bulwark settings: ${await errorText(res)}` };
    return { status: 'added', tags: added };
  }

  return {
    ensureTags(ids: string[]): Promise<BulwarkTagResult> {
      // One at a time, so two tag calls never read and write the settings over each other.
      const next = queue.then(() =>
        run(ids).catch((err: unknown) => ({
          status: 'skipped' as const,
          reason: `could not reach Bulwark: ${err instanceof Error && err.name === 'TimeoutError' ? 'timed out' : 'network error'}`,
        })),
      );
      queue = next;
      return next;
    },
  };
}
