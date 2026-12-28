// Optional notification webhook: a small JSON POST for important emails.
//
// The payload carries only the sender display text, the subject, the accepted label ids
// and the priority reason — never the body or any other content. The request body is
// signed with HMAC-SHA256 using the secret read from the configured environment variable;
// the signature is sent in the X-Unburdened-Signature header as "sha256=<hex>".
// Delivery problems are recorded in the audit log and never fail classification.

import { createHmac } from 'node:crypto';
import { readSecret } from '../config.ts';
import type { WorkerContext } from './context.ts';
import { iso, plainLine } from './autopilot-util.ts';

export const WEBHOOK_SIGNATURE_HEADER = 'X-Unburdened-Signature';

export interface WebhookInput {
  emailId: string;
  contentHash: string;
  fromText: string | null;
  subject: string | null;
  labels: string[];
  reason: string;
}

export interface WebhookResult {
  sent: boolean;
  skipped?: boolean;
  status?: number | null;
  error?: string;
}

export function webhookPayload(input: WebhookInput): string {
  return JSON.stringify({
    from: plainLine(input.fromText, 320),
    subject: plainLine(input.subject, 300),
    labels: input.labels,
    reason: plainLine(input.reason, 500),
  });
}

export function signWebhookPayload(payload: string, secret: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

export async function deliverImportantWebhook(ctx: WorkerContext, input: WebhookInput): Promise<WebhookResult> {
  const cfg = ctx.config.webhook;
  if (!cfg.enabled) return { sent: false, skipped: true };
  const { store } = ctx;
  const now = ctx.now();
  const { delivery, shouldSend } = store.ensureWebhookDelivery(input.emailId, input.contentHash, now);
  if (!shouldSend) return { sent: false, skipped: true };

  const payload = webhookPayload(input);
  const secret = readSecret(ctx.env, cfg.secretEnv);
  if (secret === null) {
    const error = `webhook secret env var ${cfg.secretEnv} is not set`;
    store.markWebhookResult(delivery.id, { status: 'failed', lastStatus: null, lastError: error, now });
    store.addAuditEvent({ kind: 'webhook-failed', emailId: input.emailId, subject: input.subject, detail: { deliveryId: delivery.id, error }, now });
    return { sent: false, error };
  }

  const signature = signWebhookPayload(payload, secret);
  try {
    const res = await ctx.fetch(cfg.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [WEBHOOK_SIGNATURE_HEADER]: signature,
      },
      body: payload,
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (res.status >= 200 && res.status < 300) {
      store.markWebhookResult(delivery.id, { status: 'sent', lastStatus: res.status, lastError: null, now: ctx.now() });
      store.addAuditEvent({
        kind: 'webhook-sent',
        emailId: input.emailId,
        subject: input.subject,
        detail: { deliveryId: delivery.id, status: res.status, sentAt: iso(ctx.now()) },
        now: ctx.now(),
      });
      return { sent: true, status: res.status };
    }
    const error = `webhook endpoint answered HTTP ${res.status}`;
    store.markWebhookResult(delivery.id, { status: 'failed', lastStatus: res.status, lastError: error, now: ctx.now() });
    store.addAuditEvent({ kind: 'webhook-failed', emailId: input.emailId, subject: input.subject, detail: { deliveryId: delivery.id, status: res.status, error }, now: ctx.now() });
    return { sent: false, status: res.status, error };
  } catch (err) {
    const message = (err as Error).message.slice(0, 300);
    store.markWebhookResult(delivery.id, { status: 'failed', lastStatus: null, lastError: message, now: ctx.now() });
    store.addAuditEvent({ kind: 'webhook-failed', emailId: input.emailId, subject: input.subject, detail: { deliveryId: delivery.id, error: message }, now: ctx.now() });
    return { sent: false, status: null, error: message };
  }
}
