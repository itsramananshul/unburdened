# Unburdened

**Less email.
More human.**

An intelligent inbox that gives you your time back.

Open source. Self-hosted. Unrestricted.

Unburdened is a self-hosted alternative to Superhuman. It runs next to your own mail server and uses your own AI model.

## Run with Docker

The image runs the worker, the agent and a web dashboard in one container. You set everything up
from the browser.

1. Copy [docker-compose.yml](docker-compose.yml) and set the two required values in it:
   `UNBURDENED_ADMIN_PASSWORD` (the dashboard password, 12 characters or more) and
   `UNBURDENED_SECRET_KEY` (encrypts the passwords and keys you save; make one with
   `openssl rand -base64 32`).
2. Start it:

   ```sh
   docker compose up -d
   ```

3. Open `http://<host>:8080` and sign in with the admin password.
4. **Connections:** enter your JMAP server address, mailbox username and app password, your AI
   server (any OpenAI-compatible address), model and API key, your own email address (the From of
   reply drafts) and your timezone. Use **Test connection** for the mail server and the AI, then
   save. This writes `/data/config.json`.
5. **Sorting:** add labels with a one-sentence description, simple rules (from / to / subject /
   list-id contains), folder rules and auto-archive rules. New folder and archive rules start as
   not approved, so they only log what they would do.
6. **AI features:** switch summaries, reminders, reply drafts, priority, the daily briefing,
   follow-ups and auto-archive on or off, then switch the worker on.
7. **Preview:** see what it would do to your last emails. Nothing is changed.
8. **Status:** create the agent token if you want to use the agent from Claude or another MCP
   client. The token is shown once.

Until the config is valid the container runs in setup mode: the dashboard runs and the worker and
agent wait.

**HTTPS.** Put the dashboard behind a reverse proxy with HTTPS (Caddy, Traefik, nginx) before you
open it to the internet. The session cookie is marked `Secure` when the proxy sends
`X-Forwarded-Proto: https`. If the proxy changes the `Host` header, or you want sign-in limits
per visitor instead of per proxy, set `"dashboard": { "trustProxy": true }` in `/data/config.json`
(only when the dashboard is reachable through the proxy alone). `"secureCookies": true` always
marks the cookie `Secure`.

**Ports.** 8080 is the dashboard. 8787 (agent API) and 8788 (MCP server) need the agent token;
publish them only if you use them.

**Backups.** Everything the app keeps is in the `/data` volume: `config.json` (and
`config.json.bak`), `secrets.enc`, `unburdened.db` and `reports/`. Back up the volume. Keep
`UNBURDENED_SECRET_KEY` somewhere safe as well: without it `secrets.enc` cannot be read and you
have to enter the passwords and keys again.

**Update.**

```sh
docker compose pull
docker compose up -d
```

The data stays in the volume. To build the image yourself: `docker build -t unburdened .`

## Dashboard

`serve` starts the web dashboard when `UNBURDENED_ADMIN_PASSWORD` and `UNBURDENED_SECRET_KEY` are
set. Without them (or when `secrets.enc` cannot be opened with the key) `serve` runs the agent and
worker as before and prints `dashboard: not started: <reason>` on stderr.

- **Address.** `127.0.0.1:8080` by default; change it in the `dashboard` config section or with
  `UNBURDENED_DASHBOARD_HOST` / `UNBURDENED_DASHBOARD_PORT`. The Docker image listens on
  `0.0.0.0:8080`. `GET /healthz` answers `ok` without signing in and shows nothing else.
- **Pages.** Inbox (see [Using the inbox](#using-the-inbox)), Status (worker, last sync, queue,
  last error, mail and AI connection, version, agent address and token), Connections, Sorting, AI
  features, Preview, Activity (recent emails and what was done, recent runs with Undo, worker
  errors) and Inbox settings. There is no chat.
- **Sign-in.** One owner password. The session cookie is `HttpOnly` and `SameSite=Strict`. A
  session ends after 12 hours without use, after 7 days, or on sign-out. After 5 wrong passwords
  from one address in 15 minutes, that address waits. Every change must come from the dashboard's
  own page (Origin check), and pages are served with a strict Content Security Policy.
- **Secrets.** Passwords and keys entered in the dashboard are stored in `secrets.enc` in the data
  folder, encrypted with AES-256-GCM under a key derived from `UNBURDENED_SECRET_KEY` (scrypt). The
  config file keeps only the variable names. The dashboard never shows a saved secret again, only
  "saved" and a Replace button. The agent token is shown once, when it is created.
- **Which value wins.** A variable set in the environment (for example in docker-compose.yml) wins
  over the value saved in the dashboard; the dashboard says so next to the field.
- **Saving.** Every save is checked with the same rules as `check-config`; errors are shown next
  to the field. The config is written atomically, the previous version is kept as
  `config.json.bak`, and the agent and worker restart with the new settings.

## Using the inbox

The dashboard has its own mail client. Open **Inbox** in the menu; it is the first page once setup
is done. It reads and writes your mail on the JMAP server, behind the same sign-in as the rest of
the dashboard. The browser never sees your mail password and can only ask for the actions listed
here, not send its own JMAP calls.

**Reading**

- The menu button at the top left opens the pages, folders and labels, with label colours you
  pick in Inbox settings. `Ctrl`/`Cmd`+`K` finds everything by name and switches between the light
  and dark theme. Above the list are tabs. By default they are Important and Other when priority is on (otherwise just
  Inbox), plus one tab per approved `copy` filing folder. You can set your own tabs instead:
  any folder or label.
- Each row shows the sender, subject, the worker's one-line summary when there is one, labels,
  date, unread state and a paper clip for attachments. The list loads more as you scroll and updates
  by itself when new mail arrives (push from the server, or a check every `pollSeconds`).
- Quoted text in a reply is folded away. Attachments can be downloaded; images and text files can
  be previewed.
- Email is treated as untrusted. HTML mail is cleaned (no scripts, no `on…` handlers, no
  `javascript:` links) and shown in a sandboxed frame that cannot run scripts. Links open in a new
  tab without telling the site where you came from. Remote images are blocked until you click
  **Show images** (this message) or **Always show from this sender**.
- Search: plain words search the whole message. You can also use `from:`, `to:`, `cc:`,
  `subject:`, `text:`, `in:folder`, `label:name`, `has:attachment`, `is:unread`, `is:read`,
  `is:starred`, `before:2026-03-01` and `after:2026-01-15`. Put a value in quotes when it has
  spaces, and a minus in front to exclude: `-from:ann`, `-label:newsletters`.

**Acting on mail**

Archive, move to Trash, move to a folder, add or remove a label, read or unread, star, spam and
not spam, snooze, mute and unsubscribe. Trash only moves mail to the Trash folder; the inbox
never deletes mail permanently. Each action shows at once and comes with an **Undo** button; if
the server refuses it, the screen goes back. Every change is written to the audit log.

- **Mute** a conversation and new replies in it are archived as they arrive. Unmute it in
  Inbox settings.
- **Unsubscribe** uses the message's List-Unsubscribe link or address and always asks first.
- **Snooze** (needs the `snooze` section) offers the snooze times set up there, or a time you
  pick.

**Writing**

- New message, reply, reply all and forward. Addresses autocomplete from your contacts and recent
  mail. Write in plain text or simple formatting (bold, italic, links, lists); formatted mail is
  sent with a plain text copy. Attachments are uploaded to the mail server. Your signature is added
  for you, and the draft is saved to Drafts every few seconds.
- **Undo send.** After you press Send the message waits 10 seconds (change it in Inbox settings,
  0 to 120) with an Undo button. Undo puts it back in the compose window.
- **Send later.** Pick a time and the mail server holds the message (FUTURERELEASE) when it
  supports a delay that long; otherwise Unburdened keeps it in its database and sends it at that
  time, also after a restart. Scheduled messages are listed in Inbox settings, where you can
  cancel them.
- **Remind me** if nobody replies in 1, 2, 3 or 7 days: the sent message comes back to the Inbox
  with `$label:follow-up`, unless someone replies first. This needs follow-ups switched on and the
  worker running; the compose window says so when they are not.
- **Snippets.** Type `;` in the message to pick one. Snippets can use `{first_name}`,
  `{last_name}`, `{name}`, `{email}`, `{my_name}`, `{my_first_name}` and `{my_email}`; any other
  `{word}` is asked for when you insert it. Manage them in Inbox settings.
- **Instant Intro** (`i` on an introduction email) replies to everyone, moves the person who
  introduced you to Bcc and starts with a thank-you line.
- **Quick Quote.** Select some text in a message and press `q`: the reply quotes only that text.
- **Read status** is off until you turn it on in Inbox settings. *Read receipts* ask the other
  person's mail app to send one back; many apps ask the reader first or never send one. *Open
  tracking* adds a tiny invisible image to the message and needs a public `https` address for the
  dashboard. When the image loads, only a random code and the time are stored; not the reader's
  address, browser or location. Many mail apps load images through a proxy or block them, so
  opens are a hint, not proof. Recent opens and receipts are listed in Inbox settings.
- The side panel shows what your own mail and contacts know about the sender. Nothing is looked
  up online.

**AI in the inbox**

These use the AI model set on the Connections page. The text of an email is always passed to the
model as fenced, untrusted data, never as instructions. The model only writes text for you to read
or edit: it cannot send, delete, forward or change mail. Anything that would change mail goes
through the agent's normal approval (Allow / Decline).

- **Write with AI** (in the compose window): describe what you want and the model writes it in
  your style. Your style is learned from your sent mail, kept, and can be learned again from
  Inbox settings, where you can also add your own instructions. Select text to rewrite only that
  part: shorter, friendlier, more formal, or fix spelling and grammar.
- **Quick replies**: two or three short replies under a conversation. Clicking one opens a reply
  with that text for you to edit; nothing is sent until you press Send.
- **Draft ready**: when the worker saved a reply draft for a conversation, it shows above the
  messages with Edit and Discard.
- **Summary**: the worker's summary when there is one, otherwise a Summarize button (also in the
  command palette) that lists what was asked, what was decided and any deadlines.
- **Ask AI** (`Ctrl+J`, `Cmd+J` on a Mac, or the command palette): a side panel that answers
  questions about your mail with links to the emails it used. When it wants to change something
  (archive, send, ...) it asks first with Allow and Decline.
- **Autocomplete**: grey text that finishes your sentence; `Tab` takes it, `Esc` drops it. Off until
  you turn it on in Inbox settings.
- **Write with Voice**: the microphone button in the compose window. With no transcription model
  set it uses the browser's own speech recognition; in Chrome, Edge and other Chrome-based
  browsers that sends your audio to the browser maker's speech service. Set a transcription model
  in Inbox settings to send the recording to your own AI endpoint (`/audio/transcriptions`)
  instead. The button is hidden when neither is available.

The AI endpoints are under `/api/mail/ai/` behind the dashboard sign-in, like the rest of the inbox.

**Offline**

The app itself is cached, and recent conversations are kept in the browser so you can read them
offline. Archive, label, read, star and similar actions you take offline are queued and done when
you are back online. Sending never happens from that queue: offline, Send is refused and the
message stays in the compose window. Signing out clears the cached mail and the queue.

**Keyboard**

Press `?` for this list in the app, or `Ctrl+K` (`Cmd+K` on a Mac) to find any command by name.
Shortcuts are off while you type in a field, except the ones marked for compose.

| Key | What it does |
|---|---|
| `j` / `k` | Next / previous conversation |
| `Enter` or `o` | Open conversation |
| `u` or `Esc` | Back to the list |
| `e` | Archive |
| `#` | Move to Trash |
| `l` | Label |
| `v` | Move to folder |
| `s` | Star or unstar |
| `Shift+U` / `Shift+I` | Mark unread / read |
| `h` | Snooze |
| `!` | Mark as spam |
| `m` | Mute conversation |
| `x` | Select conversation |
| `c` | New message |
| `r` / `a` / `f` | Reply / reply all / forward |
| `q` | Reply quoting the selected text |
| `i` | Instant Intro |
| `;` | Insert snippet |
| `/` | Search |
| `g` then `i` / `s` / `d` | Go to Inbox / Sent / Drafts |
| `Ctrl+Enter` (`Cmd+Enter`) | Send (compose) |
| `Esc` | Close the compose window, keeping the draft (compose) |
| `Ctrl+Z` (`Cmd+Z`) | Undo the last action |
| `Ctrl+K` (`Cmd+K`) | Command palette |
| `Ctrl+J` (`Cmd+J`) | Ask AI (also while typing) |
| `?` | Keyboard shortcuts |

**Settings**

Inbox settings has the tabs, undo-send time, signature, snooze, read status, scheduled sends,
snippets, label colours, senders whose images you allowed, muted conversations and the shortcut
list. They are stored in the `inbox` section of the config:

```json
{
  "inbox": {
    "splitTabs": [
      { "id": "inbox", "name": "Inbox", "type": "other" },
      { "id": "clients", "name": "Clients", "type": "label", "label": "clients" },
      { "id": "receipts", "name": "Receipts", "type": "folder", "folder": ["Split", "Receipts"] }
    ],
    "undoSendSeconds": 10,
    "signature": "Ann",
    "readReceipts": false,
    "tracking": { "enabled": false, "publicBaseUrl": "" },
    "pollSeconds": 60,
    "ai": { "customInstructions": "", "autocomplete": false, "transcriptionModel": "" }
  }
}
```

`ai.customInstructions` (up to 2000 characters) is added to every Write with AI request.
`ai.transcriptionModel` is the model name for `/audio/transcriptions` on your AI endpoint; leave it
empty to use the browser's speech recognition.

Leave out `splitTabs` (or set it to `"auto"`) for the default tabs. A `folder` tab shows mail
that is in both the Inbox and that folder, as a `copy` filing rule leaves it.

**Try it with made-up mail**

`node scripts/dev/inbox-fake.ts` starts the dashboard on `http://127.0.0.1:18090` against the
fake mail server used by the tests, filled with made-up mail (`--port` to change the port). Sign in
with `dev-inbox-password`. Its data is in `.test-env/inbox-dev/` and is reset on every start. It
connects to no real mail server or AI service and is not part of the Docker image. Its AI is a
fake that answers with text marked `[Fake AI]`, and it starts with one sample workflow that is
not approved.

## Calendar

Open **Calendar** in the menu. It shows the calendars on your mail server (JMAP for Calendars,
for example Stalwart), behind the same sign-in as the inbox. If the server has no calendars, the
page says so and nothing else changes.

- **Views**: day, week and month, with **Today** and back/forward buttons. Times are in your time
  zone (`timezone` in the config). All-day events stay on their dates in every time zone;
  repeating events are expanded by the server side of Unburdened, also across daylight-saving
  changes. A red line marks the current time.
- **Calendars**: each has its colour; untick one to hide it (remembered in this browser).
- **Events**: click an empty slot, press `c` or use **New event**. Fields: title, start and end,
  all day, repeat (every day, weekday, week, two weeks, month or year), calendar, reminder,
  location, guests and description. Open an event to edit it, delete it (only your own events, after
  a confirm; for a repeating event, this time or every time) or send invitations. Edits change the
  whole series.
- **Invitations go out only when you press "Send invites"** (or "Save and send invites"). They are
  normal emails with an `invite.ics` attachment and wait in the undo-send window like any message.
  Deleting an event can tell the guests it is cancelled, if you tick that box.
- **Invitations you receive**: an email with a calendar file shows a card above the message with
  the title, time, organizer and anything it overlaps. **Accept**, **Maybe** or **Decline** adds or
  updates the event in your calendar and sends one reply to the organizer, through the undo window.
- **Instant Event**: in an open conversation press `Shift+E`, use the toolbar button (in the
  More menu when space is short) or the command palette. The AI reads the conversation (fenced as
  untrusted text) and fills in an event form: title, date and time, length, location and guests.
  Guests can only be people already in the conversation. Nothing is saved until you press
  **Save**, and nobody is invited until you send invites.
- **Share availability**: in the compose window, **Share availability…** inserts your next free
  times as plain text, inside your working hours, keeping a buffer around other events, with an
  optional meeting link.
- **Find a time**: enter guests and a meeting length to see common free times. Guests whose
  free/busy your mail server has (other accounts on it) are checked; everyone else is shown as
  unknown.
- **Meeting links**: your own links (Zoom, Meet, Teams or any `https://` address) and, if you turn
  it on, a new Jitsi room for each meeting (`<server>/<random 20 letters and digits>`). One click
  adds the link to the event's location (or description) or to the Share availability text.
- **Today** strip: the day's events above the folders in the inbox's left column.
- **AI**: Ask AI and the agent tools can list and create events (`list_events`, `create_event`).
  Creating one still follows the agent's approval policy; once allowed it shows up in the calendar.

Keys on the Calendar page: `t` today, `d`/`w`/`m` day, week or month, `j`/`k` or the left and right
arrows to move, up and down arrows to step through events, `Enter` to open one, `c` for a new
event, `g i` for the inbox and `?` for the list. In the inbox, `g c` opens the Calendar.

Settings (Inbox settings → Calendar, stored as `inbox.calendar`):

```json
{
  "inbox": {
    "calendar": {
      "workDays": [1, 2, 3, 4, 5],
      "workStart": "09:00",
      "workEnd": "17:00",
      "meetingMinutes": 30,
      "bufferMinutes": 10,
      "daysAhead": 5,
      "maxSlots": 6,
      "meetingLinks": [{ "name": "Zoom", "url": "https://zoom.us/j/1234567890" }],
      "jitsi": { "enabled": false, "serverUrl": "https://meet.jit.si" }
    }
  }
}
```

`workDays` are ISO weekdays (1 is Monday). Times are in your `timezone`.

**Privacy**: free/busy comes only from your own mail server (your events and the accounts it
hosts). Nothing is looked up anywhere else. A Jitsi link is made up in Unburdened; nothing is sent
to the Jitsi server until someone opens the link. Instant Event sends the conversation to the AI
model set up for the agent, like the other AI features.

## Set up the AI agent on your own mail server

The agent takes plain-English requests ("find emails from Sam about the invoice", "summarize this
thread", "move all newsletters from last month to a folder called Newsletters", "tag these as
Receipts", "reply saying I'll be there", "unsubscribe from this", "undo that") and carries them out
on your mailbox. Every change is ordinary mail data (folders, keywords, sent mail), so it shows up
in any mail client.

### 1. What you need

- **A mail server with JMAP** (RFC 8620 / RFC 8621), for example [Stalwart](https://stalw.art).
  The agent needs JMAP; the background labelling worker can also use IMAP (see
  [docs-imap.md](docs-imap.md)).
- **A mailbox login for Unburdened.** Use an app password if your server has them (in Stalwart:
  your account settings, then credentials / app passwords), so you can revoke it on its own.
- **An AI model with an OpenAI-compatible chat completions API that supports tool calls**: your
  own gateway (LiteLLM, vLLM, Ollama and so on) or a hosted provider.
- **Node.js 26 or newer** on the machine that runs Unburdened.

### 2. Install

```sh
git clone https://github.com/itsramananshul/unburdened.git
cd unburdened
npm install
```

### 3. Write the config file

Save this as `unburdened.config.json` and change the server address, model and timezone. The file
holds no secrets, only the names of the environment variables that do.

```json
{
  "jmap": {
    "baseUrl": "https://mail.example.com",
    "auth": { "type": "basic", "userEnv": "UNBURDENED_JMAP_USER", "passEnv": "UNBURDENED_JMAP_PASS" }
  },
  "ai": {
    "provider": "openai-compatible",
    "baseUrl": "https://llm.example.com/v1",
    "model": "your-model-name",
    "apiKeyEnv": "UNBURDENED_API_KEY"
  },
  "labels": {
    "keywordPrefix": "$label:",
    "categories": [
      { "id": "newsletters", "name": "Newsletters", "description": "Mailing lists and newsletters" },
      { "id": "receipts", "name": "Receipts", "description": "Receipts, invoices and payment confirmations" }
    ]
  },
  "worker": { "dbPath": "unburdened.db" },
  "timezone": "Europe/London",
  "agent": { "undoSendSeconds": 10 },
  "api": { "port": 8787, "tokenEnv": "UNBURDENED_AGENT_TOKEN" },
  "mcp": { "port": 8788, "path": "/mcp", "tokenEnv": "UNBURDENED_AGENT_TOKEN" }
}
```

`jmap.baseUrl` is the address your mail server answers JMAP on (Unburdened reads
`/.well-known/jmap` there). Use `"apiKeyEnv": null` for a local model that needs no key.

### 4. Set the secrets and check

Put the values in environment variables. Load them from your password manager or keychain rather
than typing them into shell history.

| Variable | Value |
| --- | --- |
| `UNBURDENED_JMAP_USER` | The mailbox login, e.g. `you@example.com` |
| `UNBURDENED_JMAP_PASS` | Its (app) password |
| `UNBURDENED_API_KEY` | Your AI model's API key |
| `UNBURDENED_AGENT_TOKEN` | A random token of at least 16 characters that local clients must send. Make one with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` |

```sh
node src/cli.ts check-config --config unburdened.config.json
```

It reports `Config OK` and whether each variable is set, without showing the values.

### 5. Start it

```sh
node src/cli.ts serve --config unburdened.config.json
```

This one command starts the agent, its HTTP API on `http://127.0.0.1:8787` and its MCP server on
`http://127.0.0.1:8788/mcp`. Both only listen on this machine and need the token. With
`"worker": { "enabled": true }` in the config it also runs the background worker (labels, filing,
reminders and the rest) in the same process. With `UNBURDENED_ADMIN_PASSWORD` and
`UNBURDENED_SECRET_KEY` set it also starts the web dashboard (see [Dashboard](#dashboard)). Ask
something:

```sh
curl -s http://127.0.0.1:8787/v1/ask \
  -H "Authorization: Bearer $UNBURDENED_AGENT_TOKEN" -H 'Content-Type: application/json' \
  -d '{"question":"Find emails from Sam about the invoice"}'
```

To follow up ("summarize it", "undo that"), send the returned `conversationId` back as
`conversation_id`. The routes are listed in [docs-agent.md](docs-agent.md).

### 6. Use it from Claude (MCP)

Claude Code starts the MCP server itself over stdio. Make a small script that sets the four
variables from your keychain and then runs
`node /path/to/unburdened/src/mcp/stdio-main.ts --config /path/to/unburdened.config.json`, then:

```sh
claude mcp add --scope user unburdened -- /path/to/that-script
```

Over MCP every change asks you first: Claude Code shows a yes/no question from Unburdened, which
only you can answer, not the model. Clients that cannot show that question get a pending action
instead, which you approve with `POST /v1/actions/<id>/approve`.

### 7. Try it safely first

Start with read-only requests (find, summarize). Before the first move, tag or send, try it on one
email you made for testing. Every change is in the audit log and can be undone ("undo that", or
`POST /v1/audit/<id>/undo`).

### What it will and will not do on its own

- Your own request runs: if you ask it to move, tag, send or reply, it does that.
- Anything it thinks of by itself, or anything an email asks for, waits for your approval. An email
  that tries to give the AI orders cannot make it send, forward or delete anything.
- Mail only goes to addresses you typed, contacts you named, or the people in the thread you reply
  to. Sends wait in an undo window (`agent.undoSendSeconds`, default 10) before they go out.
- Permanent delete and empty trash always ask first, even when you asked for them.
- Tags are keywords `$label:<id>`. Bulwark only lists tags saved in its settings, so add a
  `bulwark` section (see Configuration), or set `UNBURDENED_BULWARK_URL`, to have new tags added
  there too. Folders are ordinary mailboxes. Sent mail is filed in your Sent folder.

## What works today

The engine: a background worker that connects to a mail server and labels incoming and older mail with AI, with no
mail client open. It keeps all of its own state in a local SQLite database and writes results back to the mail
server as ordinary mail data, so every mail client sees them.

The labels core does rules-first classification with an optional AI model, backfill with a dry-run
report, an audit log, undo, and learning from manual corrections.

The inbox autopilot adds priority, auto-archive, snooze through ordinary mail folders, follow-up
reminders, a daily briefing email and an optional signed notification webhook, all driven by one
durable SQLite scheduler. It still only uses standard mail data (mailboxes and keywords) plus
ordinary emails, so every feature is visible in any mail client. The engine never deletes email
(except that undoing an automatic reply draft removes that draft) and never sends email, except
the forward and reply steps of a workflow you approved (see Workflows); the briefing is created directly in the Inbox through the `MailStore` interface.

## Automatic inbox (like Superhuman)

These features run in the background worker. Each one is off until its section is in the config
(or `enabled` is true), each change is its own run in the audit log, and `undo <run-id>` reverses it.
Nothing here deletes mail or sends mail.

- **Filing into folders.** A rule names a folder (created if missing) and the labels or rule ids
  that trigger it. `move` puts the email in the folder and takes it out of Inbox; `copy` puts it in
  the folder and leaves it in Inbox, so the folder works as a split view of the Inbox. Important mail
  is never moved, an email you take back out of a filing is not filed again, and a rule with
  `approved: false` only logs what it would do.
- **Labels from a sentence.** A label can be just an id and a description, e.g.
  `{ "id": "github", "description": "Anything from GitHub: notifications, PR reviews, CI" }`. The
  model reads the description, and the label can trigger filing like any other.
- **Summaries.** One plain line (up to `maxChars`, default 140) per new incoming email, written by
  the model and stored in the local database only, with links and markup removed. `explain` and the
  daily briefing show it.
- **Reply reminders.** Incoming mail with the needs-reply label that gets no reply from you within
  `hours` (default 48) comes back to Inbox with `$label:reminder` and the flag. Your reply in the
  thread cancels it; removing `$label:reminder` turns reminders off for that thread.
- **Reply drafts.** For incoming mail with the needs-reply label, the model writes a short reply that
  is saved in Drafts, threaded with the original, addressed only to the sender. It is never sent:
  you edit and send it yourself. Mailing lists, newsletters, no-reply and automated senders, threads
  you already answered and threads that already have a draft are skipped. `senders` and `labels`
  limit drafts further. Undo removes the draft, the only thing the worker ever deletes, and only
  while the draft is unchanged.

Example: GitHub mail into a GitHub folder, newsletters into Reading/Newsletters, receipts (labelled
`finance/receipts`, so they carry the `$label:finance/receipts` tag) also shown in a Split/Receipts
folder, plus summaries, reminders and drafts, all run by `serve`:

```json
{
  "worker": { "enabled": true, "dbPath": "unburdened.db" },
  "labels": {
    "crossCutting": [
      { "id": "needs-reply", "name": "Needs Reply", "description": "The reader is expected to reply." },
      { "id": "github", "description": "Anything from GitHub: notifications, PR reviews, CI" }
    ]
  },
  "filing": {
    "rules": [
      { "id": "github", "approved": true, "folder": "GitHub", "action": "move", "labels": ["github"] },
      { "id": "newsletters", "approved": true, "folder": "Reading/Newsletters", "action": "move", "labels": ["newsletters"] },
      { "id": "receipts-split", "approved": true, "folder": "Split/Receipts", "action": "copy", "labels": ["finance/receipts"] }
    ]
  },
  "summaries": { "maxChars": 140 },
  "reminders": { "label": "needs-reply", "hours": 48 },
  "autoDrafts": { "label": "needs-reply", "from": "you@example.com" }
}
```

(Only the parts that matter here; the rest of the labels and the other sections are as in
`config.example.json`.)

## Workflows

A workflow is your own automation for new mail: *when an email gets one of these labels, or matches
one of these rules, do these steps*. Make them on the **Workflows** page. The worker runs them on
new incoming mail only (not on a backfill of old mail), right after filing, once per workflow and
email.

Steps: add a label, move or copy to a folder, archive, mark as read, star, snooze, write a reply
draft with AI (with your own instructions or template; saved in Drafts, never sent), forward to an
address, and reply with a snippet.

Safety:

- A new workflow is **not approved**: it only writes down what it would have done (in Recent
  runs and the audit log). It acts only after you press Approve. Changing its trigger or steps
  takes the approval away again, so you approve exactly what runs.
- Forward and reply send only to the addresses you typed into the workflow. Nothing in an email,
  not its sender, Reply-To, text or any instruction in it, can add a recipient or change a step.
- Every forward or reply goes through the same undo-send queue and audit log as mail you send
  yourself: it waits `agent.undoSendSeconds` (10 by default) before it goes out. Sending needs the
  inbox part to be running; without it, send steps are skipped and say so.
- **Undo** on a run (Workflows page, or the run on the Activity page) cancels its sends that are
  still waiting, cancels its snooze, puts the email back where it was and removes an unchanged AI
  draft. Mail that has already gone out cannot be called back.
- **Dry run** shows what a workflow would do to your newest 1 to 50 Inbox emails. It changes
  nothing, sends nothing and does not ask the AI: it uses the labels already on each email and
  the rules it matches.

Workflows are kept in the worker database (`worker.dbPath`), not in the config file. The dashboard
API is `GET/POST /api/workflows`, `POST /api/workflows/<id>` (edit), `/approve`, `/enable`,
`/delete`, `POST /api/workflows/dry-run` and `POST /api/workflows/runs/<id>/undo`, all behind the
dashboard sign-in.

## How it works

- **Backend interface.** Every mail-server operation goes through one small interface,
  `MailStore` (`src/backends/mail-store.ts`): list/create mailboxes, query emails, get emails, get
  changes since a state, set keywords, add/remove mailbox membership, create an email in a mailbox
  (used by the daily briefing), and watch for changes. The worker, jobs, classifier, audit/undo,
  autopilot and corrections only use that interface. The JMAP backend lives in `src/backends/jmap/`.
- **IMAP.** An IMAP backend (for Dovecot, Gmail and others) lives in `src/backends/imap/` and is
  selected in `src/backends/index.ts` when the config has an `imap` section. The agent API and MCP
  server need JMAP. See [docs-imap.md](docs-imap.md).
- **Labels.** Each configured label has an id such as `career/interviews` and is stored as a keyword
  `<keywordPrefix><label>`, by default `$label:career/interviews` (`labels.keywordPrefix` defaults
  to `$label:`; `$ai/` also works if configured). Clients that show keyword tags, such as Bulwark,
  display these automatically. Mailbox mirroring (`apply.mirrorMailboxes`, default `false`) is
  optional: when enabled the email is also added to a real mailbox mirroring the label hierarchy,
  e.g. `AI/Career/Interviews` under `apply.mailboxRoot`. Emails may carry several labels. The
  worker never makes a label exclusive, never removes an email from Inbox or any mailbox it did not
  add it to, never deletes emails, never deletes mailboxes, and never sends mail (except the
  forward and reply steps of a workflow you approved, see Workflows).
- **Rules first.** Deterministic rules in the config file are evaluated before the model. A rule that
  matches labels the email immediately and always wins over the model for the same label. Matching
  uses only envelope/header fields (from, to, subject, List-Id, configured headers); label rules
  cannot match the body. Priority and follow-up rules can also match the body, because deciding
  whether a message is important or asks a question often depends on its text.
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
- **Corrections.** When the user removes or adds one of our labels (`$label:...`) by hand, the next
  sync detects it from `Email/changes`, stores it, and passes recent corrections to the model as
  few-shot examples. A label the user removed from an email is never added back to that email.
- **Priority** (off unless a `priority` section is configured). Each email is classified
  `important` or `other`: rules first, then the model with a confidence threshold (`priority.rules`
  may match `body`, and each rule carries a short `reason`). The reason is stored locally and shown
  by `explain` under `Why:`. Important mail gets the keyword `$label:priority/important` (from the
  configured prefix); "other" is stored locally and never gets a keyword, so tags are not stamped
  on every message. With `priority.mailbox: true` important mail is also added to an `AI/Important`
  mailbox (default off). Priority uses the same untrusted-data prompt fencing as labels.
- **Auto-archive** (off by default). Rules in `autoArchive.rules` choose labels and/or top-level
  rule ids whose mail should be archived. Every rule needs `"approved": true` to act; an unapproved
  rule only logs and audits what it would archive. Archiving adds the Archive mailbox (role
  `archive`, created if missing) and removes the email from Inbox only; it never deletes anything
  and leaves other mailbox memberships and labels alone. Each archive is audited and is a run that
  `undo <run-id>` can restore to Inbox. The engine never auto-archives an email marked important,
  and never auto-archives an email the user moved back to Inbox after the engine archived it; that
  move is recorded as a correction (`archive-correction`).
- **Snooze through folders** (off by default). When enabled the worker makes sure the configured
  folders exist, by default `Snoozed/Later Today`, `Snoozed/Tomorrow`, `Snoozed/This Weekend`,
  `Snoozed/Next Week` and `Snoozed/Next Month` (`snooze.parent`, `snooze.options`, `timezone`). When
  the user moves an email into one of them in any mail client, sync records the wake time in SQLite.
  At that time the scheduler puts the email back in Inbox, removes it from the Snoozed folder,
  removes `$seen` so it shows as unread, and adds the keyword `$label:snoozed`. Moving the email out
  of the snooze folder before the wake time cancels the snooze. Snoozes survive restarts.
- **Follow-up reminders** (off by default). Watches the Sent mailbox (role `sent`). When a sent
  email asks a question or makes a request (rules in `followUps.rules`, which may match `body`, then
  the model with a confidence threshold), and no reply arrives in the same thread within
  `followUps.businessDays` business days (default 3, counted in `timezone`), the original sent email
  is put back in front of the user: it is added to Inbox and gets the keyword `$label:follow-up`.
  A reply in the thread cancels the reminder first. Removing `$label:follow-up` from a thread opts
  that thread out of reminders. Every evaluation is audited.
- **Daily briefing** (off by default). At the configured local time (`briefing.time` in `timezone`)
  the worker builds a short summary of the last 24 hours, using the model: important emails, what
  needs a reply, upcoming deadlines found in mail, counts per label and what was auto-archived. It
  is delivered as an ordinary email created directly in Inbox through `MailStore` (never SMTP)
  from `briefing.from` to `briefing.to`. There is at most one briefing per local date, tracked in
  SQLite and by a deterministic `Message-ID` (`<briefing-YYYY-MM-DD@unburdened.invalid>`) plus an
  `X-Unburdened-Briefing` header; a briefing email that exists on the server without a local row is
  adopted instead of duplicated. Quoted subjects and senders, and the model's summary, are treated
  as untrusted: HTML and links are stripped and subjects are shown as plain quoted text, so the
  briefing never carries links or instructions from email as if they were the engine's own words.
- **Notification webhook** (optional, off by default). For important emails, when `webhook.enabled`
  is true, the worker POSTs a small JSON payload to `webhook.url`: `from`, `subject`, `labels` and
  `reason` only. The email body is never included. The request is signed with HMAC-SHA256 over the
  exact request body using the secret read from the environment variable named by
  `webhook.secretEnv` (default `UNBURDENED_WEBHOOK_SECRET`); the signature header is
  `X-Unburdened-Signature: sha256=<hex>`. Deliveries are recorded in SQLite so the same email
  content is not sent twice, and failures are audited without failing classification.
- **Scheduler.** One durable scheduler in SQLite drives snoozes, follow-ups and briefings. Due work
  is claimed in the database (status `firing`) before anything touches the mail server, the actions
  are idempotent, and interrupted work is recovered on the next cycle, so a crash or restart
  neither loses nor double-fires anything.

## Requirements

- Node.js 26 or newer (the code runs directly from TypeScript source using Node's type stripping, and
  uses the built-in `node:sqlite` module).
- `npm install` for the two dependencies (the MCP SDK and `imapflow` for IMAP).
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
export UNBURDENED_WEBHOOK_SECRET='...'         # only if webhook.enabled; pick your own env var name
node src/cli.ts check-config
node src/cli.ts sync --once                 # first run mirrors existing mail, labels nothing
node src/cli.ts backfill --dry-run          # report only, changes nothing
node src/cli.ts backfill                    # label older mail; prints the run id
node src/cli.ts undo 2                      # optional: undo everything run 2 added (or an archive run)
node src/cli.ts archive-rules               # show what each auto-archive rule would archive
node src/cli.ts briefing --now --dry-run    # preview today's briefing without creating it
node src/cli.ts sync                        # run the worker until Ctrl+C
```

The autopilot sections in `config.example.json` (`priority`, `autoArchive`, `snooze`, `followUps`,
`briefing`, `webhook`) are examples with made-up `example.com`/`example.org` values. Auto-archive
rules only act when they have `"approved": true`; remove or disable sections you do not want.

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
| `labels` | `keywordPrefix` (default `"$label:"`; `"$ai/"` also works), `defaultMinConfidence`, `maxLabelsPerEmail`, hierarchical `categories` (`id`, `name`, `description`, optional `minConfidence`, `children`) and cross-cutting `crossCutting` labels. A child's label id is `parent/child`, e.g. `career/interviews`. Engine keywords use the prefix: labels are `$label:<id>`, priority is `$label:priority/important`, a snooze that has come back is `$label:snoozed`, and a follow-up reminder is `$label:follow-up`. |
| `rules` | Deterministic label rules: `{ "id", "labels": [...], "match": { "from" | "to" | "subject" | "listId" | "header": { "name", "value" } }, "note" }`. Matchers are a plain string (case-insensitive substring), or `{ "contains": "..." }`, `{ "equals": "..." }` (trimmed, case-insensitive), `{ "regex": "...", "flags": "i" }` (flags default to `i`). `header` may be one object or a list; `match.body` is not allowed in label rules. |
| `apply` | `mirrorMailboxes` (default false) and `mailboxRoot` (default `"AI"`). |
| `worker` | `enabled` (default false; when true, `serve` also runs the background worker), `dbPath` (default `unburdened.db`), `maxAttempts` (3), `retryBaseMs` (1000), `retryMaxMs` (60000). |
| `backfill` | `batchSize` (20), `reportDir` (default `reports`), `sampleSize` (5), `defaultLimit`. |
| `corrections` | `fewShotLimit` (8), how many recent corrections are passed to the model. |
| `timezone` | IANA timezone name used for snooze wake times, follow-up business days and the daily briefing (default `"UTC"`, e.g. `"Europe/London"`). |
| `priority` | `enabled` (default true when the section is present), `minConfidence` (default `labels.defaultMinConfidence`), `mailbox` (default false; add important mail to `AI/Important`), `rules`: `{ "id", "priority": "important" \| "other", "match": { ... }, "reason" }`. Rules may match `body`. |
| `autoArchive` | `enabled` (default true when the section is present), `rules`: `{ "id", "approved", "labels": [...], "rules": [...], "note" }` naming at least one label or top-level rule id. Only `approved: true` rules archive; others log what they would do. |
| `snooze` | `enabled`, `parent` (default `"Snoozed"`), `options`: `{ "id", "name", "kind": "today" \| "tomorrow" \| "this-weekend" \| "next-week" \| "next-month", "time": "HH:MM", "afterMinutes" }`. Without `options` the five default folders are used: Later Today (17:00, +60 min if past), Tomorrow (08:00), This Weekend (09:00), Next Week (08:00), Next Month (08:00). |
| `followUps` | `enabled`, `businessDays` (default 3), `minConfidence` (default `labels.defaultMinConfidence`), `rules`: `{ "id", "asks": true \| false, "match": { ... }, "reason" }`. Rules may match `body`. |
| `briefing` | `enabled`, `time` (default `"08:00"` local), `from` and `to` email addresses (required when enabled), `needsReplyLabel` (default `"needs-reply"`), `deadlineLabel` (default `"deadline"`), `maxItems` (default 10). |
| `bulwark` | Optional. Keeps the agent's tags in the Bulwark webmail tag list: `url` (Bulwark's address), optional `serverUrl` (the JMAP address as Bulwark knows it, default `jmap.baseUrl`), optional `username` (the login exactly as you type it into Bulwark, default the JMAP user; Bulwark keeps settings per spelling, so `Me@example.com` and `me@example.com` are different), `enabled` (default true when present). Needs `jmap` basic auth (the same login signs in to Bulwark) and Bulwark's settings sync (`SETTINGS_SYNC_ENABLED=true`). Only adds tags. In Docker you can set this up without a config section using `UNBURDENED_BULWARK_URL`, `UNBURDENED_BULWARK_USERNAME` and `UNBURDENED_BULWARK_SERVER_URL` (see Environment variables). See [docs-agent.md](docs-agent.md). |
| `webhook` | `enabled` (default false), `url` (http/https, no credentials in the URL), `secretEnv` (default `"UNBURDENED_WEBHOOK_SECRET"`), `timeoutMs` (default 5000). |
| `filing` | `enabled` (default true when the section is present), `rules`: `{ "id", "approved", "folder", "action": "move" \| "copy", "labels": [...], "rules": [...], "note" }`. `folder` is a path like `"Reading/Newsletters"` (created if missing; not Inbox). `move` (default) adds the folder and removes Inbox; `copy` adds the folder and keeps Inbox. Each rule needs at least one label or top-level rule id. Only `approved: true` rules act; others log what they would do. |
| `summaries` | `enabled` (default true when the section is present), `maxChars` (default 140, 40 to 500). One stored line per new incoming email. |
| `reminders` | `enabled` (default true when the section is present), `label` (default `briefing.needsReplyLabel`), `hours` (default 48, 1 to 1440). |
| `autoDrafts` | `enabled` (default true when the section is present), `from` (your address, required), `label` (default `briefing.needsReplyLabel`), optional `senders` (addresses or `"@domain"`) and `labels` allow-lists. Drafts are saved, never sent. |
| `imap` | Use an IMAP server instead of JMAP (give `imap` or `jmap`, not both). `host`, optional `port`, `security` (`"tls"` default, `"starttls"`, or `"none"` for loopback hosts only), `auth` (`{ "type": "basic", "userEnv": "...", "passEnv": "..." }` or `{ "type": "bearer", "userEnv": "...", "tokenEnv": "..." }`), `indexPath` (default `unburdened-imap.db`), `pollIntervalMs` (60000). The agent API and MCP server need JMAP. See [docs-imap.md](docs-imap.md). |
| `agent` | The tool-using agent. Model settings (`provider`, `baseUrl`, `model`, `apiKeyEnv`, allow-lists and so on) fall back to `ai`; also `autoApprove` (default `["read-only"]`), `requireApprovalFor`, `undoSendSeconds` (10) and limits. See [docs-agent.md](docs-agent.md). |
| `api` | Agent HTTP API. `host` (loopback only, default `127.0.0.1`), `port` (8787), `tokenEnv` (default `UNBURDENED_AGENT_TOKEN`), `maxBodyBytes` (65536). |
| `dashboard` | Web dashboard. `host` (default `127.0.0.1`), `port` (8080), `secureCookies` (default false; always mark the session cookie `Secure`), `trustProxy` (default false; trust `X-Forwarded-For` and `X-Forwarded-Host` from a reverse proxy). See [Dashboard](#dashboard). |
| `mcp` | Agent MCP server over streamable HTTP. `host` (loopback only, default `127.0.0.1`), `port` (8788), `path` (`/mcp`), `tokenEnv` (default `UNBURDENED_AGENT_TOKEN`), `maxBodyBytes` (1048576). |

AI allow-lists are optional. When `ai.allowedBaseUrls` or `ai.allowedModelPrefixes` are set,
`check-config` and startup refuse any `ai.baseUrl` / `ai.model` outside them.

## Environment variables

Only names are configured; values are read from the process environment inside the program and are
never printed, logged or stored.

| Variable | When |
| --- | --- |
| `UNBURDENED_CONFIG` | Optional path to the config file (default `config.json` in `UNBURDENED_DATA_DIR` when that is set, otherwise `./unburdened.config.json`). `--config <path>` overrides it. |
| `UNBURDENED_DATA_DIR` | Optional folder for `config.json` and `secrets.enc` (default: the config file's folder). `/data` in the Docker image. |
| `UNBURDENED_ADMIN_PASSWORD` | The dashboard sign-in password. Without it `serve` does not start the dashboard. |
| `UNBURDENED_SECRET_KEY` | Encrypts `secrets.enc`, where the dashboard stores passwords and keys. Required for the dashboard. |
| `UNBURDENED_DASHBOARD_HOST`, `UNBURDENED_DASHBOARD_PORT` | Optional. Override `dashboard.host` and `dashboard.port`. |
| `UNBURDENED_AGENT_HOST` | Optional. Address the agent API and MCP server listen on, overriding the loopback-only `api.host` / `mcp.host` (`0.0.0.0` in the Docker image, so the published ports work). |
| `UNBURDENED_BULWARK_URL` | Optional. Bulwark web address, e.g. `https://email.example.com`. When set and non-empty, the Bulwark tag sync is enabled with this URL, even without a `bulwark` section in the config file. Must be http or https with no credentials in the URL; an invalid value logs a warning and is ignored. Wins over `bulwark.url` in the config file. Needs `jmap` basic auth. |
| `UNBURDENED_BULWARK_USERNAME` | Optional. Bulwark login exactly as typed in Bulwark (case-sensitive, Bulwark keeps settings per spelling). Wins over `bulwark.username`. |
| `UNBURDENED_BULWARK_SERVER_URL` | Optional. The JMAP address as Bulwark knows it (`bulwark.serverUrl`). Defaults to `jmap.baseUrl` when Bulwark is enabled. Wins over `bulwark.serverUrl`. Must be http or https with no credentials in the URL; an invalid value logs a warning and is ignored. |
| Names in `jmap.auth` (example: `UNBURDENED_JMAP_USER`, `UNBURDENED_JMAP_PASS`, or `UNBURDENED_JMAP_TOKEN` for bearer auth) | Always required. |
| Name in `ai.apiKeyEnv` (default `UNBURDENED_API_KEY`) | Required for `openai-compatible` unless `ai.apiKeyEnv` is `null`. |
| Name in `webhook.secretEnv` (default `UNBURDENED_WEBHOOK_SECRET`) | Required when `webhook.enabled` is true. Used to compute the `X-Unburdened-Signature: sha256=<hex>` HMAC header over the exact POST body. |
| Names in `api.tokenEnv` and `mcp.tokenEnv` (default `UNBURDENED_AGENT_TOKEN`) | Required by `serve`, `agent-api` and `agent-mcp`: the bearer token clients must send, at least 16 characters. |
| Name in `agent.apiKeyEnv` (default: `ai.apiKeyEnv`) | The agent's model API key, when it is not `null`. |
| Names in `imap.auth` (defaults `UNBURDENED_IMAP_USER`, `UNBURDENED_IMAP_PASS`, or `UNBURDENED_IMAP_TOKEN` for bearer auth) | Required when the `imap` section is used. |

`check-config` reports whether each required variable is set, without showing values.

Values saved in the dashboard are read from `secrets.enc` at startup and used for the variable names
the config gives. A variable set in the environment always wins over a saved value. Every command
reads the saved values when `UNBURDENED_SECRET_KEY` is set.

## Commands

Run with `node src/cli.ts <command>` (or `npm run cli -- <command>`). Global options: `--config <path>`,
`--help`.

| Command | What it does |
| --- | --- |
| `sync [--once]` | Run the worker: push events, incremental sync, periodic reconciliation and job draining. `--once` runs a single cycle and exits. |
| `backfill [--dry-run] [--since <ISO date>] [--limit <n>]` | Classify older mail in batches, newest first. `--dry-run` writes a JSON report under `backfill.reportDir` with counts per label, samples and planned changes, and changes nothing on the server. `--since` only looks at mail received after that time; `--limit` caps the number of emails. |
| `undo <run-id>` | Remove exactly the keywords and mailbox memberships a backfill/label run added, or restore an auto-archive run (email goes back to Inbox and leaves Archive). A filing run is undone the same way (back to Inbox, out of the folder), a reminder run loses the keywords and Inbox membership it added, and a reply-draft run removes that draft if it is unchanged. Emails changed by the user since (for example one of the added keywords is gone) are skipped. Never deletes mailboxes. Dry runs and undo runs cannot be undone again. |
| `runs [--limit <n>]` | List recorded runs (sync, backfill, undo, archive, snooze, follow-up, file, reminder, draft) with kind, status and summary. |
| `explain <email-id>` | Show the local record for one email: mirror, latest decision, accepted and rejected labels with reasons, priority and its `Why:` reason, stored model outputs, audit log, corrections, suppressed labels, snoozes, follow-ups, the summary, reply reminders and the reply draft. Makes no network calls. |
| `snoozes [--status <s>] [--limit <n>]` | List snoozed emails with status, option, wake time and folder. Statuses: `pending`, `firing`, `returned`, `cancelled`, `gone`. Local only. |
| `followups [--status <s>] [--limit <n>]` | List follow-up reminders with status, due time, whether the sent email asks, confidence, recipient and reason. Statuses include `pending`, `notified`, `cancelled-reply`, `cancelled-optout`. Local only. |
| `briefing --now [--dry-run]` | Build today's daily briefing immediately. `--dry-run` prints the subject and text without creating the email or recording it; without `--dry-run` the briefing email is created in Inbox (or reported as already existing). Requires `--now`. |
| `archive-rules` | List every auto-archive rule with `[APPROVED]` or `[NOT APPROVED - logs only]` and the emails it would archive, plus emails skipped because they are important, were moved back to Inbox by the user, or are not in Inbox. Local only. |
| `check-config` | Validate the config file, check the AI allow-lists, report which env vars are set, and summarize whether priority, auto-archive, snooze, follow-ups, briefing, the webhook, filing, summaries, reminders, reply drafts and the worker in `serve` are enabled. |
| `serve` | **The one command that starts everything for the agent:** the HTTP API and the MCP server in one process, sharing one approval queue, until Ctrl+C. Prints only the two URLs (API first). JMAP only. With `UNBURDENED_ADMIN_PASSWORD` and `UNBURDENED_SECRET_KEY` set it also starts the web dashboard, prints its URL first, and runs in setup mode until the config is valid (see [Dashboard](#dashboard)); otherwise it prints `dashboard: not started: <reason>` on stderr. With `worker.enabled` it also runs the background worker in the same process (its log goes to stderr) and stops it on Ctrl+C; otherwise run `sync` for the worker. |
| `agent-api` | Serve the agent HTTP API until Ctrl+C. Prints only its URL. |
| `agent-mcp` | Serve the agent MCP server over streamable HTTP until Ctrl+C. Prints only its URL. |

MCP clients that start the server themselves use the stdio entry point:
`node src/mcp/stdio-main.ts --config <path>`. The agent's tools, approval policy, HTTP API and MCP
server are described in [docs-agent.md](docs-agent.md).

## Backends

`src/backends/mail-store.ts` defines the `MailStore` interface and neutral mailbox/email types
(`src/mail/email.ts`). The JMAP implementation is in `src/backends/jmap/`:

- `client.ts` – JMAP session discovery and method calls
- `store.ts` – `JmapMailStore`, the `MailStore` implementation, and auth setup
- `convert.ts` – JMAP objects to the neutral email/mailbox model
- `push.ts` – `EventSource` push listener used for `watchChanges`

`src/backends/index.ts` chooses the backend from the config. The IMAP implementation is in
`src/backends/imap/` and implements the same `MailStore` interface.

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

The autopilot end-to-end test (`test/autopilot-e2e.test.ts`) uses a fake clock (starting Monday
07:00 UTC), the fake JMAP server, the fake provider and a fake `fetch`, and runs across two
simulated restarts. It covers priority keywords and reasons, approved auto-archive plus undo, an
unapproved archive rule that only logs, the important-mail and moved-back-to-Inbox protections,
snooze folders (one fires, one is cancelled early), follow-up reminders (one fires, one is
cancelled by a reply), exactly one daily briefing per local date, and webhook payloads with valid
HMAC signatures carrying no email body — asserting at the end that nothing was lost or duplicated.
`test/worker-autopilot.test.ts`, `test/autopilot-cli.test.ts` and `test/time.test.ts` cover the
individual modules, CLI commands and time helpers.
`test/worker-inbox-auto.test.ts` covers filing (move, copy, log-only rules, undo), labels defined
by a sentence, summaries, reply reminders, reply drafts (including an email that tries to make the
AI forward or send mail, and a check that no submission call is ever made) and `serve` running the
worker.
`test/dashboard.test.ts` covers the dashboard: sign-in, the rate limit and session cookie, the
Origin check, that saved secrets never appear in a response, the config file or the log, config
validation and atomic saves with a `.bak`, a preview that changes nothing on the fake server, Undo
from the Activity page, setup mode, and `serve` without an admin password.
`test/dashboard-secrets.test.ts` covers the encrypted secret store.
`test/inbox-api.test.ts` covers the inbox against the fake mail server: sign-in and the Origin
check on every mail endpoint, cleaned HTML and blocked images, Trash that never deletes, undo send,
send later (local and on the server, across a restart, and cancelled), drafts, uploads, mute,
snooze, Instant Intro, Quick Quote, read receipts and the tracking image. `test/inbox-units.test.ts`
covers the search parser, the keyboard map (no key used twice), the offline queue (never sends),
snippets and the HTML cleaner.
`test/calendar-api.test.ts` covers the calendar against the fake mail server: sign-in and the Origin
check on every calendar endpoint, creating, editing and deleting events, a weekly event across a
daylight-saving change, all-day events in other time zones, invitations sent only after "Send
invites", accepting an invitation (one reply to the organizer, through undo send), Instant Event
(nothing saved, no outsiders added, nothing sent, even when the email tries to), Share availability
(working hours, buffer, busy events), Find time, Jitsi links and agent-created events.
`test/calendar-units.test.ts` covers time zones, repeat rules, JSCalendar and iCalendar, and
`test/calendar-ui.test.ts` the calendar page helpers, its keys and its wiring.

## Not built yet

A chat panel (inside the mail client or in the dashboard) and wiring the agent into the background
worker (`sync`) are not built yet.

## License

[MITNC-1.1](LICENSE) (MIT + No Capture). It is source-available, not an OSI-approved open source license. See the LICENSE file for the full terms.
