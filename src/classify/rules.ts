// Deterministic rule matchers. Rules run before the model and always override it.

import type { RuleConfig, RuleMatchConfig, StringMatcher } from '../config.ts';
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

function fieldValue(email: ClassificationEmail, field: 'from' | 'to' | 'subject' | 'listId' | 'body'): string | null {
  switch (field) {
    case 'from':
      return email.from.map(formatAddress).join(', ');
    case 'to':
      return email.to.map(formatAddress).join(', ');
    case 'subject':
      return email.subject;
    case 'listId':
      return email.headers['list-id'] ?? null;
    case 'body':
      return email.textBody ?? null;
  }
}

/** True when every matcher in the rule match matches the email (body is only used when configured). */
export function matchesRuleMatch(match: RuleMatchConfig, email: ClassificationEmail): boolean {
  for (const field of ['from', 'to', 'subject', 'listId', 'body'] as const) {
    const matcher = match[field];
    if (matcher === undefined) continue;
    const value = fieldValue(email, field);
    if (value === null || !matchesText(value, matcher)) return false;
  }
  if (match.header) {
    const headers = Array.isArray(match.header) ? match.header : [match.header];
    for (const h of headers) {
      const value = email.headers[h.name.toLowerCase()];
      if (value === undefined || !matchesText(value, h.value)) return false;
    }
  }
  return true;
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
    if (!matchesRuleMatch(rule.match, email)) continue;
    matched.push({ ruleId: rule.id, labels: [...rule.labels], ...(rule.note ? { note: rule.note } : {}) });
  }
  return matched;
}
