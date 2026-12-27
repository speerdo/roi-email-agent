// scripts/inbox-scan.ts
//
// REA-7: read-only inbox scan CLI.
//
//   tsx scripts/inbox-scan.ts --state <file> [--since YYYY-MM-DD] [--json]
//   tsx scripts/inbox-scan.ts --state <file> --handled <key> --note "<text>"
//
// Reads email_queue (and eBikeLocal shop_claims when EBL_DATABASE_URL is set)
// inside a read-only Neon transaction, and reads INBOX/Drafts/Spam headers per
// brand mailbox with a read-only ImapFlow mailbox lock. Sends nothing, changes
// nothing in the database or mailboxes. The only write is the local state file
// (atomic temp file + rename), and only after a clean scan.
//
// Exit codes: 0 clean, 2 one or more sources could not be checked (last-scan
// time left unchanged), 1 usage/config/state-file error.

import 'dotenv/config';
import { neon } from '@neondatabase/serverless';
import { ImapFlow } from 'imapflow';
import { listBrands, type BrandProfile } from '../lib/brands/index.js';
import {
  StateFileError,
  appendUrlPasswords,
  collectInboxScan,
  errorMessage,
  exitCodeForReport,
  formatReportJson,
  formatReportText,
  imapSearchSince,
  loadStateFile,
  markHandledInFile,
  nextStateAfterScan,
  resolveSince,
  sanitizeErrorText,
  toDate,
  writeStateAtomic,
  type InboxScanState,
  type MailboxHeader,
  type QueueRow,
  type ShopClaimRow,
} from '../lib/inboxScan.js';

interface CliArgs {
  state: string;
  since?: string;
  json: boolean;
  handled?: string;
  note?: string;
}

const USAGE = `Usage:
  tsx scripts/inbox-scan.ts --state <file> [--since YYYY-MM-DD] [--json]
  tsx scripts/inbox-scan.ts --state <file> --handled <key> [--note "<text>"]`;

function parseArgs(argv: string[]): CliArgs {
  let state: string | undefined;
  let since: string | undefined;
  let handled: string | undefined;
  let note: string | undefined;
  let json = false;

  const takeValue = (flag: string, i: number): string => {
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${flag} needs a value`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--state') {
      state = takeValue(arg, i);
      i++;
    } else if (arg === '--since') {
      since = takeValue(arg, i);
      i++;
    } else if (arg === '--handled') {
      handled = takeValue(arg, i);
      i++;
    } else if (arg === '--note') {
      note = takeValue(arg, i);
      i++;
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!state) throw new Error('--state <file> is required');
  if (note !== undefined && handled === undefined) {
    throw new Error('--note is only valid with --handled');
  }
  return { state, since, json, handled, note };
}

function envSecrets(): string[] {
  const secrets = ['EMAIL_PASS', 'DD_EMAIL_PASS', 'EBL_EMAIL_PASS', 'DATABASE_URL', 'EBL_DATABASE_URL']
    .map((key) => process.env[key])
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  return appendUrlPasswords(secrets, [process.env.DATABASE_URL, process.env.EBL_DATABASE_URL]);
}

function credentialsFor(brand: BrandProfile): { user: string; pass: string } | null {
  const prefix = brand.envPrefix;
  const user = process.env[prefix ? `${prefix}_EMAIL_USER` : 'EMAIL_USER'];
  const pass = process.env[prefix ? `${prefix}_EMAIL_PASS` : 'EMAIL_PASS'];
  if (!user || !pass) return null;
  return { user, pass };
}

// ---- Queue (read-only transaction) ---------------------------------------

interface RawQueueRow {
  id: string;
  brand: string;
  message_id: string;
  from_addr: string;
  from_name: string | null;
  reply_to: string | null;
  subject: string | null;
  body_snippet: string | null;
  category: string | null;
  should_reply: boolean | null;
  draft_reply: string | null;
  status: string | null;
  skip_reason: string | null;
  error_detail: string | null;
  received_at: Date | string | null;
  created_at: Date | string | null;
  updated_at: Date | string | null;
  in_reply_to: string | null;
}

async function readQueueRows(): Promise<QueueRow[]> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const sql = neon(url);
  const results = await sql.transaction(
    [
      sql`SELECT id, brand, message_id, from_addr, from_name, reply_to, subject,
                 body_snippet, category, should_reply, draft_reply, status,
                 skip_reason, error_detail, received_at, created_at, updated_at,
                 in_reply_to
          FROM email_queue
          ORDER BY received_at DESC NULLS LAST, created_at DESC`,
    ],
    { readOnly: true },
  );
  const raw = (results[0] ?? []) as unknown as RawQueueRow[];
  return raw.map((row) => ({
    id: row.id,
    brand: row.brand,
    messageId: row.message_id,
    fromAddr: row.from_addr,
    fromName: row.from_name,
    replyTo: row.reply_to,
    subject: row.subject,
    bodySnippet: row.body_snippet,
    category: row.category,
    shouldReply: row.should_reply,
    draftReply: row.draft_reply,
    status: row.status,
    skipReason: row.skip_reason,
    errorDetail: row.error_detail,
    receivedAt: row.received_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    inReplyTo: row.in_reply_to,
  }));
}

// ---- eBikeLocal shop_claims (read-only transaction) ----------------------

interface RawClaimRow {
  id: string;
  shop_id: string;
  claimant_role: string | null;
  message: string | null;
  status: string;
  submitted_at: Date | string | null;
}

async function readShopClaims(): Promise<ShopClaimRow[]> {
  const url = process.env.EBL_DATABASE_URL;
  if (!url) throw new Error('EBL_DATABASE_URL is not set');
  const sql = neon(url);
  // Pending claims ignore --since: an open claim must not disappear after a day.
  const results = await sql.transaction(
    [
      sql`SELECT id, shop_id, claimant_role, message, status, submitted_at
          FROM shop_claims
          WHERE status = 'pending'
          ORDER BY submitted_at DESC`,
    ],
    { readOnly: true },
  );
  const raw = (results[0] ?? []) as unknown as RawClaimRow[];
  return raw.map((row) => ({
    id: row.id,
    shop_id: row.shop_id,
    claimant_role: row.claimant_role,
    message: row.message,
    status: row.status,
    submitted_at: row.submitted_at,
  }));
}

// ---- Mailbox headers (read-only mailbox locks) ----------------------------

const FOLDER_FALLBACKS: Record<string, readonly string[]> = {
  Drafts: ['Drafts', 'INBOX.Drafts'],
  Spam: ['Spam', 'Junk', 'INBOX.Spam', 'INBOX.Junk'],
};

async function readMailboxHeaders(
  brand: BrandProfile,
  auth: { user: string; pass: string },
  host: string,
  port: number,
  since: Date,
): Promise<{ headers: MailboxHeader[]; missingFolders: string[] }> {
  const client = new ImapFlow({
    host,
    port,
    secure: true,
    auth,
    logger: false,
    disableAutoIdle: true,
    socketTimeout: 30_000,
    connectionTimeout: 15_000,
    greetingTimeout: 12_000,
  });
  // ImapFlow's error event has no default listener; without one an error can
  // crash the whole process instead of letting the failed command reject.
  client.on('error', () => {
    /* surfaced through the rejected command below */
  });

  try {
    await client.connect();
    const boxes = await client.list();
    const folderPath = (folder: 'INBOX' | 'Drafts' | 'Spam'): string | undefined => {
      if (folder === 'INBOX') return 'INBOX';
      const special = boxes.find((b) => b.specialUse === (folder === 'Drafts' ? '\\Drafts' : '\\Junk'));
      if (special) return special.path;
      for (const name of FOLDER_FALLBACKS[folder] ?? []) {
        const hit = boxes.find((b) => b.path.toLowerCase() === name.toLowerCase());
        if (hit) return hit.path;
      }
      return undefined;
    };

    const headers: MailboxHeader[] = [];
    const missingFolders: string[] = [];
    for (const folder of ['INBOX', 'Drafts', 'Spam'] as const) {
      const path = folderPath(folder);
      if (!path) {
        // Missing Drafts/Spam must surface as COULD NOT CHECK, not silently vanish.
        if (folder !== 'INBOX') missingFolders.push(folder);
        continue;
      }
      const lock = await client.getMailboxLock(path, { readOnly: true });
      try {
        // Pad the IMAP date search by one day; buildReport applies the exact
        // timestamp cutoff (SINCE is date-only and can disagree on timezone).
        const found = await client.search({ since: imapSearchSince(since) }, { uid: true });
        if (found === false || found === undefined) {
          throw new Error(`IMAP search failed for ${folder}`);
        }
        const uids = Array.isArray(found) ? found.filter((u): u is number => typeof u === 'number') : [];
        if (uids.length === 0) continue;
        uids.sort((a, b) => a - b);
        const BATCH = 200;
        for (let i = 0; i < uids.length; i += BATCH) {
          const range = uids.slice(i, i + BATCH).join(',');
          for await (const msg of client.fetch(
            range,
            { uid: true, envelope: true, internalDate: true },
            { uid: true },
          )) {
            const env = msg.envelope;
            const from = env?.from?.[0];
            const to = env?.to?.[0];
            const date =
              toDate(msg.internalDate) ?? toDate(env?.date) ?? null;
            headers.push({
              brand: brand.id,
              folder,
              uid: msg.uid,
              messageId: env?.messageId ?? null,
              fromName: from?.name ?? null,
              fromAddr: from?.address ?? null,
              toName: to?.name ?? null,
              toAddr: to?.address ?? null,
              subject: env?.subject ?? null,
              receivedAt: date,
            });
          }
        }
      } finally {
        lock.release();
      }
    }
    return { headers, missingFolders };
  } finally {
    try {
      await client.logout();
    } catch {
      try {
        client.close();
      } catch {
        /* already closed */
      }
    }
  }
}

// ---- Commands -------------------------------------------------------------

function runHandled(args: CliArgs): number {
  const now = new Date();
  const { entry } = markHandledInFile(args.state, args.handled ?? '', args.note, now);
  if (args.json) {
    console.log(
      JSON.stringify({ handled: args.handled, date: entry.date, note: entry.note ?? null }, null, 2),
    );
  } else {
    console.log(
      `Marked ${args.handled} handled on ${entry.date}${entry.note ? ` — ${entry.note}` : ''}.`,
    );
  }
  return 0;
}

async function runScan(args: CliArgs): Promise<number> {
  const now = new Date();
  const secrets = envSecrets();
  const state: InboxScanState = loadStateFile(args.state);
  const since = resolveSince(args.since, state, now);

  const host = process.env.EMAIL_IMAP_HOST;
  const port = Number(process.env.EMAIL_IMAP_PORT || '993');
  const claimsConfigured = Boolean(process.env.EBL_DATABASE_URL);

  const report = await collectInboxScan({
    now,
    since,
    state,
    secrets,
    readers: {
      brands: listBrands(),
      readQueue: readQueueRows,
      readMailbox: (brand) => {
        const creds = credentialsFor(brand);
        if (!creds) throw new Error('mailbox credentials are not configured');
        if (!host) throw new Error('EMAIL_IMAP_HOST is not set');
        if (!Number.isInteger(port) || port <= 0) throw new Error('EMAIL_IMAP_PORT is not valid');
        return readMailboxHeaders(brand, creds, host, port, since);
      },
      readClaims: claimsConfigured ? () => readShopClaims() : null,
    },
  });

  console.log(args.json ? formatReportJson(report) : formatReportText(report));

  if (report.ok) {
    const next = nextStateAfterScan(state, report, now);
    try {
      writeStateAtomic(args.state, next);
    } catch (err) {
      console.error(`Could not update state file: ${sanitizeErrorText(errorMessage(err), secrets)}`);
      return 1;
    }
  }
  return exitCodeForReport(report);
}

async function main(): Promise<void> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(errorMessage(err));
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  try {
    const code = args.handled !== undefined ? runHandled(args) : await runScan(args);
    process.exitCode = code;
  } catch (err) {
    const secrets = envSecrets();
    if (err instanceof StateFileError) {
      console.error(`Inbox scan stopped: ${sanitizeErrorText(err.message, secrets, 400)}`);
    } else {
      console.error(`Inbox scan failed: ${sanitizeErrorText(errorMessage(err), secrets, 300)}`);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`Inbox scan failed: ${sanitizeErrorText(errorMessage(err), envSecrets(), 300)}`);
  process.exitCode = 1;
});
