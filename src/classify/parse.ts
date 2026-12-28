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
