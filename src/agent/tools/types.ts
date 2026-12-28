// Shared tool types. Tools are pure functions over AgentToolContext so the loop, the
// HTTP API and the MCP server execute exactly the same code.

import type { BulwarkTagSync } from '../../integrations/bulwark.ts';
import type { AppConfig } from '../../config.ts';
import type { AgentConfig } from '../config.ts';
import type { AgentStore, SendPayload, SendRow } from '../store.ts';
import type { AgentMailStore } from '../mail-access.ts';
import type { AgentModelProvider } from '../provider.ts';
import type { AgentToolName, ToolCategory } from '../tool-names.ts';
import type { JsonSchema } from '../schema.ts';

/** Outgoing mail operations handled by the runtime (undo-send window, scheduling). */
export interface SendService {
  enqueue(input: {
    toolName: string;
    kind: string;
    conversationId: string | null;
    emailId: string | null;
    payload: SendPayload;
    sendAt?: string | null;
  }): Promise<{ send: SendRow; mode: 'held' | 'scheduled' | 'sent' }>;
  cancel(sendId: string): Promise<{ send: SendRow }>;
}

export interface AgentToolContext {
  mail: AgentMailStore;
  agent: AgentConfig;
  app: AppConfig;
  store: AgentStore;
  model: AgentModelProvider;
  now: () => number;
  /** Id of the approved pending action executing this tool, or null for a direct run. */
  actionId: string | null;
  conversationId: string | null;
  sends: SendService;
  /** Fetch implementation for the one-click unsubscribe POST (injectable for tests). */
  fetchImpl: typeof fetch;
  /** True when the unsubscribe fetch may call private/loopback hosts (tests only). */
  allowPrivateUnsubscribeHosts: boolean;
  /** Reverse an audited change (same as POST /v1/audit/:id/undo). */
  undo: (auditId: number) => Promise<{ auditId: number; tool: string; status: 'undone'; details: Record<string, unknown> }>;
  /** Keeps new "$label:" tags in the Bulwark tag list, when the config has a bulwark section. */
  bulwark: BulwarkTagSync | null;
}

export interface AgentToolOutcome {
  /** Structured result; the runtime fences it before handing it to the model or MCP client. */
  data: unknown;
  /** Email ids this tool relied on (citations for the loop, emailIds for the API). */
  emailIds?: string[];
  /** Short human description of the action (for pending actions). */
  summary?: string;
  auditId?: number;
}

export interface AgentTool {
  name: AgentToolName;
  description: string;
  category: ToolCategory;
  parameters: JsonSchema;
  execute(ctx: AgentToolContext, args: Record<string, unknown>): Promise<AgentToolOutcome>;
}
