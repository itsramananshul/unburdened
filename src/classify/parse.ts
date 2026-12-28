// Strict validation of model output. Model output is untrusted: anything that is not
// exactly the requested JSON shape is rejected as a whole.

export interface ModelSuggestion {
  label: string;
  confidence: number;
  reason?: string;
}

export type ParseResult = { ok: true; suggestions: ModelSuggestion[] } | { ok: false; error: string };

const MAX_SUGGESTIONS = 50;

export function parseModelOutput(raw: string): ParseResult {
  if (typeof raw !== 'string') return { ok: false, error: 'output is not a string' };
  const text = raw.trim();
  if (text.length === 0) return { ok: false, error: 'output is empty' };
  if (!text.startsWith('{') || !text.endsWith('}')) {
    return { ok: false, error: 'output is not a bare JSON object' };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: 'output is not valid JSON' };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { ok: false, error: 'output must be a JSON object' };
  }
  const obj = data as Record<string, unknown>;
  if (!Array.isArray(obj.labels)) return { ok: false, error: 'missing "labels" array' };
  if (obj.labels.length > MAX_SUGGESTIONS) return { ok: false, error: 'too many label suggestions' };
  const suggestions: ModelSuggestion[] = [];
  for (let i = 0; i < obj.labels.length; i++) {
    const item = obj.labels[i];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, error: `labels[${i}] is not an object` };
    }
    const o = item as Record<string, unknown>;
    if (typeof o.label !== 'string' || o.label.trim().length === 0 || o.label.length > 200) {
      return { ok: false, error: `labels[${i}].label must be a non-empty string` };
    }
    if (typeof o.confidence !== 'number' || !Number.isFinite(o.confidence) || o.confidence < 0 || o.confidence > 1) {
      return { ok: false, error: `labels[${i}].confidence must be a number between 0 and 1` };
    }
    let reason: string | undefined;
    if (o.reason !== undefined) {
      if (typeof o.reason !== 'string') return { ok: false, error: `labels[${i}].reason must be a string` };
      reason = o.reason.replace(/\s+/g, ' ').trim().slice(0, 300);
    }
    suggestions.push({ label: o.label.trim(), confidence: o.confidence, ...(reason ? { reason } : {}) });
  }
  return { ok: true, suggestions };
}

export type PriorityParse = { ok: true; priority: 'important' | 'other'; confidence: number; reason: string } | { ok: false; error: string };

/** Strict parser for {"priority":"important"|"other","confidence":0..1,"reason":"..."}. */
export function parsePriorityOutput(raw: string): PriorityParse {
  const obj = parseBareObject(raw);
  if (!obj.ok) return obj;
  const o = obj.value;
  if (o.priority !== 'important' && o.priority !== 'other') return { ok: false, error: 'priority must be "important" or "other"' };
  if (typeof o.confidence !== 'number' || !Number.isFinite(o.confidence) || o.confidence < 0 || o.confidence > 1) {
    return { ok: false, error: 'confidence must be a number between 0 and 1' };
  }
  if (typeof o.reason !== 'string' || o.reason.trim().length === 0 || o.reason.length > 300) {
    return { ok: false, error: 'reason must be a short non-empty string' };
  }
  return { ok: true, priority: o.priority, confidence: o.confidence, reason: o.reason.replace(/\s+/g, ' ').trim().slice(0, 200) };
}

export type FollowUpParse = { ok: true; asks: boolean; confidence: number; reason: string } | { ok: false; error: string };

/** Strict parser for {"asks":true|false,"confidence":0..1,"reason":"..."}. */
export function parseFollowUpOutput(raw: string): FollowUpParse {
  const obj = parseBareObject(raw);
  if (!obj.ok) return obj;
  const o = obj.value;
  if (typeof o.asks !== 'boolean') return { ok: false, error: 'asks must be a boolean' };
  if (typeof o.confidence !== 'number' || !Number.isFinite(o.confidence) || o.confidence < 0 || o.confidence > 1) {
    return { ok: false, error: 'confidence must be a number between 0 and 1' };
  }
  if (typeof o.reason !== 'string' || o.reason.trim().length === 0 || o.reason.length > 300) {
    return { ok: false, error: 'reason must be a short non-empty string' };
  }
  return { ok: true, asks: o.asks, confidence: o.confidence, reason: o.reason.replace(/\s+/g, ' ').trim().slice(0, 200) };
}

export type BriefingParse = { ok: true; summary: string } | { ok: false; error: string };

/** Strict parser for {"summary":"..."}. */
export function parseBriefingOutput(raw: string): BriefingParse {
  const obj = parseBareObject(raw);
  if (!obj.ok) return obj;
  const s = obj.value.summary;
  if (typeof s !== 'string' || s.trim().length === 0) return { ok: false, error: 'summary must be a non-empty string' };
  return { ok: true, summary: s.replace(/\r\n?/g, '\n').trim().slice(0, 6000) };
}

export type SummaryParse = { ok: true; summary: string } | { ok: false; error: string };

/** Strict parser for {"summary":"..."} written for one email. */
export function parseSummaryOutput(raw: string): SummaryParse {
  const obj = parseBareObject(raw);
  if (!obj.ok) return obj;
  const s = obj.value.summary;
  if (typeof s !== 'string' || s.trim().length === 0) return { ok: false, error: 'summary must be a non-empty string' };
  return { ok: true, summary: s.slice(0, 2000) };
}

export type DraftParse = { ok: true; body: string } | { ok: false; error: string };

/** Strict parser for {"body":"..."}: the reply text only, nothing else is read. */
export function parseDraftOutput(raw: string): DraftParse {
  const obj = parseBareObject(raw);
  if (!obj.ok) return obj;
  const b = obj.value.body;
  if (typeof b !== 'string' || b.trim().length === 0) return { ok: false, error: 'body must be a non-empty string' };
  return { ok: true, body: b.replace(/\r\n?/g, '\n').slice(0, 20000) };
}

function parseBareObject(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'output is not a string' };
  const text = raw.trim();
  if (text.length === 0) return { ok: false, error: 'output is empty' };
  if (!text.startsWith('{') || !text.endsWith('}')) return { ok: false, error: 'output is not a bare JSON object' };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: 'output is not valid JSON' };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { ok: false, error: 'output must be a JSON object' };
  return { ok: true, value: data as Record<string, unknown> };
}
