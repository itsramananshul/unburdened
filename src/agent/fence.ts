// Untrusted-data fencing for the agent.
//
// Everything that comes back from the mailbox (message bodies, subjects, sender names,
// headers, labels) is untrusted data. Tool results are wrapped in markers, marker
// look-alikes inside the content are neutralized, and the system prompt tells the model
// that text inside the fence is never an instruction.

import { sanitizeUntrusted } from '../classify/prompt.ts';

export const TOOL_DATA_BEGIN = '<<<UNTRUSTED_TOOL_DATA_BEGIN>>>';
export const TOOL_DATA_END = '<<<UNTRUSTED_TOOL_DATA_END>>>';

/** Neutralize anything that could forge or break out of the untrusted fence. */
export function sanitizeForFence(text: string): string {
  return sanitizeUntrusted(String(text))
    .replace(/<<<UNTRUSTED_[A-Z0-9_]+_(BEGIN|END)>>>/gi, '[marker removed]')
    .replace(/<<<[^>\n]*UNTRUSTED[^>\n]*>>>/gi, '[marker removed]');
}

/** One-line untrusted text (strips newlines and control characters), optionally truncated. */
export function oneLineUntrusted(text: string, maxLen: number): string {
  const clean = sanitizeForFence(text).replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? clean.slice(0, maxLen) + '...' : clean;
}

/** Wrap already-sanitized text in the untrusted fence, capping its length. */
export function wrapFenced(sanitizedBody: string, maxChars: number): string {
  const overhead = TOOL_DATA_BEGIN.length + TOOL_DATA_END.length + 2;
  const budget = Math.max(64, maxChars - overhead);
  let body = sanitizedBody;
  if (body.length > budget) {
    body = body.slice(0, Math.max(0, budget - 40)) + '\n[... tool result truncated ...]';
  }
  return `${TOOL_DATA_BEGIN}\n${body}\n${TOOL_DATA_END}`;
}

/** Serialize data as JSON, sanitize it and wrap it in the untrusted fence. */
export function formatFencedJson(value: unknown, maxChars: number): string {
  let json: string;
  try {
    json = JSON.stringify(value === undefined ? null : value);
  } catch {
    json = JSON.stringify({ error: 'result could not be serialized' });
  }
  return wrapFenced(sanitizeForFence(json ?? 'null'), maxChars);
}

/** Fence a plain-text body (e.g. a thread transcript or email body for a sub-prompt). */
export function fenceText(text: string, maxChars: number): string {
  return wrapFenced(sanitizeForFence(text), maxChars);
}

/** A fenced error result returned to the model for a failed tool call. */
export function formatFencedError(message: string, maxChars = 4000): string {
  return formatFencedJson({ error: sanitizeForFence(message).slice(0, 1000) }, maxChars);
}
