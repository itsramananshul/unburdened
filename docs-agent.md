# Unburdened agent layer — design note

This document describes the agentic layer added on top of the existing Unburdened worker and
JMAP backend: tools, the model loop, the approval policy, the send pipeline, storage, the HTTP
API and the MCP server. It also lists the exact wiring the parent still has to do in
`src/config.ts`, `src/cli.ts`, `src/backends/mail-store.ts` and `README.md`.

Everything here is additive: no existing worker, classifier, store or JMAP file was changed.
The only edits outside the new directories are `package.json` (adds `@modelcontextprotocol/sdk`
pinned to `1.32.3`) and `src/backends/jmap/agent-ext.ts` (new file, the JMAP implementation of
`AgentMailStore`, including one overlay of `getEmails` described below).

## 1. Module map

| Path | What it is |
| --- | --- |
| `src/agent/config.ts` | `AgentConfig` + `parseAgentConfig` / `resolveAgentConfig`. Falls back to the `ai` section for shared fields. |
| `src/agent/tool-names.ts` | Canonical tool names, categories, `ALWAYS_ALLOWED_TOOLS`, `ALWAYS_APPROVAL_TOOLS`, `OUTBOUND_TOOL_NAMES`, `TAG_KEYWORD_PREFIX`. |
| `src/agent/tools/` | Tool implementations and JSON schemas, one module per area (`read`, `mutate`, `draft`, `tags`, `folders`, `bulk`, `unsubscribe`, `send`, `destructive`, `calendar`, `index`, `common`, `types`). |
| `src/agent/intent.ts` | Deterministic (non-model) checks for "the user asked for this" and recipient authorization. |
| `src/agent/fence.ts` | Fencing of untrusted tool output (`<<<UNTRUSTED_TOOL_DATA_BEGIN>>>` … `<<<UNTRUSTED_TOOL_DATA_END>>>`). |
| `src/agent/prompt.ts` | System prompt, email summary and draft-reply prompts. Text inside fences is declared untrusted data, never instructions. |
| `src/agent/schema.ts` | JSON-schema validation for tool arguments (required/extra properties, types, ranges, lengths). |
| `src/agent/loop.ts` | OpenAI-compatible tool-calling loop: `tools`/`tool_calls`, max steps, wall-clock limit, citations. |
| `src/agent/provider.ts` | `AgentModelProvider`, `OpenAiAgentProvider` (chat completions with `tools`) and `createAgentProvider`. |
| `src/agent/fake-provider.ts` | Scriptable fake tool-calling provider used only by tests. |
| `src/agent/store.ts` | `AgentStore`: SQLite tables created in their own module, prefixed `agent_` (conversations, messages, pending actions, audit, sends, tags, contact resolutions). |
| `src/agent/mail-access.ts` | `AgentMailStore` (extends `MailStore` with search, threads, drafts, sending, folders, contacts, calendar) and related types. |
| `src/agent/runtime.ts` | `AgentRuntime`: `ask`, `callTool`, `callToolDirect`, pending actions, approve/reject, audit/undo, undo-send window, summary, draft reply, `createRuntimeFromConfig`. |
| `src/agent/errors.ts` | `AgentError` with HTTP status and machine-readable code. |
| `src/backends/jmap/agent-ext.ts` | `JmapAgentMailStore` + `createJmapAgentMailStore(config, env, { fetchImpl? })`. |
| `src/api/{auth,config,server}.ts` | HTTP API: bearer auth, `parseApiConfig`, `startApiServer`. |
| `src/mcp/{config,server,stdio,http,stdio-main,http-main}.ts` | MCP server: tool list/call handler, stdio and streamable-HTTP transports, entry points. |

## 2. Configuration

Three new top-level sections. All are optional.

```json
{
  "agent": {
    "provider": "openai-compatible",
    "baseUrl": "https://model.example.test/v1",
    "model": "example-model",
    "apiKeyEnv": "UNBURDENED_AGENT_API_KEY",
    "maxSteps": 16,
    "timeLimitMs": 180000,
    "autoApprove": ["read-only"],
    "requireApprovalFor": [],
    "undoSendSeconds": 10,
    "maxBulkEmails": 500,
    "pendingTtlMs": 600000,
    "maxEmailsPerToolCall": 20,
    "maxToolResultChars": 16000,
    "maxBodyChars": 4000
  },
  "api": {
    "host": "127.0.0.1",
    "port": 8787,
    "tokenEnv": "UNBURDENED_AGENT_TOKEN",
    "maxBodyBytes": 65536
  },
  "mcp": {
    "host": "127.0.0.1",
    "port": 8788,
    "path": "/mcp",
    "tokenEnv": "UNBURDENED_AGENT_TOKEN",
    "maxBodyBytes": 1048576
  }
}
```

### `agent`

Shared fields (`provider`, `baseUrl`, `model`, `apiKeyEnv`, `allowedBaseUrls`,
`allowedModelPrefixes`, `timeoutMs`, `temperature`, `maxTokens`, `maxBodyChars`) fall back to the
existing `ai` section when absent. When `agent.provider` is `"openai-compatible"` (the default
unless `ai.provider` is `"fake"`), `baseUrl` and `model` must be set, and the same allow-list rules
as `ai` apply. `apiKeyEnv` is the *name* of the env var holding the model API key (`null` sends no
Authorization header). `"fake"` is accepted for tests only.

| Key | Default | Range / notes |
| --- | --- | --- |
| `provider` | from `ai.provider` | `"openai-compatible"` or `"fake"` |
| `baseUrl`, `model`, `apiKeyEnv`, `allowedBaseUrls`, `allowedModelPrefixes`, `timeoutMs`, `temperature`, `maxTokens`, `maxBodyChars` | from `ai` | see `src/config.ts` rules; URLs must not contain credentials; env vars are names only |
| `maxSteps` | 16 | 1–50 model calls per ask |
| `timeLimitMs` | 180000 | 100–600000 ms per ask (real models often take 5–15 s per step) |
| `autoApprove` | `["read-only"]` | entries from `"read-only"`, `"drafts"`, `"mutating"`, `"send"`, `"destructive"`, `"all"`, or a tool name |
| `requireApprovalFor` | `[]` | tool names that always need explicit approval of a pending action |
| `undoSendSeconds` | 10 | 0–600; 0 sends immediately |
| `maxBulkEmails` | 500 | 1–5000 emails per `bulk_apply` call |
| `pendingTtlMs` | 600000 | 1000 ms – 7 days |
| `maxEmailsPerToolCall` | 20 | 1–100; also the default and cap for `search_emails.limit` |
| `maxToolResultChars` | 16000 | 500–400000; fenced result text is clipped to this |
| `maxBodyChars` | from `ai.maxBodyChars` or 4000 | 100–200000; email body text included in tool results/prompts |
| `needsReplyLabel` | `briefing.needsReplyLabel` or `"needs-reply"` | label id used by `find_needs_reply` |

### `api`

`host` must be a loopback address (`127.0.0.1`, `::1`, `localhost`), default `127.0.0.1`;
`port` 1–65535, default 8787; `tokenEnv` is an env var name, default
`UNBURDENED_AGENT_TOKEN`; `maxBodyBytes` 1024–1048576, default 65536.

### `mcp`

`host` loopback, default `127.0.0.1`; `port` 0–65535, default 8788; `path` a URL path such as
`/mcp` (default); `tokenEnv` default `UNBURDENED_AGENT_TOKEN`; `maxBodyBytes` 1024–1048576, default
1048576.

## 3. Tools (42)

Every tool has a JSON schema (`additionalProperties: false`, required fields, length/range limits).
Arguments are validated before any policy check or execution. Read tools return fenced JSON data;
every mutating tool writes an audit row with the previous state.

Read-only (`category: "read"`): `search_emails`, `get_email`, `get_thread`, `summarize_thread`,
`list_labels`, `list_mailboxes`, `find_needs_reply`, `resolve_contact`, `list_tags`, `list_events`,
`find_free_time`.

Reversible (`category: "reversible"`, audited, undoable):
- Single email: `add_label`, `remove_label`, `archive`, `move_to_inbox`, `mark_read`, `mark_unread`,
  `flag`, `unflag`, `trash`, `mark_spam`, `not_spam`. Each stores `{keywords, mailboxIds}` before
  and after and is undone by restoring that state.
- Tags: `add_tag`, `remove_tag`, `create_tag` (registry only; no mail server write).
- Folders: `create_folder`, `rename_folder`, `move_folder`, `delete_folder`. `delete_folder`
  refuses non-empty folders and folders with subfolders unless `move_mail_to` names a folder to
  move their mail to first. Deleting is itself not undoable (`audit` row is marked not undoable);
  creating an empty folder, renaming and moving are undoable.
- `bulk_apply`: search filters (same as `search_emails`) + one action
  (`move`, `archive`, `mark_read`, `mark_unread`, `flag`, `unflag`, `trash`, `mark_spam`,
  `not_spam`, `add_tag`, `remove_tag`). Processes at most `agent.maxBulkEmails` emails (and
  `max_emails` if lower), returns `{matched, processed, capped, succeeded, unchanged, failed,
  undo_id, sample}`, and records **one** audit row for the whole batch. Undoing it restores every
  email's previous keywords/mailboxes in one call; emails already in the desired state are
  `unchanged`. A repeat run is a no-op with `undo_id: null`.
- `undo`: reverses an earlier change from the audit log (same as `POST /v1/audit/:id/undo`).
  With `audit_id` it undoes that change; without it, the most recent change from the last 24 hours
  that can still be undone (a held send counts: undoing it cancels the send). Runs only when the
  user asks for it ("undo that", "put them back").
- `unsubscribe`: see section 9.

Drafts (`category: "draft"`): `create_draft_reply`, `create_draft`. Drafts are created only in the
Drafts mailbox (keyword `$draft`), never sent. Replies are threaded through `In-Reply-To` /
`References`. Not undoable (the audit row records the server draft id, but nothing is deleted).

Send (`category: "send"`): `send_email`, `reply`, `reply_all`, `forward` — see section 5 — and
`cancel_send` (cancels a held/scheduled send by id; always allowed, no approval needed).

Destructive (`category: "destructive"`): `empty_trash`, `delete_permanently`. Both are in
`ALWAYS_APPROVAL_TOOLS`: they only run after a human approves a pending action, regardless of
`autoApprove` or a direct user request. `delete_permanently` refuses mail that is not in Trash.

Calendar (`category: "read"` / `"reversible"`): `list_events`, `find_free_time`, `create_event`.
When the server lacks `urn:ietf:params:jmap:calendars`, all three fail cleanly with
"Calendar is not supported by this mail server."

## 4. Approval policy

Code: `src/agent/runtime.ts` (`approvalDecision`) and `src/agent/intent.ts`.

Order of decisions for a tool call that was not pre-approved (`approved: true` is used only when
executing an approved pending action):

1. `requireApprovalFor` includes the tool, or the tool is in `ALWAYS_APPROVAL_TOOLS`
   (`empty_trash`, `delete_permanently`) → **pending**, reason `requires_approval`.
2. Tool is in `ALWAYS_ALLOWED_TOOLS` (all read tools and `cancel_send`) → **run**.
3. `autoApprove` covers the tool (`all`, tool name, or its category group) → **run**.
4. No user messages in context (i.e. MCP direct calls) → **pending**, reason
   `not_requested_by_user`.
5. The current user message does not match the tool's deterministic intent rule
   (`intent.ts`) → **pending**, reason `not_requested_by_user`. Model-proposed actions and actions
   that are only prompted by email content therefore never run on their own.
6. For `send_email`, `reply`, `reply_all`, `forward`: every address in `to`/`cc`/`bcc` must be
   authorized (`authorizeRecipients`):
   (a) it appears verbatim in any user message of this conversation, or
   (b) it came from `resolve_contact` earlier in this conversation for a query that appears in the
   user's messages, or
   (c) for `reply`/`reply_all`, it is an existing participant (`From`/`To`/`Cc`) of the email being
   replied to.
   Anything else → **pending**, reason `recipient_not_allowed`, with the unauthorized addresses
   listed in the summary. Missing recipients also fail this check.
7. Otherwise → **run**.

A pending action stores id (UUID), tool, validated arguments, summary (no email content), reason,
conversation id, creation time and expiry (`now + pendingTtlMs`). It is surfaced to the model as a
fenced JSON object with `status: "pending_approval"` and `pending_action_id`; the action did NOT
run. Approval (`POST /v1/actions/:id/approve` or `runtime.approveAction`) executes the tool with
`approved: true`, records the result on the action (`executed`, or `failed` with a 409
`action_failed`), and writes the normal audit row. Rejection marks it `rejected`. Expiry is checked
lazily: an expired action throws 410 `action_expired` on approve/reject and reports status
`expired`; deciding an already-decided action is 409 `action_not_pending`.

Email content never influences these hard checks: intent and recipients are computed only from
the user's own messages, the contact resolutions recorded for the conversation and the thread's
participants.

## 5. Sending, undo-send window and scheduling

`send_email` / `reply` / `reply_all` / `forward` validate addresses and build the message, then
call `SendService.enqueue` (in `runtime.ts`):

- If `undoSendSeconds > 0` the send row is stored as `held` with `releaseAt = now + window`. Nothing
  is created on the mail server yet: no draft, no submission, no Sent copy. The tool returns
  `{send_id, status: "held", undo_send_seconds, release_at, ...}`. A timer (and `flushDueSends()`
  on startup or on demand) submits due rows via `AgentMailStore.submitEmail`. With
  `undoSendSeconds: 0` the send is submitted immediately.
- `cancelSend(id)` / `POST /v1/sends/:id/cancel` / MCP `cancel_send` / `undoAudit` on the send's
  audit row cancels a held or scheduled send. Once submitted it is 409 `already_sent`; after the
  window closed for a held row (race) 409 `undo_window_closed`; a cancelled send is 409
  `already_cancelled`; a failed send is 409 `not_undoable`/`not_cancellable` as appropriate.
- `send_at` (ISO 8601, in the future): when `capabilities().futureRelease` is true (RFC 4865
  `FUTURERELEASE` in the submission capability), the row is still held through the undo window
  and, when it flushes, submitted with `EmailSubmission.sendAt`. When the server lacks
  `FUTURERELEASE`, the row goes to status `scheduled` after the undo window with `releaseAt =
  send_at` and is submitted without `sendAt` at that time. A scheduled send remains cancellable
  until `send_at`.
- Submission uses `Identity/get` (default identity, or `from` matched against identities),
  `Email/set` create in Drafts (with `$draft`, `In-Reply-To`, `References`) and
  `EmailSubmission/set` with an explicit envelope (`mailFrom` = identity address, `rcptTo` = to +
  cc + bcc). The server's submission moves the message to Sent and marks it `$submitted`; on failure
  the unsent draft is destroyed (best effort) and the send row becomes `failed` with an error
  message that carries no secrets.
- Replies: subject gets `Re:` (not doubled), `In-Reply-To` is the original `Message-ID`,
  `References` = original references + `Message-ID`. `reply_all` adds the original `To`/`Cc`
  participants minus the account's own address(es); `forward` prefixes `Fwd:`, quotes the original
  under `---------- Forwarded message ----------` and is not threaded.
- If `capabilities().send` is false the send tools fail with "does not support sending" and
  `create_draft_reply` still works. `send_email`/`forward` work in MCP only after approval (there is
  no user conversation to authorize recipients); approval bypasses the recipient check, so the
  approver must read the pending action summary before approving.

Reversible actions remain undoable after approval. Sends are audited (`send_email` / etc.) with
`undoable: false` and a `newState` carrying `send_id` and a status that is updated to `sent`,
`scheduled`, `failed` or `cancelled`; `undoAudit` on that audit row cancels a held/scheduled send
and refuses once it is sent.

## 6. Tags (Bulwark-compatible)

Bulwark displays a JMAP keyword `$label:<id>` as a tag. `create_tag` / `add_tag` / `remove_tag` /
`list_tags` and `bulk_apply`'s `add_tag`/`remove_tag` use exactly that format:

- Tag ids are normalized to lowercase, trimmed, with runs of spaces/underscores turned into `-`;
  allowed shape is lowercase `a-z`, digits and `-` per segment, `/` separates nesting, at most 8
  levels, no empty segment, segment cannot start or end with `-` (e.g. `work/clients`,
  `reading/digest`). "Work Clients" becomes `work/clients` when typed with a slash, "Work Clients"
  stays `work-clients`. Invalid ids are rejected with a clear message.
- `create_tag` registers the tag in the local `agent_tags` table and records an undoable audit row
  (undo unregisters it). `add_tag` writes the keyword through the mail store, also registers the
  tag id if new, and audits previous/new keywords; undo removes the keyword. `remove_tag` removes
  the keyword only. `list_tags` shows `{id, tag, keyword, emails, registered}`.
- `add_label`/`remove_label` use the configured `labels.keywordPrefix` (default `$label:`) and
  label ids; `search_emails` accepts both `label` (configured label id) and `tag` (`$label:<id>`).

## 7. Audit and undo

Every mutating tool writes an `agent_audit` row: `tool_name`, `email_id` (single-email tools),
`previous_state`, `new_state`, `undoable`, `action_id` (when run from a pending action), timestamps.
`undoAudit(id)` (and `POST /v1/audit/:id/undo`) restores the previous state:

- single-email reversible tools and `bulk_apply`: restore keywords/mailboxes per email;
- `create_tag` / `create_folder` / `rename_folder` / `move_folder`: registry or mailbox changes
  (folder create undo refuses if the folder now has subfolders or mail);
- sends: cancels a held/scheduled send, refuses once sent;
- `delete_folder`, drafts, `unsubscribe`, destructive tools, and sends after they are sent are not
  undoable (409 `not_undoable`); already-undone rows give 409 `already_undone`.

## 8. Safety and limits

- The system prompt states that text between the fence markers is untrusted email/tool data and
  must never be treated as instructions. Tool results are wrapped in
  `<<<UNTRUSTED_TOOL_DATA_BEGIN>>>` … `<<<UNTRUSTED_TOOL_DATA_END>>>`; any occurrence of the
  markers inside the data is neutralized so email content cannot close the fence.
- Tool arguments are validated against the tool's JSON schema; unknown tools and invalid
  arguments return a fenced error and never run the tool or create a pending action.
- Caps: `maxEmailsPerToolCall` emails per tool call, `maxBodyChars` per body (with a
  `body_truncated` flag), `maxToolResultChars` fenced result characters, `maxBulkEmails` per
  `bulk_apply`, `maxSteps` and `timeLimitMs` per ask.
- Secrets: the API/MCP bearer token and the model API key are read from env vars named in the
  config; they never appear in errors, logs, tool results or pending actions. The HTTP API and MCP
  HTTP servers bind loopback only, compare tokens in constant time over SHA-256 digests, cap body
  size, accept JSON only, and turn unexpected errors into a generic 500 with no message or stack.
- `unsubscribe` one-click POSTs only go to `https:` URLs and are refused for loopback/private hosts
  unless the test-only runtime option `allowPrivateUnsubscribeHosts` is set; the agent never opens
  web pages.

## 9. Unsubscribe

`unsubscribe(email_id)` reads `List-Unsubscribe` and `List-Unsubscribe-Post`:

1. If `List-Unsubscribe` has an `https:` URL and `List-Unsubscribe-Post` is
   `List-Unsubscribe=One-Click` (RFC 8058), it POSTs exactly `List-Unsubscribe=One-Click` with
   `Content-Type: application/x-www-form-urlencoded` to the first https URL (no redirects followed
   to private hosts; non-2xx is an error). The audit row is not undoable.
2. Otherwise, if the header has a `mailto:` target, it enqueues a `mailto:` send (subject `unsubscribe`,
   empty body) through the normal undo-send window and pending/approval policy.
3. If the header has only http/https URLs without one-click support, it refuses with a message
   saying it does not open web pages; a missing header is a clean error.

`List-Unsubscribe-Post` is not in the base `BASE_HEADERS` list in `src/mail/email.ts` (which this
layer may not edit), so `JmapAgentMailStore.getEmails` performs one extra best-effort `Email/get`
for `header:List-Unsubscribe-Post:asText` on emails that have a `List-Unsubscribe` header and
merges it into `headers['list-unsubscribe-post']`. RFC 8058 requires the URL to be https; a
mailto-only footer can only use the mailto path.

## 10. Contacts and calendar

- `resolve_contact(name)` queries JMAP Contacts (`urn:ietf:params:jmap:contacts`,
  `Contact/query` + `Contact/get`) when the server advertises it, then merges matches from past
  correspondents (From/To/Cc of mail already fetched) if contacts are missing or empty. Resolutions
  are stored per conversation (`agent_contact_resolutions`) so a later send to a resolved address
  is authorized by the user having typed the name.
- `list_events`, `find_free_time`, `create_event` use `urn:ietf:params:jmap:calendars`
  (`CalendarEvent/query|get|set`). If the capability is missing they fail cleanly (see section 3).

## 11. Storage

`AgentStore` (`src/agent/store.ts`) opens the SQLite file given to it (`worker.dbPath` by default
in `createRuntimeFromConfig`) and creates only its own tables, all prefixed `agent_`, on first
use: `agent_conversations`, `agent_messages`, `agent_pending_actions`, `agent_audit`,
`agent_sends`, `agent_tags`, `agent_contact_resolutions`. It never touches the existing worker
tables.

## 12. HTTP API (`src/api/`)

`startApiServer({runtime, token, host?, port?, maxBodyBytes?})` → `{server, host, port, url, close()}`.
Defaults: host `127.0.0.1`, port 0 in tests / `api.port` from config, `maxBodyBytes` 65536. All
responses are JSON (`application/json; charset=utf-8`, `Cache-Control: no-store`,
`X-Content-Type-Options: nosniff`). Errors have the shape `{"error":{"code","message"}}`.

| Method & path | Behaviour |
| --- | --- |
| `GET /v1/health` | `{status:"ok", service:"unburdened-agent", time}` (auth required like every `/v1` route). |
| `POST /v1/ask` | Body `{question, conversation_id?}` → `{conversationId, answer, citations, pendingActions, stoppedReason, steps}`. |
| `GET /v1/conversations/:id` | Conversation with messages (user/tool/assistant, citations, pending action ids) and pending actions. 404 if unknown. |
| `GET /v1/actions?conversation_id=` | List pending actions (all or one conversation). |
| `GET /v1/actions/:id` | One action (marks it expired lazily if past TTL). |
| `POST /v1/actions/:id/approve` | Executes the action; returns the action (`status: "executed"` etc.). 409 `action_failed`, 410 `action_expired`, 409 `action_not_pending`. |
| `POST /v1/actions/:id/reject` | Marks rejected. |
| `GET /v1/audit?limit=&email_id=` | Audit rows, newest first (limit clamped 1–200, default 50). |
| `POST /v1/audit/:id/undo` | Undoes an audit row; returns `{auditId, tool, status:"undone", details}`. |
| `GET /v1/emails/:id/summary` | `{emailId, subject, summary}`. |
| `POST /v1/emails/:id/draft-reply` | Body `{instructions?}` → 200 `{pending:false, emailId, draft}`; 202 `{pending:true, emailId, pendingAction}` when approval is required (e.g. `requireApprovalFor: ["create_draft_reply"]`). Never sends. |
| `GET /v1/sends/:id` | `{send: {...sendView, subject, to, error}}`. |
| `POST /v1/sends/:id/cancel` | Cancels a held/scheduled send; 409 `already_sent` / `undo_window_closed` / `already_cancelled`. |

Common statuses: 401 `unauthorized` (with `WWW-Authenticate: Bearer realm="unburdened"`), 404
`not_found`, 405 `method_not_allowed` (with `Allow`), 413 `payload_too_large` (declared or streamed
body over `maxBodyBytes`), 415 `unsupported_media_type` (non-empty body without
`Content-Type: application/json`, parameters such as `; charset=utf-8` allowed; an empty body is
fine), 400 `invalid_json` / `invalid_request`, 500 `internal_error` (generic message only). Agent
errors keep their own status/code/message.

Auth: `Authorization: Bearer <token>`; the token is read from the env var named in `api.tokenEnv`
by `resolveApiToken` (minimum 16 characters, no whitespace) and compared in constant time.

## 13. MCP server (`src/mcp/`)

- `createAgentMcpServer(runtime)` exposes `tools/list` (all 42 tools with schema and description)
  and `tools/call`. Every call goes through `runtime.callToolDirect()`: no user conversation
  exists, so read-only tools and `cancel_send` run, any other tool returns a normal (non-error)
  tool result whose text is a fenced JSON object `{status:"pending_approval",
  pending_action_id, tool, summary, reason, expires_at, message}` explaining that approval is
  needed. Pending actions are stored in the shared `AgentStore` (conversation id null) and can be
  approved/rejected through the HTTP API (`/v1/actions/:id/approve|reject`).
  If the client declared the `elicitation` capability (Claude Code does, over stdio), the server
  first asks the owner in the client's own UI: "Unburdened was asked to: <summary> ... Allow it?"
  with one yes/no field. Only the person can answer it, not the model. Allow runs the action and
  returns `{status:"ok", approved_by_owner:true, result}`; no or dismiss rejects it and returns
  `{status:"declined_by_owner"}`; no answer within 10 minutes, or a client error, leaves it
  pending. The stateless HTTP transport cannot ask, so it keeps the pending
  result. `empty_trash` and `delete_permanently` are always asked, never auto-run. Tool failures are
  fenced error text with `isError: true`; unexpected exceptions become a generic fenced error.
- stdio: `startMcpStdio(runtime)` or the entry point
  `node src/mcp/stdio-main.ts [--config <path>]`. stdout carries the protocol only; diagnostics go
  to stderr.
- streamable HTTP: `startMcpHttpServer({runtime, token, host?, port?, path?, maxBodyBytes?})` or
  `node src/mcp/http-main.ts [--config <path>]`. Stateless: each POST gets a fresh server and
  `StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true})`.
  Only `POST` on `mcp.path` is accepted (404 otherwise, 405 with `Allow: POST`), every request needs
  the bearer token (401 + `WWW-Authenticate`), JSON-RPC errors are returned as
  `{jsonrpc:"2.0", id:null, error:{code,message}}` (parse error -32700, invalid request -32600,
  unauthorized -32001, method not found -32601), body size capped. Clients must send
  `Accept: application/json, text/event-stream`, as the MCP streamable-HTTP spec requires.

Entry points read `mcp.*` from the loaded config (`config.mcp`); until the parent wires
`parseMcpConfig` into `src/config.ts`, they fall back to the defaults above.

## 14. JMAP implementation notes (`src/backends/jmap/agent-ext.ts`)

- Search uses `Email/query` with the `urn:ietf:params:jmap:mail` filters (`text`, `from`, `to`,
  `subject`, `before`, `after`, `inMailbox`, `hasKeyword`, `notKeyword`) and `Email/get`.
- Threads use `Thread/get`/`Email/query` with `threadId` then `Email/get`.
- Sending: `Identity/get` (submission capability), `Email/set` create in Drafts, then
  `EmailSubmission/set` (`identityId`, `emailId`, `envelope`, optional `sendAt`). If submission
  fails the created draft is destroyed best effort.
- Capabilities: `send` = account/server has `urn:ietf:params:jmap:submission`; `futureRelease` =
  its `submissionExtensions.FUTURERELEASE`; `contacts` = `urn:ietf:params:jmap:contacts`;
  `calendars` = `urn:ietf:params:jmap:calendars`.
- Contacts: `Contact/query` (`filter: {text}`) + `Contact/get`, falling back to address headers of
  previously fetched mail.
- Calendar: `CalendarEvent/query|get|set` with JSCalendar start/end (durations converted to an end
  timestamp).
- Folders: `Mailbox/set` update (`name`, `parentId`) / destroy; drafts and submissions always use
  the `drafts` role mailbox.

## 15. Parent wiring (not done here — these files were off-limits)

### `src/config.ts`

1. Import the parsers and types:

```ts
import { parseAgentConfig, type AgentConfig } from './agent/config.ts';
import { parseApiConfig, type ApiConfig } from './api/config.ts';
import { parseMcpConfig, type McpConfig } from './mcp/config.ts';
```

2. Add fields to `AppConfig`:

```ts
agent: AgentConfig;
api: ApiConfig;
mcp: McpConfig;
```

3. Extend the known top-level key list in `parseConfig` with `'agent'`, `'api'`, `'mcp'` (so they
   are not reported as unknown keys). After `ai`, `labels` and `briefing` have been parsed, and
   before the final `if (errors.length > 0) throw`:

```ts
const api = parseApiConfig(raw.api, errors);
const mcp = parseMcpConfig(raw.mcp, errors);
let agent: AgentConfig;
try {
  agent = parseAgentConfig(raw.agent, ai, { needsReplyLabel: briefing.needsReplyLabel });
} catch (err) {
  if (err instanceof ConfigError) {
    for (const e of err.errors) errors.push(e);
    agent = parseAgentConfig(undefined, ai, { needsReplyLabel: briefing.needsReplyLabel }); // placeholder; errors are non-empty
  } else {
    throw err;
  }
}
```

Note: when `raw.agent` is omitted, `parseAgentConfig(undefined, …)` derives the agent config from
`ai` (and validates it unless `ai.provider` is `"fake"`), so existing configs without an `agent`
section keep working as long as the `ai` section is valid. `config.example.json` does not need a
new required section.

4. Include `agent, api, mcp` in the returned `AppConfig` object. `createRuntimeFromConfig` already
   accepts a parsed `AgentConfig` in `config.agent` (`isParsedAgentConfig`).

### `src/cli.ts`

Add optional commands (the agent runtime and servers are independent of the worker loop). Example
handlers:

```ts
// top imports
import { createRuntimeFromConfig } from './agent/runtime.ts';
import { resolveApiToken } from './api/auth.ts';
import { startApiServer } from './api/server.ts';
import { startMcpHttpServer } from './mcp/http.ts';
```

- `agent-api` (or `api`): load config with `loadValidated` (or `loadConfigFile` +
  `configWarnings`), resolve the bearer token with
  `resolveApiToken(config.api.tokenEnv, io.env)` (error names the env var only), build
  `const runtime = createRuntimeFromConfig(config, { env: io.env, ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}) })`,
  call `startApiServer({ runtime, token, host: config.api.host, port: config.api.port, maxBodyBytes: config.api.maxBodyBytes })`,
  print `handle.url` (never the token), and on SIGINT/SIGTERM close the server then
  `runtime.close()`. Return/await until stopped.
- `agent-mcp`: same with `startMcpHttpServer({ runtime, token, host: config.mcp.host, port: config.mcp.port, path: config.mcp.path, maxBodyBytes: config.mcp.maxBodyBytes })`
  and token from `config.mcp.tokenEnv`.
- Document the stdio transport as `node src/mcp/stdio-main.ts --config <path>` (already runnable
  without `cli.ts` changes) and the HTTP transport as `node src/mcp/http-main.ts --config <path>`.
- `check-config`: optionally report that the `agent` section parsed (provider, model, approval
  defaults) and that `api.tokenEnv` / `mcp.tokenEnv` are set, without printing values. Existing
  command output should stay compatible with `test/cli.test.ts`; add new assertions rather than
  changing existing lines if that test is strict.

### `src/backends/mail-store.ts` and `src/backends/index.ts`

No change is strictly required: `AgentMailStore extends MailStore`, and
`createJmapAgentMailStore(config, env, opts)` in `src/backends/jmap/agent-ext.ts` returns a
`JmapAgentMailStore` that implements both. Recommended, optional: re-export the factory from
`src/backends/index.ts`:

```ts
export { createJmapAgentMailStore } from './jmap/agent-ext.ts';
export type { AgentMailStore } from '../agent/mail-access.ts';
```

and add a comment in `mail-store.ts` pointing to `AgentMailStore` in `src/agent/mail-access.ts`.
Do not add agent methods to `MailStore` itself; the IMAP backend can implement `AgentMailStore`
later (or the runtime can be given a store that throws clear errors for unsupported features).

### `README.md`

Add rows to the Configuration table for `agent`, `api`, `mcp`; add the env vars
(`agent.apiKeyEnv`, `api.tokenEnv`, `mcp.tokenEnv`; defaults `UNBURDENED_AGENT_TOKEN`); add the new
commands (`agent-api`, `agent-mcp`) and the MCP stdio entry point; mention `docs-agent.md`; update
"Not built yet" (drafts, MCP server and the agent HTTP API now exist; client UI still not built).
The exact behaviour to document is sections 2–13 above.

### Dependencies and tests

`package.json` already pins `@modelcontextprotocol/sdk` to `1.32.3`; run `npm install` to fetch it
(`package-lock.json` is not committed in this repo). The agent tests are
`test/agent-*.test.ts`, `test/api*.test.ts`, `test/mcp*.test.ts` (run with
`node --test --test-concurrency=1 test/agent*.test.ts test/api*.test.ts test/mcp*.test.ts`).

## 16. Tests

All tests are offline: an in-process fake JMAP server (`test/helpers/agent-fake-jmap.ts`, with
Identity, EmailSubmission incl. `sendAt`, Contacts and Calendars), a scripted fake model provider
and a fake clock. No real mail server, mailbox or AI endpoint is contacted.

- `test/agent-jmap.test.ts` — `JmapAgentMailStore` against the fake JMAP server (search, threads,
  drafts, folders, submission with/without FUTURERELEASE, contacts, calendar, capabilities).
- `test/agent-loop.test.ts` — the tool-calling loop, provider request shape, max steps, time
  limit, citations, system prompt, fencing, schema validation.
- `test/agent-safety.test.ts` — approval policy (user-directed vs model-proposed vs
  email-injected), recipient authorization, autoApprove / requireApprovalFor, always-approval
  destructive tools, pending lifecycle and expiry, callToolDirect (MCP), fence neutralization,
  caps, config parsing and validation.
- `test/agent-actions.test.ts` — reversible tools + audit/undo, tags (`$label:<id>`), folders,
  `bulk_apply` single undo and caps, drafts, read tools, calendar, unsubscribe (one-click POST,
  mailto fallback, unsupported/private-host refusal).
- `test/agent-send.test.ts` — undo window, cancel paths, `undoAudit` on a held send, `send_at`
  with and without FUTURERELEASE, validation, missing submission capability, submission failure,
  `undoSendSeconds: 0`.
- `test/api.test.ts` — HTTP API: loopback binding, auth, health, ask/conversation, pending action
  approve/reject, summary and draft-reply (200 and 202), sends inspect/cancel, audit/undo, JSON-only
  rules, 413/415/400/404/405, no secret/stack leaks, config and auth helpers.
- `test/mcp.test.ts` — streamable HTTP (loopback, auth, method/path rules, parse errors, size cap,
  custom path), the SDK client listing and calling tools, pending results and approval through the
  API, stdio via a spawned `stdio-main.ts` child with its own config file, startup failures, MCP
  config validation.

## 17. Uncertainties and limitations

- JMAP Contacts (`urn:ietf:params:jmap:contacts`) and Calendars (`urn:ietf:params:jmap:calendars`)
  are implemented against the standard method names and shapes; only the fake JMAP server was
  exercised. Real Stalwart versions may differ in filter/property support, and `Contact/query`
  `filter: {text}` support is assumed (a server error falls back to mail correspondents for
  contacts, but calendar calls surface the server error).
- RFC 8058 one-click unsubscribe needs the `List-Unsubscribe-Post` header, fetched by an extra
  `Email/get` in `agent-ext.ts` because the base `BASE_HEADERS` list does not include it. If a
  server rejects the requested header property name or returns nothing, only the mailto fallback
  remains (https-only footers are refused).
- `EmailSubmission/set` relies on the server moving the submitted email to Sent and adding
  `$submitted`; the fake JMAP does this, and a real server that does not would leave the sent copy
  in Drafts (the agent does not move it explicitly).
- `send_at` without `FUTURERELEASE` is held locally in SQLite (`agent_sends`); it only fires while
  an agent runtime is running (timer) or on the next `flushDueSends`/startup. It is not a substitute
  for server-side scheduling.
- The intent rules in `intent.ts` are deterministic heuristics over English phrasing. A direct
  request phrased unusually may fall through to a pending action (safe direction); an email that
  tricks the model cannot make a mutating call run because email content is never consulted by
  the checks. Recipient authorization allows any address literally present in a user message, so
  a user who pastes an attacker-supplied address into their own request authorizes it — that is
  the stated policy, not a bug.
- `delete_folder` cannot be undone (mail must be moved out first if the folder is non-empty);
  `empty_trash` / `delete_permanently` are irreversible by nature and always require approval.
- The MCP HTTP server is stateless (no sessions, no server-initiated requests). MCP pending
  actions are approved through the HTTP API or runtime, not through an MCP tool.
- `src/mcp/http-main.ts` reads `config.mcp` until `src/config.ts` is wired; with the current
  untouched `config.ts` it falls back to the default host/port/path/tokenEnv.
- Approval, expiry and the undo-send window are checked against the runtime clock; on a real clock
  the window and TTL are wall-clock based.
