// Error types used across the agent, API and MCP layers.
// None of these carry secrets: messages are safe to show to a caller.

/** An expected tool-level failure (bad input, email not found, mailbox missing, ...). */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export type AgentProviderErrorCode = 'timeout' | 'network' | 'http' | 'invalid';

/** Failure talking to the AI model provider. Never contains API keys or request bodies. */
export class AgentProviderError extends Error {
  status: number | null;
  code: AgentProviderErrorCode;
  constructor(message: string, opts: { status?: number | null; code?: AgentProviderErrorCode } = {}) {
    super(message);
    this.name = 'AgentProviderError';
    this.status = opts.status ?? null;
    this.code = opts.code ?? 'network';
  }
}

/** A failure with a stable code and HTTP status for the API layer. */
export class AgentError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 500) {
    super(message);
    this.name = 'AgentError';
    this.code = code;
    this.status = status;
  }
}
