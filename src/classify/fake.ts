// Deterministic fake provider for tests. It never touches the network.
// Rules match case-insensitive substrings of the email's from/subject/body.

import type { FakeRuleConfig } from '../config.ts';
import { formatAddress } from '../mail/email.ts';
import { ProviderError, type ClassifierProvider, type ClassifyRequest, type ClassifyResponse } from './provider.ts';

export interface FakeProviderOptions {
  rules: FakeRuleConfig[];
  model?: string;
  /** Throw ProviderError this many times before succeeding (retry tests). */
  failTimes?: number;
  /** Return this raw text instead of the rule-based JSON (invalid-output tests). */
  rawResponse?: string | ((req: ClassifyRequest) => string);
}

export class FakeProvider implements ClassifierProvider {
  readonly name = 'fake';
  readonly model: string;
  readonly requests: ClassifyRequest[] = [];
  private readonly rules: FakeRuleConfig[];
  private readonly rawResponse: string | ((req: ClassifyRequest) => string) | undefined;
  private failuresLeft: number;

  constructor(opts: FakeProviderOptions) {
    this.rules = opts.rules;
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
    const from = req.email.from.map(formatAddress).join(', ').toLowerCase();
    const subject = req.email.subject.toLowerCase();
    const body = req.email.textBody.toLowerCase();
    const suggestions = new Map<string, { label: string; confidence: number; reason?: string }>();
    for (const rule of this.rules) {
      const when = rule.when ?? {};
      if (when.from !== undefined && !from.includes(when.from.toLowerCase())) continue;
      if (when.subject !== undefined && !subject.includes(when.subject.toLowerCase())) continue;
      if (when.body !== undefined && !body.includes(when.body.toLowerCase())) continue;
      for (const l of rule.labels) {
        const prev = suggestions.get(l.label);
        if (!prev || l.confidence > prev.confidence) {
          suggestions.set(l.label, { label: l.label, confidence: l.confidence, ...(l.reason ? { reason: l.reason } : {}) });
        }
      }
    }
    const raw = JSON.stringify({ labels: [...suggestions.values()] });
    return { raw, model: this.model, provider: this.name };
  }
}
