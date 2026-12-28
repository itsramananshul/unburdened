# IMAP backend: mapping notes

`ImapMailStore` (`src/backends/imap/`) implements `MailStore` on top of
[`imapflow`](https://github.com/postalsys/imapflow) (MIT). IMAP has no account-wide email
ids, no change log and no multi-folder membership, so the backend keeps a local index in
SQLite (`node:sqlite`) and derives all three from it.

## Files

| File | Role |
| --- | --- |
| `store.ts` | `ImapMailStore`: synchronisation, reads, writes, safety rules |
| `index-db.ts` | local index: which server messages make up each email, and the change log |
| `message.ts` | imapflow results to the neutral email model |
| `names.ts` | keyword/flag encoding, mailbox name encoding |
| `connection.ts` | connection options and client setup |
| `watch.ts` | IDLE and polling |

## Email identity

- A logical email is every server message with the same **content key**: SHA-256 of
  Message-ID, `RFC822.SIZE`, `INTERNALDATE`, and the envelope date, subject and sender.
  `COPY` and `MOVE` keep all of these. Messages without a Message-ID still match on the
  other fields. Two identical messages in the *same* folder stay two emails.
- Its id is `i<base64url folder>.<UIDVALIDITY>.<UID>` of the first copy seen (Inbox is read
  first). The id is stored in the index and then never changes: moving the message,
  copying it, or a UIDVALIDITY change keeps it.
- `blobId` is the content key.
- If the index is deleted, ids are derived again. Emails still where they were first seen
  get the same id; moved ones get a new id.

## Changes and state

- Email state is `e1:<index epoch>:<sequence>`. Every synchronisation compares the server
  with the index and logs `created` / `updated` / `destroyed`.
- With CONDSTORE, a folder whose `UIDVALIDITY`, `UIDNEXT`, `HIGHESTMODSEQ` and message
  count are unchanged is skipped; otherwise flags come from `FETCH ... CHANGEDSINCE`, and
  removals from `UID SEARCH ALL` when the counts do not add up. QRESYNC is not used.
- Without CONDSTORE every synchronisation fetches `UID FLAGS` of every folder and diffs.
- `CannotCalculateChangesError` is thrown for: a UIDVALIDITY change (the folder is read
  again from scratch and all older states are invalidated), a state from another or a lost
  index (including `:memory:` after a restart), and a state older than the last 50,000
  logged changes.
- `getEmailMeta` and `getEmails` re-read the flags of the requested emails only, and fall
  back to a full synchronisation when one of them is no longer where it was.
- Mailbox state is a self-contained list of mailbox paths and roles.
- A synchronisation is one SQLite transaction, so a failed one leaves the index as it was.
  A second process sharing the index waits up to 30 s for it.

## Watching

A separate connection runs IDLE on the Inbox. Every `pollIntervalMs` (default 60 s) the
other folders are compared with `STATUS`. Without CONDSTORE a flag change cannot be seen
that way, so each poll just reports "changed" and the next synchronisation finds out.

## Keywords

- `$seen`, `$flagged`, `$answered`, `$draft` map to `\Seen`, `\Flagged`, `\Answered`,
  `\Draft`. `\Deleted` and `\Recent` are not keywords.
- Other keywords are lowercased. Characters outside `a-z 0-9 $ _ - . / : + = ! # ' , ; @ ^ ~`
  are written as `&hh` per UTF-8 byte (a space is `&20`, `&` is `&26`). A flag set by
  another client that happens to contain `&` plus two hex digits is decoded the same way.
- Copies can disagree. A keyword added or removed on **any** copy since the last look is
  added to or removed from the email. `setKeywords` writes to every copy.

### Servers without custom keywords (no `\*` in PERMANENTFLAGS)

Labels are then stored as folders only, and this is recorded in the index and reported once
through `onWarn`:

- With the `keywordFolder` option (keyword to mailbox path), the keyword counts as set
  exactly while the email is in that folder, so removing it from the folder by hand is seen
  as a removed keyword.
- Without a path for it, the keyword is recorded in the local index only. Other clients
  cannot see or change it.

## Mailboxes

- Mailbox id is the full IMAP path. `parentId` follows the hierarchy delimiter; a personal
  namespace prefix such as `INBOX.` is not shown as a parent.
- Roles come from SPECIAL-USE. Plain servers' `\All` and `\Flagged` views are hidden.
- A name containing the delimiter is stored with a look-alike character (`/` as U+2215,
  `.` as U+2024) and shown with the original.
- `createMailbox` also subscribes the new folder (`imapflow` does this on `CREATE`), so that
  mail clients show it. No other subscription is changed. Mailboxes are never renamed or
  deleted.

## Membership

- **Add** is `UID COPY`. With UIDPLUS the new UID is recorded as "our copy".
- **Remove** of our copy: `\Deleted` then `UID EXPUNGE` of that one UID. The UID's content is
  checked against the content key first.
- **Move** between Inbox and Archive: add one, then remove the other. With MOVE the copy is
  dropped and the original is `UID MOVE`d; without it the original is removed and the copy
  takes its place.
- Refused (`ImapRemovalRefusedError`, reported through `onWarn`): anything without UIDPLUS,
  removing the only copy, and removing a message this backend did not copy, except for the
  Inbox/Archive move.
- A plain `EXPUNGE` and `CLOSE` are never sent. `imapflow` would fall back to `EXPUNGE` for
  delete or move on servers lacking UIDPLUS or MOVE, so both calls are gated on the
  capability.
- If the index is lost, earlier copies are no longer known to be ours and their removal
  (for example by undo) is refused.

## Gmail (`X-GM-EXT-1`)

Only All Mail, Trash and Spam are read; every other folder is a label view of the same
messages. All Mail must be shown in IMAP. Membership is `X-GM-LABELS`, so no copies are
made: Inbox is `\Inbox` (removing it archives), Sent, Drafts, Important and Starred are the
matching system labels. Adding to or removing from All Mail, Trash or Spam is refused.

## Connection

TLS by default; `starttls` requires the upgrade; `none` is accepted only for loopback
hosts. `imapflow`'s logger is off. One request runs at a time on a shared connection, which
logs out after `idleDisconnectMs` (default 5 s) without one, so short commands can exit;
`close()` logs out at once, stops watchers and closes the index.

## Not covered

- Only tested against the in-process fake server in `test/helpers/fake-imap-server.ts`, not
  against Dovecot, Gmail or any other real server.
- The first synchronisation reads the envelope of every message and is not resumable.
- Text bodies are cut at 256 KiB per part.
