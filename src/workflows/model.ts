// Workflows: owner-defined automations the worker runs on new mail.
//
//   when an email matches (labels or rules, like the filing triggers) -> do these steps
//
// A workflow is data the owner typed in the dashboard. Nothing in an email can change it:
// the trigger and every step, including the recipients of a forward or reply, come only from
// the stored workflow. A workflow that is not approved never acts; the worker only logs what
// it would have done. Editing the trigger or the steps of an approved workflow takes the
// approval away again, so the owner approves exactly what runs.

import type { AppConfig } from '../config.ts';

export const MAX_STEPS = 10;
export const MAX_SEND_STEPS = 3;
export const MAX_RECIPIENTS = 5;

export type WorkflowStep =
  | { type: 'label'; label: string }
  | { type: 'move'; folder: string }
  | { type: 'copy'; folder: string }
  | { type: 'archive' }
  | { type: 'mark_read' }
  | { type: 'star' }
  | { type: 'snooze'; option: string }
  | { type: 'draft'; instructions: string; template: string }
  | { type: 'forward'; to: string[]; note: string }
  | { type: 'reply'; to: string[]; body: string; snippet: string };

export type StepType = WorkflowStep['type'];
export const STEP_TYPES: StepType[] = ['label', 'move', 'copy', 'archive', 'mark_read', 'star', 'snooze', 'draft', 'forward', 'reply'];
export const SEND_STEPS = new Set<StepType>(['forward', 'reply']);

export interface WorkflowTrigger {
  labels: string[];
  rules: string[];
}

export interface WorkflowInput {
  name: string;
  trigger: WorkflowTrigger;
  steps: WorkflowStep[];
}

export class WorkflowError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const EMAIL_RE = /^[^\s@<>,;"'()[\]\\]+@[^\s@<>,;"'()[\]\\]+\.[^\s@<>,;"'()[\]\\]+$/;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** One line of owner text: no control characters, trimmed, bounded. */
function line(v: unknown, max: number): string {
  // eslint-disable-next-line no-control-regex
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '';
}

/** Owner text that may span lines (a note, a reply body, instructions). */
function text(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

function idList(v: unknown, what: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new WorkflowError(`${what} must be a list.`);
  const out = [...new Set(v.map((x) => line(x, 120)).filter((x) => x.length > 0))];
  if (out.length > 30) throw new WorkflowError(`Pick at most 30 ${what}.`);
  return out;
}

/** Recipients typed by the owner. Each must be one plain address; nothing else is accepted. */
export function recipientList(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;\s]+/) : [];
  const out: string[] = [];
  for (const r of raw) {
    const a = line(r, 320).toLowerCase();
    if (!a) continue;
    if (!EMAIL_RE.test(a)) throw new WorkflowError(`Not a valid email address: ${a.slice(0, 80)}`);
    if (!out.includes(a)) out.push(a);
  }
  if (out.length === 0) throw new WorkflowError('Type the address to send to. Workflows only send to addresses you type here.');
  if (out.length > MAX_RECIPIENTS) throw new WorkflowError(`At most ${MAX_RECIPIENTS} addresses per step.`);
  return out;
}

export function folderPath(folder: string): string[] {
  return folder
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function validFolder(v: unknown): string {
  const parts = folderPath(line(v, 300));
  if (parts.length === 0) throw new WorkflowError('Type the folder, for example Receipts or Work/Clients.');
  if (parts.length > 5 || parts.some((p) => p.length > 60)) throw new WorkflowError('The folder path is too long.');
  if (parts.length === 1 && parts[0]!.toLowerCase() === 'inbox') throw new WorkflowError('Pick a folder other than Inbox.');
  return parts.join('/');
}

function validStep(config: AppConfig, raw: unknown, index: number): WorkflowStep {
  if (!isObj(raw)) throw new WorkflowError(`Step ${index + 1} is not valid.`);
  const type = raw.type as StepType;
  switch (type) {
    case 'label': {
      const label = line(raw.label, 120);
      if (!config.labelIndex.defs.has(label)) throw new WorkflowError(`Step ${index + 1}: pick one of your labels.`);
      return { type, label };
    }
    case 'move':
    case 'copy':
      return { type, folder: validFolder(raw.folder) };
    case 'archive':
    case 'mark_read':
    case 'star':
      return { type };
    case 'snooze': {
      const option = line(raw.option, 60);
      if (!config.snooze.options.some((o) => o.id === option)) throw new WorkflowError(`Step ${index + 1}: pick one of the snooze times.`);
      return { type, option };
    }
    case 'draft':
      return { type, instructions: text(raw.instructions, 2000), template: text(raw.template, 5000) };
    case 'forward':
      return { type, to: recipientList(raw.to), note: text(raw.note, 2000) };
    case 'reply': {
      const body = text(raw.body, 10000);
      if (!body) throw new WorkflowError(`Step ${index + 1}: write the reply text or pick a snippet.`);
      return { type, to: recipientList(raw.to), body, snippet: line(raw.snippet, 120) };
    }
    default:
      throw new WorkflowError(`Step ${index + 1} has an unknown type.`);
  }
}

/** Check and normalise a workflow the owner sent from the dashboard. */
export function validateWorkflow(config: AppConfig, raw: unknown): WorkflowInput {
  if (!isObj(raw)) throw new WorkflowError('Send the workflow as an object.');
  const name = line(raw.name, 100);
  if (!name) throw new WorkflowError('Give the workflow a name.');
  const trig = isObj(raw.trigger) ? raw.trigger : {};
  const labels = idList(trig.labels, 'labels');
  const rules = idList(trig.rules, 'rules');
  if (labels.length + rules.length === 0) throw new WorkflowError('Pick at least one label or rule that starts the workflow.');
  const unknownLabel = labels.find((l) => !config.labelIndex.defs.has(l));
  if (unknownLabel) throw new WorkflowError(`Unknown label: ${unknownLabel}`);
  const unknownRule = rules.find((r) => !config.rules.some((x) => x.id === r));
  if (unknownRule) throw new WorkflowError(`Unknown rule: ${unknownRule}`);
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) throw new WorkflowError('Add at least one step.');
  if (raw.steps.length > MAX_STEPS) throw new WorkflowError(`At most ${MAX_STEPS} steps.`);
  const steps = raw.steps.map((s, i) => validStep(config, s, i));
  if (steps.filter((s) => SEND_STEPS.has(s.type)).length > MAX_SEND_STEPS) throw new WorkflowError(`At most ${MAX_SEND_STEPS} forward or reply steps.`);
  return { name, trigger: { labels, rules }, steps };
}

/** Which trigger entries this email hit (empty when the workflow does not apply). */
export function triggerHits(trigger: WorkflowTrigger, labels: string[], ruleIds: string[]): { labels: string[]; rules: string[] } {
  return { labels: trigger.labels.filter((l) => labels.includes(l)), rules: trigger.rules.filter((r) => ruleIds.includes(r)) };
}

export function triggers(trigger: WorkflowTrigger, labels: string[], ruleIds: string[]): boolean {
  const hit = triggerHits(trigger, labels, ruleIds);
  return hit.labels.length + hit.rules.length > 0;
}

/** One plain sentence per step, for the audit log, the dry run and the dashboard. */
export function describeStep(config: AppConfig, step: WorkflowStep): string {
  switch (step.type) {
    case 'label':
      return `Add the label ${config.labelIndex.defs.get(step.label)?.name ?? step.label}`;
    case 'move':
      return `Move to ${step.folder}`;
    case 'copy':
      return `Copy to ${step.folder} (stays in Inbox)`;
    case 'archive':
      return 'Archive';
    case 'mark_read':
      return 'Mark as read';
    case 'star':
      return 'Star';
    case 'snooze':
      return `Snooze until ${config.snooze.options.find((o) => o.id === step.option)?.name ?? step.option}`;
    case 'draft':
      return 'Write a reply draft with AI (saved in Drafts, not sent)';
    case 'forward':
      return `Forward to ${step.to.join(', ')}`;
    case 'reply':
      return `Reply to ${step.to.join(', ')}${step.snippet ? ` with the snippet "${step.snippet}"` : ''}`;
  }
}
