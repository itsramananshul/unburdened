// Combines deterministic rules (which always win) with the model's suggestions,
// enforcing: configured labels only, per-label confidence thresholds, per-email
// suppression (labels the user removed), and a cap on labels per email.

import type { AppConfig } from '../config.ts';
import { emailContentHash, type ClassificationEmail } from '../mail/email.ts';
import { parseModelOutput, type ModelSuggestion } from './parse.ts';
import { buildMessages, type ChatMessage, type CorrectionExample } from './prompt.ts';
import type { ClassifierProvider } from './provider.ts';
import { evaluateRules } from './rules.ts';

export interface AcceptedLabel {
  label: string;
  confidence: number;
  source: 'rule' | 'model';
  ruleId?: string;
  reason?: string;
}

export type RejectReason = 'unknown-label' | 'below-threshold' | 'suppressed' | 'max-labels' | 'rule-overrides';

export interface RejectedLabel {
  label: string;
  confidence: number | null;
  source: 'rule' | 'model';
  rejectReason: RejectReason;
  detail?: string;
}

export interface ModelCallRecord {
  called: boolean;
  provider: string | null;
  model: string | null;
  promptVersion: string;
  raw: string | null;
  parsed: ModelSuggestion[] | null;
  error: string | null;
}

export interface ClassificationDecision {
  emailId: string;
  contentHash: string;
  ruleMatches: { ruleId: string; labels: string[]; note?: string }[];
  accepted: AcceptedLabel[];
  rejected: RejectedLabel[];
  model: ModelCallRecord;
  /** Non-null when the model call or its output failed; rule labels are still in `accepted`. */
  error: string | null;
  /** Messages sent to the model (kept in memory for tests/debugging, not stored). */
  messages?: ChatMessage[];
}

export interface ClassifyContext {
  config: AppConfig;
  provider: ClassifierProvider;
  /** Most recent user corrections, newest first, used as few-shot preference examples. */
  corrections: CorrectionExample[];
  /** Labels the user removed from this email (or that were undone): never re-add them. */
  suppressedLabels: Set<string> | string[];
}

export async function classifyEmail(email: ClassificationEmail, ctx: ClassifyContext): Promise<ClassificationDecision> {
  const { config } = ctx;
  const contentHash = emailContentHash(email);
  const suppressed = ctx.suppressedLabels instanceof Set ? ctx.suppressedLabels : new Set(ctx.suppressedLabels);

  const ruleMatches = evaluateRules(config.rules, email);
  const accepted: AcceptedLabel[] = [];
  const rejected: RejectedLabel[] = [];
  const acceptedSet = new Set<string>();

  for (const m of ruleMatches) {
    for (const label of m.labels) {
      if (!config.labelIndex.defs.has(label)) continue;
      if (suppressed.has(label)) {
        rejected.push({ label, confidence: 1, source: 'rule', rejectReason: 'suppressed', detail: `rule ${m.ruleId}` });
        continue;
      }
      if (acceptedSet.has(label)) continue;
      acceptedSet.add(label);
      accepted.push({ label, confidence: 1, source: 'rule', ruleId: m.ruleId, ...(m.note ? { reason: m.note } : {}) });
    }
  }

  const model: ModelCallRecord = {
    called: false,
    provider: null,
    model: null,
    promptVersion: config.ai.promptVersion,
    raw: null,
    parsed: null,
    error: null,
  };
  const eligible = config.labelIndex.order.map((id) => config.labelIndex.defs.get(id)!).filter((d) => !suppressed.has(d.id));
  let error: string | null = null;
  let messages: ChatMessage[] | undefined;

  if (eligible.length > 0) {
    messages = buildMessages({
      email,
      labels: eligible,
      corrections: ctx.corrections,
      maxBodyChars: config.ai.maxBodyChars,
      maxLabels: config.labels.maxLabelsPerEmail,
    });
    model.called = true;
    model.provider = ctx.provider.name;
    model.model = ctx.provider.model;
    let raw: string | null = null;
    try {
      const res = await ctx.provider.classify({ task: 'labels', email, messages, allowedLabelIds: eligible.map((d) => d.id) });
      raw = res.raw;
      model.raw = raw;
      model.model = res.model;
      model.provider = res.provider;
    } catch (err) {
      error = `model call failed: ${(err as Error).message}`;
      model.error = error;
    }
    if (raw !== null) {
      const parsed = parseModelOutput(raw);
      if (!parsed.ok) {
        error = `invalid model output: ${parsed.error}`;
        model.error = error;
      } else {
        model.parsed = parsed.suggestions;
        const byLabel = new Map<string, ModelSuggestion>();
        for (const s of parsed.suggestions) {
          const prev = byLabel.get(s.label);
          if (!prev || s.confidence > prev.confidence) byLabel.set(s.label, s);
        }
        const candidates: ModelSuggestion[] = [];
        for (const s of byLabel.values()) {
          if (!config.labelIndex.defs.has(s.label)) {
            rejected.push({ label: s.label, confidence: s.confidence, source: 'model', rejectReason: 'unknown-label' });
            continue;
          }
          if (suppressed.has(s.label)) {
            rejected.push({ label: s.label, confidence: s.confidence, source: 'model', rejectReason: 'suppressed' });
            continue;
          }
          if (acceptedSet.has(s.label)) {
            rejected.push({ label: s.label, confidence: s.confidence, source: 'model', rejectReason: 'rule-overrides' });
            continue;
          }
          const def = config.labelIndex.defs.get(s.label)!;
          if (s.confidence < def.minConfidence) {
            rejected.push({
              label: s.label,
              confidence: s.confidence,
              source: 'model',
              rejectReason: 'below-threshold',
              detail: `needs confidence >= ${def.minConfidence}`,
            });
            continue;
          }
          candidates.push(s);
        }
        candidates.sort((a, b) => b.confidence - a.confidence);
        for (const s of candidates) {
          if (accepted.length >= config.labels.maxLabelsPerEmail) {
            rejected.push({ label: s.label, confidence: s.confidence, source: 'model', rejectReason: 'max-labels' });
            continue;
          }
          acceptedSet.add(s.label);
          accepted.push({ label: s.label, confidence: s.confidence, source: 'model', ...(s.reason ? { reason: s.reason } : {}) });
        }
      }
    }
  }

  return {
    emailId: email.id,
    contentHash,
    ruleMatches,
    accepted,
    rejected,
    model,
    error,
    ...(messages ? { messages } : {}),
  };
}
