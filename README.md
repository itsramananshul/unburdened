# Unburdened

**Less email.
More human.**

An intelligent inbox that gives you your time back.

Open source. Self-hosted. Unrestricted.

Unburdened is a self-hosted alternative to Superhuman. It runs next to your own mail server and uses your own AI model.

## What works today

The engine: a background worker that connects to a mail server and labels incoming and older mail with AI, with no
mail client open. It keeps all of its own state in a local SQLite database and writes results back to the mail
server as ordinary mail data, so every mail client sees them.

The first part is the labels core: rules-first classification with an optional AI model, backfill with a
dry-run report, an audit log, undo, and learning from manual corrections.

## How it works

- **Backend interface.** Every mail-server operation goes through one small interface,
  `MailStore` (`src/backends/mail-store.ts`): list/create mailboxes, query emails, get emails, get
  changes since a state, set keywords, add/remove mailbox membership, and watch for changes. The
  worker, jobs, classifier, audit/undo and corrections only use that interface. The JMAP backend
  lives in `src/backends/jmap/`.
- **IMAP is planned.** An IMAP backend (for Dovecot, Gmail and others) will be added in
  `src/backends/imap/` and selected in `src/backends/index.ts`; nothing outside `src/backends/` needs
  to change. IMAP is not implemented yet.
- **Labels.** Each configured label has an id such as `career/interviews` and is stored as a JMAP
  keyword `$ai/career/interviews`. By default the email is also added to a real mailbox mirroring the
  label hierarchy, e.g. `AI/Career/Interviews` (`apply.mirrorMailboxes`, `apply.mailboxRoot`). Emails
  may carry several labels. The worker never makes a label exclusive, never removes an email from
  Inbox or any mailbox it did not add it to, never deletes emails, never deletes mailboxes, and never
  sends mail.
- **Rules first.** Deterministic rules in the config file are evaluated before the model. A rule that
  matches labels the email immediately and always wins over the model for the same label. Matching
  uses only envelope/header fields (from, to, subject, List-Id, configured headers), never the body.
- **Then the model.** Remaining labels are suggested by an OpenAI-compatible chat completions
  endpoint (`ai.baseUrl`, `ai.model`). The model must return strict JSON; unknown labels, labels below
  their confidence threshold, suppressed labels and excess labels are rejected with a recorded
  reason. Every model call is stored in the database with provider, model, prompt version, raw
  output, accepted and rejected labels. Email bodies, headers and model output are treated as
  untrusted data: they are fenced with markers in the prompt and can never select anything outside
  the configured label list.
- **Sync.** The worker keeps stored JMAP states for emails and mailboxes, uses `Email/changes` and
  `Mailbox/changes` for incremental sync, listens to the session's push event source (`EventSource`)
  when the server offers one, and falls back to a periodic full reconciliation if changes cannot be
  calculated. An initial sync only mirrors existing mail; it does not label anything.
- **Jobs.** Each email is classified by a durable job in SQLite (`node:sqlite`) keyed by email id and
  content hash, with retries, exponential backoff and crash-safe recovery of pending changes.
- **Backfill.** Classifies older mail in batches. `--dry-run` writes a report (counts per label plus
  samples and planned changes) and changes nothing. Real runs get a run id.
- **Audit and undo.** Every applied change records the email id, previous and new keywords and
  mailbox ids, the reason and the run id. `undo <run-id>` removes exactly the keywords and mailbox
  memberships that run added, skips emails the user changed since, and never deletes mailboxes.
- **Corrections.** When the user removes or adds one of our labels (`$ai/...`) by hand, the next sync
  detects it from `Email/changes`, stores it, and passes recent corrections to the model as few-shot
  examples. A label the user removed from an email is never added back to that email.

## Requirements

- Node.js 26 or newer (the code runs directly from TypeScript source using Node's type stripping, and
  uses the built-in `node:sqlite` module).
- No npm dependencies; nothing to install.
- A JMAP mail account (RFC 8620 / RFC 8621) and, unless all mail is covered by rules, an
  OpenAI-compatible chat completions endpoint (for example a local Ollama server or your own
  gateway).

## Quick start

```sh
cp config.example.json unburdened.config.json
# edit unburdened.config.json: JMAP URL, AI endpoint and model, labels, rules
export UNBURDENED_JMAP_USER='worker@example.com'
export UNBURDENED_JMAP_PASS='...'              # or use bearer auth, see below
export UNBURDENED_API_KEY='...'                # only if ai.apiKeyEnv names it
node src/cli.ts check-config
node src/cli.ts sync --once                 # first run mirrors existing mail, labels nothing
node src/cli.ts backfill --dry-run          # report only, changes nothing
node src/cli.ts backfill                    # label older mail; prints the run id
node src/cli.ts undo 2                      # optional: undo everything run 2 added
node src/cli.ts sync                        # run the worker until Ctrl+C
```

`config.example.json` is committed; `unburdened.config.json` and the SQLite database are git-ignored.

## Configuration

The config file is JSON only. It never contains secrets, only the **names** of environment variables
that hold them. Paths in the config (`worker.dbPath`, `backfill.reportDir`) are resolved relative to
the config file's directory.

Top-level sections:

| Section | Purpose |
| --- | --- |
| `jmap` | Mail server URL and auth. `baseUrl`, `auth` (`{ "type": "basic", "userEnv": "...", "passEnv": "..." }` or `{ "type": "bearer", "tokenEnv": "..." }`), optional `accountId`, `requestTimeoutMs` (20000), `reconcileIntervalMs` (300000), `reconnectMinMs` (1000), `reconnectMaxMs` (30000). |
| `ai` | Model endpoint. `provider` is `"openai-compatible"` (or `"fake"`, for tests only). `baseUrl`, `model`, `apiKeyEnv` (name of the env var holding the API key, default `UNBURDENED_API_KEY`; `null` sends no `Authorization` header, e.g. for a local Ollama at `http://localhost:11434/v1`), optional `allowedBaseUrls` and `allowedModelPrefixes` allow-lists, `promptVersion`, `maxBodyChars` (4000), `timeoutMs` (60000), `temperature` (0), `maxTokens`, `responseFormat` (true). |
| `labels` | `keywordPrefix` (e.g. `"$ai/"`), `defaultMinConfidence`, `maxLabelsPerEmail`, hierarchical `categories` (`id`, `name`, `description`, optional `minConfidence`, `children`) and cross-cutting `crossCutting` labels. A child's label id is `parent/child`, e.g. `career/interviews`. |
| `rules` | Deterministic rules: `{ "id", "labels": [...], "match": { "from" | "to" | "subject" | "listId" | "header": { "name", "value" } }, "note" }`. Matchers are a plain string (case-insensitive substring), or `{ "contains": "..." }`, `{ "equals": "..." }` (trimmed, case-insensitive), `{ "regex": "...", "flags": "i" }` (flags default to `i`). `header` may be one object or a list; `match.body` is not allowed. |
| `apply` | `mirrorMailboxes` (default true) and `mailboxRoot` (default `"AI"`). |
| `worker` | `dbPath` (default `unburdened.db`), `maxAttempts` (3), `retryBaseMs` (1000), `retryMaxMs` (60000). |
| `backfill` | `batchSize` (20), `reportDir` (default `reports`), `sampleSize` (5), `defaultLimit`. |
| `corrections` | `fewShotLimit` (8), how many recent corrections are passed to the model. |

AI allow-lists are optional. When `ai.allowedBaseUrls` or `ai.allowedModelPrefixes` are set,
`check-config` and startup refuse any `ai.baseUrl` / `ai.model` outside them.

## Environment variables

Only names are configured; values are read from the process environment inside the program and are
never printed, logged or stored.

| Variable | When |
| --- | --- |
| `UNBURDENED_CONFIG` | Optional path to the config file (default `./unburdened.config.json`). `--config <path>` overrides it. |
| Names in `jmap.auth` (example: `UNBURDENED_JMAP_USER`, `UNBURDENED_JMAP_PASS`, or `UNBURDENED_JMAP_TOKEN` for bearer auth) | Always required. |
| Name in `ai.apiKeyEnv` (default `UNBURDENED_API_KEY`) | Required for `openai-compatible` unless `ai.apiKeyEnv` is `null`. |

`check-config` reports whether each required variable is set, without showing values.

## Commands

Run with `node src/cli.ts <command>` (or `npm run cli -- <command>`). Global options: `--config <path>`,
`--help`.

| Command | What it does |
| --- | --- |
| `sync [--once]` | Run the worker: push events, incremental sync, periodic reconciliation and job draining. `--once` runs a single cycle and exits. |
| `backfill [--dry-run] [--since <ISO date>] [--limit <n>]` | Classify older mail in batches, newest first. `--dry-run` writes a JSON report under `backfill.reportDir` with counts per label, samples and planned changes, and changes nothing on the server. `--since` only looks at mail received after that time; `--limit` caps the number of emails. |
| `undo <run-id>` | Remove exactly the keywords and mailbox memberships a backfill run added. Emails changed by the user since (for example one of the added keywords is gone) are skipped. Never deletes mailboxes. Dry runs and undo runs cannot be undone again. |
| `runs [--limit <n>]` | List recorded runs (sync, backfill, undo) with kind, status and summary. |
| `explain <email-id>` | Show the local record for one email: mirror, latest decision, accepted and rejected labels with reasons, stored model outputs, audit log, corrections and suppressed labels. Makes no network calls. |
| `check-config` | Validate the config file, check the AI allow-lists and report which env vars are set. |

## Backends

`src/backends/mail-store.ts` defines the `MailStore` interface and neutral mailbox/email types
(`src/mail/email.ts`). The JMAP implementation is in `src/backends/jmap/`:

- `client.ts` – JMAP session discovery and method calls
- `store.ts` – `JmapMailStore`, the `MailStore` implementation, and auth setup
- `convert.ts` – JMAP objects to the neutral email/mailbox model
- `push.ts` – `EventSource` push listener used for `watchChanges`

`src/backends/index.ts` chooses the backend from the config. **IMAP is planned**; it will live in
`src/backends/imap/` and implement the same `MailStore` interface.

## Tests

```sh
node --test                              # everything
node --test --test-concurrency=1         # same, one file at a time (lower memory)
node --test test/e2e.test.ts             # just the end-to-end scenario
```

Tests run entirely offline against an in-process fake JMAP server (`test/helpers/fake-jmap-server.ts`)
and a deterministic fake model provider, using made-up `example.org` / `example.test` addresses and
temporary databases. Nothing connects to a real mail server or AI endpoint. The end-to-end test
(`test/e2e.test.ts`) seeds 20 emails, runs the baseline sync, a backfill dry run (asserting nothing
changed), a real backfill, a manual correction, a new email classified with that correction, a
content update, an undo that restores the exact previous state, and a final sync that stays quiet.

## Not built yet

Auto-archive, priority labels, drafts, summaries, reminders, an MCP server and any client UI are
intentionally left out; the store, worker context and backend interface leave room for them.

## License

[MITNC-1.1](LICENSE) (MIT + No Capture). It is source-available, not an OSI-approved open source license. See the LICENSE file for the full terms.
