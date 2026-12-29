// The "inbox" section of the config file: settings for the web inbox in the dashboard.
//
// Everything here is optional. Defaults: automatic split tabs, a 10 second undo-send window,
// no signature, read receipts off and the tracking pixel off. The tracking pixel can only be
// switched on together with a public https address of this server, because the pixel has to
// be fetched by the recipient's mail program.

import { defaultCalendarConfig, parseCalendarConfig, type CalendarConfig } from '../calendar/config.ts';

export type InboxTabType = 'important' | 'other' | 'folder' | 'label';

export interface InboxSplitTab {
  /** Stable id used in the URL, e.g. "important" or "folder-github". */
  id: string;
  name: string;
  type: InboxTabType;
  /** For type "folder": the folder path, e.g. ["GitHub"]. */
  folder?: string[];
  /** For type "label": a configured label id or a tag id such as "work/clients". */
  label?: string;
}

export interface InboxTrackingConfig {
  enabled: boolean;
  /** Public https address of this dashboard, e.g. https://mail.example.com (no trailing slash). */
  publicBaseUrl: string;
}

export interface InboxConfig {
  /** null: automatic tabs (Important and Other when priority is on, plus every "copy" filing folder). */
  splitTabs: InboxSplitTab[] | null;
  /** Seconds a sent message waits before it really goes out (0 sends at once). */
  undoSendSeconds: number;
  /** Plain-text signature added below new messages and replies; empty for none. */
  signature: string;
  /** Ask for a read receipt (MDN) on new messages by default. */
  readReceipts: boolean;
  tracking: InboxTrackingConfig;
  /** How often the inbox checks for new mail when push is not available. */
  pollSeconds: number;
  ai: InboxAiConfig;
  /** Working hours and meeting links for the calendar. */
  calendar: CalendarConfig;
}

/** The AI helpers in the inbox. They all use the agent's configured model. */
export interface InboxAiConfig {
  /** Extra instructions for Write with AI, on top of the style learned from sent mail. */
  customInstructions: string;
  /** Ghost-text suggestions while typing in compose. Off by default. */
  autocomplete: boolean;
  /**
   * Model name for the endpoint's OpenAI-compatible /audio/transcriptions (e.g. "whisper-1").
   * Empty: Write with Voice uses the browser's own speech recognition, where there is one.
   */
  transcriptionModel: string;
}

export const INBOX_MAX_AI_INSTRUCTIONS = 2000;

export const INBOX_DEFAULT_UNDO_SEND_SECONDS = 10;
export const INBOX_MAX_UNDO_SEND_SECONDS = 120;
export const INBOX_MAX_SIGNATURE = 2000;

export function defaultInboxConfig(): InboxConfig {
  return {
    splitTabs: null,
    undoSendSeconds: INBOX_DEFAULT_UNDO_SEND_SECONDS,
    signature: '',
    readReceipts: false,
    tracking: { enabled: false, publicBaseUrl: '' },
    pollSeconds: 20,
    ai: { customInstructions: '', autocomplete: false, transcriptionModel: '' },
    calendar: defaultCalendarConfig(),
  };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const TAB_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const LABEL_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Validate the raw `inbox` section; pushes messages into `errors`/`warnings` and returns the resolved config. */
export function parseInboxConfig(raw: unknown, errors: string[], warnings: string[]): InboxConfig {
  const cfg = defaultInboxConfig();
  if (raw === undefined || raw === null) return cfg;
  if (!isObj(raw)) {
    errors.push('inbox must be an object');
    return cfg;
  }
  for (const k of Object.keys(raw)) {
    if (!['splitTabs', 'undoSendSeconds', 'signature', 'readReceipts', 'tracking', 'pollSeconds', 'ai', 'calendar'].includes(k)) warnings.push(`unknown key inbox.${k} ignored`);
  }

  if (raw.splitTabs !== undefined && raw.splitTabs !== null && raw.splitTabs !== 'auto') {
    if (!Array.isArray(raw.splitTabs)) {
      errors.push('inbox.splitTabs must be "auto" or a list of tabs');
    } else if (raw.splitTabs.length > 12) {
      errors.push('inbox.splitTabs can have at most 12 tabs');
    } else {
      const tabs: InboxSplitTab[] = [];
      const seen = new Set<string>();
      raw.splitTabs.forEach((t, i) => {
        const w = `inbox.splitTabs[${i}]`;
        if (!isObj(t)) {
          errors.push(`${w} must be an object`);
          return;
        }
        const type = t.type;
        if (type !== 'important' && type !== 'other' && type !== 'folder' && type !== 'label') {
          errors.push(`${w}.type must be one of important, other, folder, label`);
          return;
        }
        const name = typeof t.name === 'string' ? t.name.trim() : '';
        if (!name || name.length > 40 || CONTROL_RE.test(name)) {
          errors.push(`${w}.name must be a short name (1-40 characters)`);
          return;
        }
        let id = typeof t.id === 'string' ? t.id.trim() : '';
        const tab: InboxSplitTab = { id, name, type };
        if (type === 'folder') {
          const folder = Array.isArray(t.folder) ? t.folder : typeof t.folder === 'string' ? t.folder.split('/') : null;
          const parts = (folder ?? []).map((p) => (typeof p === 'string' ? p.trim() : '')).filter((p) => p.length > 0);
          if (parts.length === 0 || parts.some((p) => p.length > 128 || CONTROL_RE.test(p) || p === '.' || p === '..')) {
            errors.push(`${w}.folder must be a folder path like ["GitHub"]`);
            return;
          }
          tab.folder = parts;
        }
        if (type === 'label') {
          const label = typeof t.label === 'string' ? t.label.trim().toLowerCase() : '';
          if (!LABEL_ID_RE.test(label) || label.length > 100) {
            errors.push(`${w}.label must be a label or tag id like "newsletters" or "work/clients"`);
            return;
          }
          tab.label = label;
        }
        if (!id) id = type === 'folder' ? `folder-${slugify(tab.folder!.join('-'))}` : type === 'label' ? `label-${slugify(tab.label!)}` : type;
        if (!TAB_ID_RE.test(id)) {
          errors.push(`${w}.id must be lowercase letters, digits, "-" or "_"`);
          return;
        }
        if (seen.has(id)) {
          errors.push(`${w}.id "${id}" is used twice`);
          return;
        }
        seen.add(id);
        tab.id = id;
        tabs.push(tab);
      });
      if (tabs.filter((t) => t.type === 'other').length > 1) errors.push('inbox.splitTabs can have only one "other" tab');
      if (tabs.filter((t) => t.type === 'important').length > 1) errors.push('inbox.splitTabs can have only one "important" tab');
      cfg.splitTabs = tabs;
    }
  }

  if (raw.undoSendSeconds !== undefined) {
    const v = raw.undoSendSeconds;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > INBOX_MAX_UNDO_SEND_SECONDS) {
      errors.push(`inbox.undoSendSeconds must be a whole number between 0 and ${INBOX_MAX_UNDO_SEND_SECONDS}`);
    } else {
      cfg.undoSendSeconds = v;
    }
  }

  if (raw.signature !== undefined) {
    if (typeof raw.signature !== 'string') errors.push('inbox.signature must be text');
    else if (raw.signature.length > INBOX_MAX_SIGNATURE) errors.push(`inbox.signature is too long (max ${INBOX_MAX_SIGNATURE} characters)`);
    else cfg.signature = raw.signature.replace(/\r\n/g, '\n');
  }

  if (raw.readReceipts !== undefined) {
    if (typeof raw.readReceipts !== 'boolean') errors.push('inbox.readReceipts must be true or false');
    else cfg.readReceipts = raw.readReceipts;
  }

  if (raw.pollSeconds !== undefined) {
    const v = raw.pollSeconds;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 5 || v > 600) errors.push('inbox.pollSeconds must be a whole number between 5 and 600');
    else cfg.pollSeconds = v;
  }

  if (raw.tracking !== undefined) {
    const t = raw.tracking;
    if (!isObj(t)) {
      errors.push('inbox.tracking must be an object');
    } else {
      for (const k of Object.keys(t)) if (!['enabled', 'publicBaseUrl'].includes(k)) warnings.push(`unknown key inbox.tracking.${k} ignored`);
      if (t.enabled !== undefined && typeof t.enabled !== 'boolean') errors.push('inbox.tracking.enabled must be true or false');
      const enabled = t.enabled === true;
      let base = '';
      if (t.publicBaseUrl !== undefined && t.publicBaseUrl !== '') {
        if (typeof t.publicBaseUrl !== 'string') {
          errors.push('inbox.tracking.publicBaseUrl must be a URL');
        } else {
          try {
            const u = new URL(t.publicBaseUrl.trim());
            if (u.protocol !== 'https:') errors.push('inbox.tracking.publicBaseUrl must start with https://');
            else if (u.username || u.password || u.search || u.hash) errors.push('inbox.tracking.publicBaseUrl must be a plain address without login, query or #');
            else base = u.toString().replace(/\/+$/, '');
          } catch {
            errors.push('inbox.tracking.publicBaseUrl must be a valid URL');
          }
        }
      }
      if (enabled && !base) errors.push('inbox.tracking.publicBaseUrl is required to switch the tracking pixel on');
      cfg.tracking = { enabled: enabled && base !== '', publicBaseUrl: base };
    }
  }
  if (raw.ai !== undefined && raw.ai !== null) {
    const a = raw.ai;
    if (!isObj(a)) {
      errors.push('inbox.ai must be an object');
    } else {
      for (const k of Object.keys(a)) if (!['customInstructions', 'autocomplete', 'transcriptionModel'].includes(k)) warnings.push(`unknown key inbox.ai.${k} ignored`);
      if (a.customInstructions !== undefined) {
        if (typeof a.customInstructions !== 'string') errors.push('inbox.ai.customInstructions must be text');
        else if (a.customInstructions.length > INBOX_MAX_AI_INSTRUCTIONS) errors.push(`inbox.ai.customInstructions is too long (max ${INBOX_MAX_AI_INSTRUCTIONS} characters)`);
        else cfg.ai.customInstructions = a.customInstructions.replace(/\r\n/g, '\n');
      }
      if (a.autocomplete !== undefined) {
        if (typeof a.autocomplete !== 'boolean') errors.push('inbox.ai.autocomplete must be true or false');
        else cfg.ai.autocomplete = a.autocomplete;
      }
      if (a.transcriptionModel !== undefined) {
        const m = typeof a.transcriptionModel === 'string' ? a.transcriptionModel.trim() : null;
        if (m === null || m.length > 100 || CONTROL_RE.test(m) || /\s/.test(m)) errors.push('inbox.ai.transcriptionModel must be a model name like "whisper-1", or empty');
        else cfg.ai.transcriptionModel = m;
      }
    }
  }
  cfg.calendar = parseCalendarConfig(raw.calendar, errors, warnings);
  return cfg;
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30) || 'x';
}
