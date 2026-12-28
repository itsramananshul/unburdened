// Deterministic fake provider for tests. It never touches the network.
// Rules match case-insensitive substrings of the email's from/subject/body.

import type { FakeFollowUpRuleConfig, FakePriorityRuleConfig, FakeRuleConfig } from '../config.ts';
import { formatAddress } from '../mail/email.ts';
import { ProviderError, type ClassifierProvider, type ClassifyRequest, type ClassifyResponse } from './provider.ts';

export interface FakeProviderOptions {
  rules: FakeRuleConfig[];
  priorityRules?: FakePriorityRuleConfig[];
  followUpRules?: FakeFollowUpRuleConfig[];
  briefing?: string;
  model?: string;
  /** Throw ProviderError this many times before succeeding (retry tests). */
  failTimes?: number;
  /** Return this raw text instead of the rule-based JSON (invalid-output tests). */
  rawResponse?: string | ((req: ClassifyRequest) => string);
}

function matchesWhen(when: { from?: string; subject?: string; body?: string } | undefined, req: ClassifyRequest): boolean {
  const w = when ?? {};
  const from = req.email.from.map(formatAddress).join(', ').toLowerCase();
  const subject = req.email.subject.toLowerCase();
  const body = req.email.textBody.toLowerCase();
  if (w.from !== undefined && !from.includes(w.from.toLowerCase())) return false;
  if (w.subject !== undefined && !subject.includes(w.subject.toLowerCase())) return false;
  if (w.body !== undefined && !body.includes(w.body.toLowerCase())) return false;
  return true;
}

export class FakeProvider implements ClassifierProvider {
  readonly name = 'fake';
  readonly model: string;
  readonly requests: ClassifyRequest[] = [];
  private readonly rules: FakeRuleConfig[];
  private readonly priorityRules: FakePriorityRuleConfig[];
  private readonly followUpRules: FakeFollowUpRuleConfig[];
  private readonly briefing: string;
  private readonly rawResponse: string | ((req: ClassifyRequest) => string) | undefined;
  private failuresLeft: number;

  constructor(opts: FakeProviderOptions) {
    this.rules = opts.rules;
    this.priorityRules = opts.priorityRules ?? [];
    this.followUpRules = opts.followUpRules ?? [];
    this.briefing = opts.briefing ?? 'Daily summary of recent mail.';
    this.model = opts.model ?? 'fake-model';
    this.failuresLeft = opts.failTimes ?? 0;
    this.rawResponse = opts.rawResponse;
  }

  async classify(req: ClassifyRequest): Promise<ClassifyResponse> {
    this.requests.push(req);
    if (this.failuresLeft > 0) {
      this.failuresLeft--;
      throw new ProviderError('fake provider: simulated failure');
    }
    if (this.rawResponse !== undefined) {
      const raw = typeof this.rawResponse === 'function' ? this.rawResponse(req) : this.rawResponse;
      return { raw, model: this.model, provider: this.name };
    }
    const task = req.task ?? 'labels';
    let raw: string;
    if (task === 'priority') {
      const hit = this.priorityRules.find((r) => matchesWhen(r.when, req));
      raw = JSON.stringify(
        hit
          ? { priority: hit.priority, confidence: hit.confidence, reason: hit.reason ?? 'matched fake priority rule' }
          : { priority: 'other', confidence: 0.6, reason: 'no fake priority rule matched' },
      );
    } else if (task === 'followup') {
      const hit = this.followUpRules.find((r) => matchesWhen(r.when, req));
      raw = JSON.stringify(
        hit
          ? { asks: hit.asks, confidence: hit.confidence, reason: hit.reason ?? 'matched fake follow-up rule' }
          : { asks: false, confidence: 0.6, reason: 'no fake follow-up rule matched' },
      );
    } else if (task === 'briefing') {
      raw = JSON.stringify({ summary: this.briefing });
    } else if (task === 'summary') {
      raw = JSON.stringify({ summary: `About: ${req.email.subject || 'no subject'}` });
    } else if (task === 'draft') {
      raw = JSON.stringify({ body: `Thanks for your email about "${req.email.subject || 'this'}". I will get back to you soon.` });
    } else {
      const suggestions = new Map<string, { label: string; confidence: number; reason?: string }>();
      for (const rule of this.rules) {
        if (!matchesWhen(rule.when, req)) continue;
        for (const l of rule.labels) {
          const prev = suggestions.get(l.label);
          if (!prev || l.confidence > prev.confidence) {
            suggestions.set(l.label, { label: l.label, confidence: l.confidence, ...(l.reason ? { reason: l.reason } : {}) });
          }
        }
      }
      raw = JSON.stringify({ labels: [...suggestions.values()] });
    }
    return { raw, model: this.model, provider: this.name };
  }
}
