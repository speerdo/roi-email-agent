# Inbox scan (REA-7)

A read-only morning check for the four brand inboxes. It lists the things the
Discord approval cards do not track: directory updates we asked for or
promised (until someone marks them handled), stuck/failed rows, skipped mail
worth a second look, bounced replies, mail in the mailbox that never reached
the queue, and pending eBikeLocal shop claims.

It sends no email and writes nothing to the database or the mailboxes. All
database reads run in `sql.transaction([...], { readOnly: true })`; mailboxes
are opened with `getMailboxLock(path, { readOnly: true })` and only headers are
fetched.

## Run

```bash
./node_modules/.bin/tsx scripts/inbox-scan.ts --state ~/.roi-inbox-scan.json
./node_modules/.bin/tsx scripts/inbox-scan.ts --state ~/.roi-inbox-scan.json --since 2026-12-20 --json
./node_modules/.bin/tsx scripts/inbox-scan.ts --state ~/.roi-inbox-scan.json --handled <key> --note "updated hours and phone"
```

- `--state <file>` is required. It is the only file the tool writes.
- `--since YYYY-MM-DD` applies to sections 4–6. Sections 1–3 always show the
  full backlog, and pending eBikeLocal claims in section 7 ignore it too.
  Default: the state file's `lastScan`, or the last 7 days when there is none.
- `--json` prints the same masked report as JSON, including `checked` flags
  and per-mailbox/folder check results so an unchecked source is distinct from
  an empty one.
- `--handled <key> [--note "…"]` marks one item done. It makes no network,
  database or mailbox calls; it only updates the state file.

Environment (loaded from `.env` when present):

- `DATABASE_URL` — the main queue database (`email_queue`).
- `EMAIL_IMAP_HOST` / `EMAIL_IMAP_PORT` — shared IMAP host/port (default 993).
- `EMAIL_USER` / `EMAIL_PASS` (RecycleOldTech), `DD_EMAIL_USER` /
  `DD_EMAIL_PASS` (DowntownDry), `EBL_EMAIL_USER` / `EBL_EMAIL_PASS`
  (eBikeLocal), `YTF_EMAIL_USER` / `YTF_EMAIL_PASS` (Yield to Freedom) — one
  mailbox per brand. A brand with neither variable set and no queue rows yet is
  printed as `NOT CONFIGURED`: its mailbox is not checked, and the run is not
  marked incomplete. Once a brand has rows, a missing login is a failure.
- `EBL_DATABASE_URL` — optional eBikeLocal database for section 7. When unset,
  section 7 prints "not checked".

No Gemini, SMTP, Discord or other credentials are used.

## Sections (first section that fits wins; handled items disappear)

1. **Directory updates still open** — queue rows in `FOLLOWUP_CATEGORIES` or
   `listing_request`, plus any row whose `draft_reply` contains a listing
   promise (`findListingPromise`). Every status is included, sent and skipped
   too. An item stays here, however old, until marked handled — this is the
   main point of the tool.
2. **Waiting for a button** — `pending` rows older than 48 hours.
3. **Failed** — `error` rows, `sending` rows stuck for over 30 minutes, and
   `awaiting_draft` rows with no Discord card 2 hours after the request arrived,
   with a shortened reason.
4. **Skipped, worth a look** — `spam` and other `skipped` rows, excluding
   newsletter, DMARC, bounce and `recycling_request` noise. Rows skipped as
   `recycling_form_spam` are shown anyway, in case a real visitor mistyped their
   ZIP. The `--since`
   cutoff compares the later of `received_at` and `created_at`. For no-reply
   and social senders only sender and subject are shown, never the body.
5. **Bounced replies** — `bounce` rows, matched to the reply we sent when the
   failed address can be found in the bounce text. The cutoff also uses the
   later of `received_at` and `created_at`.
6. **In the mailbox but not in the queue** — INBOX headers whose `Message-ID`
   is not in `email_queue`, plus headers from Drafts and Spam. Headers only;
   bodies are never fetched. Drafts show the masked `To` address. An unchecked
   mailbox or a missing Drafts/Spam folder is named as `not checked` (and
   reported as `COULD NOT CHECK`), never shown as `(none)`.
7. **eBikeLocal shop claims** — all `shop_claims` with `status='pending'`
   (pending claims ignore `--since`), showing `key, id, shop_id,
   claimant_role, message, status, submitted_at`. Prints "not checked" when
   `EBL_DATABASE_URL` is unset.

## Masking

Every displayed field is scrubbed before it reaches the report (text or
JSON):

- Email addresses become `ab***@example.com`, including inside bodies and
  links.
- Login/verification codes become `<code>`.
- Query strings are dropped from links (`https://example.com/reset?token=…`
  becomes `https://example.com/reset`).
- Business phone numbers, street addresses and ZIP codes are kept readable so
  corrections can be made.
- Error text also has passwords, connection strings and credential-like
  `password=…` strings redacted.

## Keys and the state file

Each item has a short stable key: the first 8 characters of a queue/claim row
`id`, or the first 8 hex characters of a SHA-256 hash of a mailbox
`Message-ID`. Keys lengthen only if two clash.

The state file holds only `version`, `lastScan` and `handled` entries (key,
date and optional note — notes are email-masked and capped). It is written via
a temp file in the same directory followed by a rename. If it is damaged the
tool stops with a clear message and refuses to overwrite it.

## Exit codes

- `0` — every source was checked; report is complete.
- `2` — at least one source failed. The report prints
  `COULD NOT CHECK <source>` (and still shows every source that succeeded),
  the last-scan time is left unchanged, and the run is clearly marked
  incomplete. Sections 1–5 print `not checked` when the queue database failed;
  section 6 names each mailbox/folder that was not checked (including a
  missing Drafts or Spam folder).
- `1` — bad arguments, damaged state file, or a fatal write error.
