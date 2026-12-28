// MCP server tests: streamable HTTP transport (loopback, bearer auth, stateless JSON),
// stdio transport through a real child process, tool list/call behaviour and the same
// approval policy as the HTTP API, plus MCP config validation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ALL_AGENT_TOOLS } from '../src/agent/tools/index.ts';
import { startMcpHttpServer } from '../src/mcp/http.ts';
import {
  MCP_DEFAULT_HOST,
  MCP_DEFAULT_MAX_BODY_BYTES,
  MCP_DEFAULT_PATH,
  MCP_DEFAULT_PORT,
  MCP_DEFAULT_TOKEN_ENV,
  defaultMcpConfig,
  parseMcpConfig,
} from '../src/mcp/config.ts';
import { TOOL_DATA_BEGIN, TOOL_DATA_END } from '../src/agent/fence.ts';
import { agentRawConfig, fencedJson, setupAgentEnv, type AgentTestEnv } from './helpers/agent-fakes.ts';
import { cleanupDir, makeTempDir, randomSecret } from './helpers/tmp.ts';
import { waitFor } from './helpers/util.ts';

const REPO_ROOT = resolve('.');
const ALL_TOOL_NAMES = ALL_AGENT_TOOLS.map((t) => t.name).sort();

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Command line of a live pid (Windows), used to confirm a leftover process is the one we started. */
function commandLineOf(pid: number): string {
  if (process.platform === 'win32') {
    const out = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
      { encoding: 'utf8', timeout: 10_000 },
    );
    return out.stdout ?? '';
  }
  const out = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 10_000 });
  return out.stdout ?? '';
}

function writeChildConfig(env: AgentTestEnv, name: string): string {
  const raw = agentRawConfig(env.server, env.dir);
  raw.worker.dbPath = join(env.dir, `${name}.db`);
  const path = join(env.dir, `${name}.config.json`);
  writeFileSync(path, JSON.stringify(raw, null, 2), 'utf8');
  return path;
}

function authHeader(token: string): Record<string, string> {
  // Streamable HTTP requires the client to accept both JSON and SSE responses.
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
}

test('mcp http: loopback binding, bearer auth, method/path rules, parse errors and size cap', async () => {
  const env = await setupAgentEnv();
  const token = randomSecret();
  const server = await startMcpHttpServer({ runtime: env.runtime, token, port: 0 });
  try {
    assert.equal(server.host, '127.0.0.1');
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(server.url, `http://127.0.0.1:${server.port}/mcp`);

    const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    const post = (body: string | undefined, headers: Record<string, string>) =>
      fetch(server.url, { method: 'POST', headers, body });

    // No token / wrong token: 401 with a challenge, JSON-RPC error, never echoing the token.
    for (const headers of [{ 'Content-Type': 'application/json' }, authHeader('wrong-token-wrong-token'), { Authorization: `Basic ${token}`, 'Content-Type': 'application/json' }]) {
      const res = await post(JSON.stringify(rpc), headers);
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('www-authenticate'), 'Bearer realm="unburdened"');
      assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const text = await res.text();
      assert.ok(!text.includes(token));
      const body = JSON.parse(text);
      assert.equal(body.jsonrpc, '2.0');
      assert.equal(body.error.code, -32001);
    }

    // Wrong path: 404 even with a token.
    let res = await fetch(`http://127.0.0.1:${server.port}/other`, { method: 'POST', headers: authHeader(token), body: JSON.stringify(rpc) });
    assert.equal(res.status, 404);
    assert.equal(JSON.parse(await res.text()).error.code, -32601);

    // Only POST is allowed.
    res = await fetch(server.url, { method: 'GET', headers: authHeader(token) });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
    assert.equal(JSON.parse(await res.text()).error.code, -32600);
    res = await fetch(server.url, { method: 'DELETE', headers: authHeader(token) });
    assert.equal(res.status, 405);

    // Parse error and non-object JSON.
    res = await post('{"jsonrpc":', authHeader(token));
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(await res.text()).error.code, -32700);
    res = await post('42', authHeader(token));
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(await res.text()).error.code, -32600);
    res = await post('true', authHeader(token));
    assert.equal(res.status, 400);

    // A valid stateless request succeeds with a JSON response (no session state).
    res = await post(JSON.stringify(rpc), authHeader(token));
    assert.equal(res.status, 200);
    const listed = (await res.json()) as any;
    assert.equal(listed.jsonrpc, '2.0');
    assert.equal(listed.id, 1);
    assert.deepEqual(listed.result.tools.map((t: any) => t.name).sort(), ALL_TOOL_NAMES);

    // Unknown JSON-RPC method is reported as a JSON-RPC error, not a crash.
    res = await post(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'no/such/method', params: {} }), authHeader(token));
    assert.ok(res.status === 200 || res.status === 400);
    const errBody = (await res.json()) as any;
    assert.ok(errBody.error !== undefined || errBody.result !== undefined);
  } finally {
    await server.close();
  }

  // Size cap (Content-Length and streamed) and a custom mount path.
  const small = await startMcpHttpServer({ runtime: env.runtime, token, port: 0, path: '/custom/mcp', maxBodyBytes: 1024 });
  try {
    assert.equal(small.url, `http://127.0.0.1:${small.port}/custom/mcp`);
    let res = await fetch(`http://127.0.0.1:${small.port}/mcp`, { method: 'POST', headers: authHeader(token), body: '{}' });
    assert.equal(res.status, 404);
    res = await fetch(small.url, { method: 'POST', headers: authHeader(token), body: 'x'.repeat(2000) });
    assert.equal(res.status, 413);
    assert.equal(JSON.parse(await res.text()).error.code, -32600);
    res = await fetch(small.url, { method: 'POST', headers: authHeader(token), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }) });
    assert.equal(res.status, 200);
  } finally {
    await small.close();
    await env.dispose();
  }

  // A token is mandatory.
  await assert.rejects(() => startMcpHttpServer({ runtime: env.runtime, token: '', port: 0 }), /token/i);
});

test('mcp http: tools/list exposes every tool; calls are fenced, validated and follow the approval policy', async () => {
  const env = await setupAgentEnv();
  const token = randomSecret();
  const server = await startMcpHttpServer({ runtime: env.runtime, token, port: 0 });
  const client = new Client({ name: 'unburdened-test-client', version: '0.1.0' });
  try {
    const s = env.server;
    const m1 = s.addEmail({ from: 'alice@example.test', subject: 'Quarterly plan', text: 'Here is the quarterly plan.' });

    const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    await client.connect(transport);

    // tools/list: every agent tool with a description and an object JSON schema.
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, ALL_AGENT_TOOLS.length);
    assert.equal(tools.length, 42);
    assert.deepEqual(tools.map((t) => t.name).sort(), ALL_TOOL_NAMES);
    assert.equal(new Set(tools.map((t) => t.name)).size, tools.length);
    for (const t of tools) {
      assert.equal(typeof t.description, 'string');
      assert.ok((t.description ?? '').length > 10, `${t.name} description`);
      assert.equal(t.inputSchema.type, 'object', `${t.name} inputSchema`);
      assert.equal(typeof t.inputSchema.properties, 'object');
    }
    for (const expected of ['search_emails', 'send_email', 'reply', 'reply_all', 'forward', 'bulk_apply', 'create_folder', 'rename_folder', 'move_folder', 'delete_folder', 'add_tag', 'create_tag', 'list_tags', 'flag', 'unflag', 'trash', 'empty_trash', 'delete_permanently', 'mark_spam', 'not_spam', 'unsubscribe', 'resolve_contact', 'list_events', 'create_event', 'find_free_time', 'cancel_send']) {
      assert.ok(ALL_TOOL_NAMES.includes(expected), `${expected} should be a tool`);
    }

    // Read-only tool: runs immediately; the result is fenced as untrusted data.
    const search = await client.callTool({ name: 'search_emails', arguments: { text: 'quarterly' } });
    assert.ok(!search.isError);
    const searchText = (search.content as any[])[0].text as string;
    assert.ok(searchText.includes(TOOL_DATA_BEGIN));
    assert.ok(searchText.includes(TOOL_DATA_END));
    const searchJson = fencedJson(searchText)!;
    assert.equal(searchJson.status, 'ok');
    assert.equal(searchJson.tool, 'search_emails');
    assert.deepEqual(searchJson.result.emails.map((e: any) => e.id), [m1]);

    // Mutating tool with no user conversation: becomes a pending action, does not execute.
    const archive = await client.callTool({ name: 'archive', arguments: { email_id: m1 } });
    assert.ok(!archive.isError);
    const archiveJson = fencedJson((archive.content as any[])[0].text)!;
    assert.equal(archiveJson.status, 'pending_approval');
    assert.equal(archiveJson.tool, 'archive');
    assert.equal(typeof archiveJson.pending_action_id, 'string');
    assert.equal(archiveJson.reason, 'not_requested_by_user');
    assert.match(archiveJson.message, /needs the mailbox owner's approval/);
    assert.deepEqual(s.snapshot(m1).mailboxIds, [s.inboxId], 'pending action must not run');
    const pendingRow = env.store.getPendingAction(archiveJson.pending_action_id)!;
    assert.equal(pendingRow.status, 'pending');
    assert.equal(pendingRow.toolName, 'archive');
    assert.equal(pendingRow.conversationId, null);
    assert.deepEqual(pendingRow.arguments, { email_id: m1 });
    assert.equal(env.runtime.listActions().length, 1);

    // Approving through the shared store/API executes it; the email moves to Archive.
    const approved = await env.runtime.approveAction(archiveJson.pending_action_id);
    assert.equal(approved.status, 'executed');
    assert.deepEqual(s.snapshot(m1).mailboxIds, [s.archiveId]);

    // Sending without a user request is pending too; approving holds it; cancel_send is allowed directly.
    const send = await client.callTool({ name: 'send_email', arguments: { to: ['bob@example.test'], subject: 'Update', body: 'Status update' } });
    const sendJson = fencedJson((send.content as any[])[0].text)!;
    assert.equal(sendJson.status, 'pending_approval');
    assert.equal(sendJson.tool, 'send_email');
    assert.equal(env.store.listSends().length, 0, 'nothing queued before approval');
    assert.equal(s.submissions.length, 0);
    const approvedSend = await env.runtime.approveAction(sendJson.pending_action_id);
    assert.equal(approvedSend.status, 'executed');
    const heldId = (approvedSend.result as any).data.send_id as string;
    assert.equal(env.store.getSend(heldId)!.status, 'held');

    const cancel = await client.callTool({ name: 'cancel_send', arguments: { send_id: heldId } });
    assert.ok(!cancel.isError);
    const cancelJson = fencedJson((cancel.content as any[])[0].text)!;
    assert.equal(cancelJson.status, 'ok');
    assert.equal(cancelJson.result.status, 'cancelled');
    assert.equal(env.store.getSend(heldId)!.status, 'cancelled');
    env.clock.advance(60_000);
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 0, 'the cancelled send never goes out');
    // Cancelling an already cancelled send is a clean tool error, not a crash.
    const recancel = await client.callTool({ name: 'cancel_send', arguments: { send_id: heldId } });
    assert.equal(recancel.isError, true);
    assert.match((recancel.content as any[])[0].text, /already cancelled/);

    // Always-approval tools stay pending even over MCP.
    const del = await client.callTool({ name: 'delete_permanently', arguments: { email_id: m1 } });
    const delJson = fencedJson((del.content as any[])[0].text)!;
    assert.equal(delJson.status, 'pending_approval');
    assert.equal(delJson.reason, 'requires_approval');

    // Schema validation and unknown tools return fenced errors.
    const badArgs = await client.callTool({ name: 'get_email', arguments: {} });
    assert.equal(badArgs.isError, true);
    assert.match((badArgs.content as any[])[0].text, /Invalid arguments/);
    const extraArgs = await client.callTool({ name: 'archive', arguments: { email_id: m1, nope: 1 } });
    assert.equal(extraArgs.isError, true);
    const tooLong = await client.callTool({ name: 'get_email', arguments: { email_id: 'x'.repeat(300) } });
    assert.equal(tooLong.isError, true);
    const unknown = await client.callTool({ name: 'nuke_everything', arguments: {} });
    assert.equal(unknown.isError, true);
    assert.match((unknown.content as any[])[0].text, /Unknown tool/);
    // Invalid calls never create pending actions: only delete_permanently is still pending.
    const stillPending = env.runtime.listActions().filter((a) => a.status === 'pending');
    assert.equal(stillPending.length, 1);
    assert.equal(stillPending[0].tool, 'delete_permanently');

    await client.close();
  } finally {
    await client.close().catch(() => undefined);
    await server.close();
    await env.dispose();
  }
});

test('mcp stdio: child process serves the same tools over stdio with the same policy', async () => {
  const env = await setupAgentEnv();
  let transport: StdioClientTransport | null = null;
  let childPid: number | null = null;
  const client = new Client({ name: 'unburdened-stdio-test-client', version: '0.1.0' });
  try {
    const s = env.server;
    const m1 = s.addEmail({ from: 'alice@example.test', subject: 'Hello over stdio', text: 'Body text.' });
    const configPath = writeChildConfig(env, 'mcp-stdio');

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(REPO_ROOT, 'src', 'mcp', 'stdio-main.ts'), '--config', configPath],
      cwd: REPO_ROOT,
      env: { ...getDefaultEnvironment(), ...env.childEnv },
      stderr: 'pipe',
    });
    let stderrText = '';
    await client.connect(transport);
    childPid = transport.pid;
    assert.ok(typeof childPid === 'number' && childPid > 0, 'stdio transport has a child pid');
    transport.stderr?.on('data', (chunk: Buffer) => {
      if (stderrText.length < 4000) stderrText += chunk.toString('utf8');
    });

    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, ALL_AGENT_TOOLS.length);
    assert.deepEqual(tools.map((t) => t.name).sort(), ALL_TOOL_NAMES);

    // Read-only tool executes in the child against the shared fake JMAP server.
    const boxes = await client.callTool({ name: 'list_mailboxes', arguments: {} });
    assert.ok(!boxes.isError);
    const boxesJson = fencedJson((boxes.content as any[])[0].text)!;
    assert.equal(boxesJson.status, 'ok');
    const boxNames = boxesJson.result.mailboxes.map((m: any) => m.name);
    for (const name of ['Inbox', 'Archive', 'Drafts', 'Sent', 'Trash', 'Junk']) assert.ok(boxNames.includes(name), `missing ${name}`);

    const search = await client.callTool({ name: 'search_emails', arguments: { text: 'stdio' } });
    const searchJson = fencedJson((search.content as any[])[0].text)!;
    assert.deepEqual(searchJson.result.emails.map((e: any) => e.id), [m1]);

    // Mutating tool: pending in the child's store, nothing changed on the server.
    const archive = await client.callTool({ name: 'archive', arguments: { email_id: m1 } });
    const archiveJson = fencedJson((archive.content as any[])[0].text)!;
    assert.equal(archiveJson.status, 'pending_approval');
    assert.equal(archiveJson.tool, 'archive');
    assert.equal(archiveJson.reason, 'not_requested_by_user');
    assert.match(archiveJson.pending_action_id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(s.snapshot(m1).mailboxIds, [s.inboxId], 'pending action must not run in the child');

    // The child's pending action is in the child's own database file, not the parent's.
    assert.equal(env.runtime.listActions().length, 0);
    assert.ok(stderrText.includes('listening on stdio'), `child stderr: ${stderrText}`);

    await client.close();
    // Wait for the child to exit after its stdin closes; only if it lingers, verify it is ours and stop it.
    try {
      await waitFor(() => !isAlive(childPid!), 5000, 'stdio child exit');
    } catch {
      const cmd = commandLineOf(childPid!);
      assert.ok(cmd.includes('stdio-main.ts') && cmd.toLowerCase().includes(join(REPO_ROOT, 'src').toLowerCase()), `refusing to kill unexpected process: ${cmd}`);
      process.kill(childPid!, 'SIGKILL');
      await waitFor(() => !isAlive(childPid!), 5000, 'stdio child exit after kill');
    }
    assert.equal(isAlive(childPid!), false, 'the stdio child must not be left running');
    childPid = null;
  } finally {
    await client.close().catch(() => undefined);
    if (childPid !== null && isAlive(childPid)) {
      const cmd = commandLineOf(childPid);
      if (cmd.includes('stdio-main.ts') && cmd.toLowerCase().includes(join(REPO_ROOT, 'src').toLowerCase())) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
    await env.dispose();
  }

  // Bad config path: exits 1 with a plain message on stderr (stdout stays clean for the protocol).
  const bad = spawnSync(process.execPath, [join(REPO_ROOT, 'src', 'mcp', 'stdio-main.ts'), '--config', join(env.dir, 'no-such-config.json')], {
    cwd: REPO_ROOT,
    env: { ...getDefaultEnvironment() },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /failed to start/);
  assert.match(bad.stderr, /no-such-config\.json/);
  assert.ok(!/\n\s+at\s/.test(bad.stderr), 'startup errors must not print stack traces');
});

test('mcp config: defaults and validation; http-main refuses to start without a valid token', () => {
  assert.deepEqual(defaultMcpConfig(), {
    host: MCP_DEFAULT_HOST,
    port: MCP_DEFAULT_PORT,
    path: MCP_DEFAULT_PATH,
    tokenEnv: MCP_DEFAULT_TOKEN_ENV,
    maxBodyBytes: MCP_DEFAULT_MAX_BODY_BYTES,
  });
  assert.deepEqual(parseMcpConfig(undefined, []), defaultMcpConfig());
  assert.deepEqual(parseMcpConfig(null, []), defaultMcpConfig());

  let errors: string[] = [];
  let cfg = parseMcpConfig({ host: ' LOCALHOST ', port: 0, path: '/agent/mcp', tokenEnv: 'MY_MCP_TOKEN', maxBodyBytes: 2048 }, errors);
  assert.deepEqual(errors, []);
  assert.equal(cfg.host, 'localhost');
  assert.equal(cfg.port, 0);
  assert.equal(cfg.path, '/agent/mcp');
  assert.equal(cfg.tokenEnv, 'MY_MCP_TOKEN');
  assert.equal(cfg.maxBodyBytes, 2048);
  assert.equal(parseMcpConfig({ host: '::1' }, []).host, '::1');

  for (const [raw, pattern] of [
    ['nope', /mcp must be an object/],
    [{ bogus: 1 }, /unknown key mcp\.bogus/],
    [{ host: '0.0.0.0' }, /loopback/],
    [{ host: 'example.com' }, /loopback/],
    [{ port: -1 }, /port/],
    [{ port: 70000 }, /port/],
    [{ port: 1.5 }, /port/],
    [{ path: 'mcp' }, /path/],
    [{ path: '/' }, /path/],
    [{ path: '/a//b' }, /path/],
    [{ path: '/a b' }, /path/],
    [{ path: '/a?b' }, /path/],
    [{ path: '' }, /path/],
    [{ tokenEnv: 'BAD-NAME' }, /tokenEnv/],
    [{ tokenEnv: '' }, /tokenEnv/],
    [{ maxBodyBytes: 100 }, /maxBodyBytes/],
    [{ maxBodyBytes: 2_000_000 }, /maxBodyBytes/],
    [{ maxBodyBytes: 2.5 }, /maxBodyBytes/],
  ] as Array<[unknown, RegExp]>) {
    errors = [];
    cfg = parseMcpConfig(raw, errors);
    assert.ok(errors.some((e) => pattern.test(e)), `expected ${pattern} for ${JSON.stringify(raw)}, got ${JSON.stringify(errors)}`);
    assert.deepEqual(cfg, defaultMcpConfig());
  }

  // http-main without its token env exits 1 naming the env var, never a stack trace.
  const env = { ...getDefaultEnvironment() };
  delete env.UNBURDENED_AGENT_TOKEN;
  delete env.TEST_MCP_TOKEN;
  const tmpDir = makeTempDir('mcp-config');
  const tmpConfig = join(tmpDir, 'config.json');
  writeFileSync(tmpConfig, JSON.stringify(agentRawConfig({ baseUrl: 'http://127.0.0.1:1' } as any, tmpDir)), 'utf8');
  try {
    let run = spawnSync(process.execPath, [join(REPO_ROOT, 'src', 'mcp', 'http-main.ts'), '--config', tmpConfig], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /UNBURDENED_AGENT_TOKEN/);
    assert.ok(!/\n\s+at\s/.test(run.stderr), 'startup errors must not print stack traces');

    // A too-short token is rejected without echoing the value.
    const weak = 'weak-token';
    run = spawnSync(process.execPath, [join(REPO_ROOT, 'src', 'mcp', 'http-main.ts'), '--config', tmpConfig], {
      cwd: REPO_ROOT,
      env: { ...env, UNBURDENED_AGENT_TOKEN: weak },
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /at least 16/);
    assert.ok(!run.stderr.includes(weak), 'the token value must not be echoed');
  } finally {
    cleanupDir(tmpDir);
  }
});
