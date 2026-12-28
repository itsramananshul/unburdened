// Deterministic rule matchers. Rules run before the model and always override it.

import type { RuleConfig, StringMatcher } from '../config.ts';
import { formatAddress, type ClassificationEmail } from '../mail/email.ts';

export function matchesText(value: string, matcher: StringMatcher): boolean {
  if (typeof matcher === 'string') return value.toLowerCase().includes(matcher.toLowerCase());
  if ('contains' in matcher) return value.toLowerCase().includes(matcher.contains.toLowerCase());
  if ('equals' in matcher) return value.trim().toLowerCase() === matcher.equals.trim().toLowerCase();
  try {
    return new RegExp(matcher.regex, matcher.flags ?? 'i').test(value);
  } catch {
    return false;
  }
}

function fieldValue(email: ClassificationEmail, field: 'from' | 'to' | 'subject' | 'listId'): string | null {
  switch (field) {
    case 'from':
      return email.from.map(formatAddress).join(', ');
    case 'to':
      return email.to.map(formatAddress).join(', ');
    case 'subject':
      return email.subject;
    case 'listId':
      return email.headers['list-id'] ?? null;
  }
}

export interface RuleMatch {
  ruleId: string;
  labels: string[];
  note?: string;
}

/** Evaluate all rules in config order. A rule matches when every matcher in it matches. */
export function evaluateRules(rules: RuleConfig[], email: ClassificationEmail): RuleMatch[] {
  const matched: RuleMatch[] = [];
  for (const rule of rules) {
    let ok = true;
    for (const field of ['from', 'to', 'subject', 'listId'] as const) {
      const matcher = rule.match[field];
      if (matcher === undefined) continue;
      const value = fieldValue(email, field);
      if (value === null || !matchesText(value, matcher)) {
        ok = false;
        break;
      }
    }
    if (ok && rule.match.header) {
      const headers = Array.isArray(rule.match.header) ? rule.match.header : [rule.match.header];
      for (const h of headers) {
        const value = email.headers[h.name.toLowerCase()];
        if (value === undefined || !matchesText(value, h.value)) {
          ok = false;
          break;
        }
      }
    }
    if (ok) matched.push({ ruleId: rule.id, labels: [...rule.labels], ...(rule.note ? { note: rule.note } : {}) });
  }
  return matched;
}
