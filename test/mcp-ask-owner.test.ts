// MCP approval asked of the owner through the client's own UI (elicitation): yes runs the
// action, no leaves the mail untouched, and a client that cannot ask keeps the pending action.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createAgentMcpServer } from '../src/mcp/server.ts';
import { fencedJson, setupAgentEnv, type AgentTestEnv } from './helpers/agent-fakes.ts';

type Answer = { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> } | 'no-elicitation';

async function connect(env: AgentTestEnv, answer: Answer, asked: string[]) {
  const server = createAgentMcpServer(env.runtime);
  const client = new Client(
    { name: 'ask-owner-test', version: '0.0.0' },
    answer === 'no-elicitation' ? { capabilities: {} } : { capabilities: { elicitation: { form: {} } } },
  );
  if (answer !== 'no-elicitation') {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked.push(String(req.params.message));
      return answer;
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

const json = (r: any) => fencedJson((r.content as any[])[0].text)!;

test('mcp ask owner: "allow" runs the change, and says so', async () => {
  const env = await setupAgentEnv();
  const asked: string[] = [];
  const c = await connect(env, { action: 'accept', content: { allow: true } }, asked);
  try {
    const s = env.server;
    const m1 = s.addEmail({ from: 'alice@example.test', subject: 'Plan', text: 'x' });
    const r = await c.client.callTool({ name: 'archive', arguments: { email_id: m1 } });
    assert.equal(json(r).status, 'ok');
    assert.equal(json(r).approved_by_owner, true);
    assert.equal(asked.length, 1);
    assert.match(asked[0], /archive/i);
    assert.deepEqual(s.snapshot(m1).mailboxIds, [s.archiveId]);
    assert.equal(env.runtime.listActions()[0].status, 'executed');
  } finally {
    await c.close();
    await env.dispose();
  }
});

test('mcp ask owner: "no", a dismissed question, or "accept" without allow change nothing', async () => {
  for (const answer of [
    { action: 'decline' as const },
    { action: 'cancel' as const },
    { action: 'accept' as const, content: { allow: false } },
  ]) {
    const env = await setupAgentEnv();
    const asked: string[] = [];
    const c = await connect(env, answer, asked);
    try {
      const s = env.server;
      const m1 = s.addEmail({ from: 'alice@example.test', subject: 'Plan', text: 'x' });
      const r = await c.client.callTool({ name: 'empty_trash', arguments: {} });
      assert.equal(json(r).status, 'declined_by_owner', JSON.stringify(answer));
      assert.match(asked[0], /always needs your OK/);
      const r2 = await c.client.callTool({ name: 'send_email', arguments: { to: ['x@example.test'], subject: 'S', body: 'B' } });
      assert.equal(json(r2).status, 'declined_by_owner');
      assert.equal(s.submissions.length, 0);
      assert.deepEqual(s.snapshot(m1).mailboxIds, [s.inboxId]);
      assert.ok(env.runtime.listActions().every((a) => a.status === 'rejected'));
    } finally {
      await c.close();
      await env.dispose();
    }
  }
});

test('mcp ask owner: a client that cannot ask keeps the pending action for the API', async () => {
  const env = await setupAgentEnv();
  const c = await connect(env, 'no-elicitation', []);
  try {
    const s = env.server;
    const m1 = s.addEmail({ from: 'alice@example.test', subject: 'Plan', text: 'x' });
    const r = await c.client.callTool({ name: 'archive', arguments: { email_id: m1 } });
    assert.equal(json(r).status, 'pending_approval');
    assert.deepEqual(s.snapshot(m1).mailboxIds, [s.inboxId]);
    assert.equal(env.runtime.listActions()[0].status, 'pending');
  } finally {
    await c.close();
    await env.dispose();
  }
});
