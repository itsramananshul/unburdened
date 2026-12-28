// MCP over stdio: one server on the current process's stdin/stdout.
// Diagnostics must go to stderr (stdout carries the protocol).

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { AgentRuntime } from '../agent/runtime.ts';
import { createAgentMcpServer } from './server.ts';

export interface McpStdioHandle {
  close(): Promise<void>;
}

export async function startMcpStdio(runtime: AgentRuntime): Promise<McpStdioHandle> {
  const server = createAgentMcpServer(runtime);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return {
    close: async () => {
      try {
        await server.close();
      } catch {
        /* ignore */
      }
      try {
        await transport.close();
      } catch {
        /* ignore */
      }
    },
  };
}
