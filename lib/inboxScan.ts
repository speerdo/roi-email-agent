// lib/inboxScan.ts
//
// REA-7: read-only inbox scan. Sorts queue rows and mailbox headers into the
// report sections, masks sensitive text, merges handled state and formats the
// output. No network or database/mailbox access lives here: callers inject
// readers (see collectInboxScan) and the CLI wires up Neon + IMAP.
//
// The scan is read-only by design. It never sends mail and never writes to the
// database or a mailbox; the only file it writes is the local state file
// (keys, dates and notes only), atomically via a temp file + rename.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { FOLLOWUP_CATEGORIES, findListingPromise } from './followup.js';
import type { BrandProfile } from './brands/types.js';

// ---- Input types ----------------------------------------------------------

/** A row from email_queue (snake_case DB columns mapped to camelCase). */
export interface QueueRow {
  id: string;
  brand: string;
  messageId: string | null;
  fromAddr: string;
  fromName: string | null;
  replyTo: string | null;
  subject: string | null;
  bodySnippet: string | null;
  category: string | null;
  shouldReply: boolean | null;
  draftReply: string | null;
  status: string | null;
  skipReason: string | null;
  errorDetail: string | null;
  receivedAt: Date | string | null;
  createdAt: Date | string | null;
  updatedAt: Date | string | null;
  inReplyTo?: string | null;
}

/** Header-only view of a mailbox message. Bodies are never fetched. */
export interface MailboxHeader {
  brand: string;
  /** Logical folder: INBOX | Drafts | Spam. */
  folder: string;
  uid: number;
  messageId: string | null;
  fromName: string | null;
  fromAddr: string | null;
  /** Envelope To recipient (shown for Drafts, where From is often absent). */
  toName?: string | null;
  toAddr?: string | null;
  subject: string | null;
  receivedAt: Date | string | null;
}

/** What a brand mailbox reader returns. Missing folders are reported, not hidden. */
export interface MailboxReadResult {
  headers: MailboxHeader[];
  /** Folder labels (e.g. 'Drafts', 'Spam') not present in this mailbox. */
  missingFolders?: string[];
}

/** Pending row from eBikeLocal's shop_claims table. */
export interface ShopClaimRow {
  id: string;
  shop_id: string;
  claimant_role: string | null;
  message: string | null;
  status: string;
  submitted_at: Date | string | null;
}

export interface SourceFailure {
  source: string;
  error: string;
}

// ---- State file -----------------------------------------------------------

export interface HandledEntry {
  /** YYYY-MM-DD when the item was marked handled. */
  date: string;
  note?: string;
}

/** The state file holds ONLY keys, dates and notes (plus lastScan). */
export interface InboxScanState {
  version: 1;
  lastScan: string | null;
  handled: Record<string, HandledEntry>;
}

export class StateFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StateFileError';
  }
}

export function emptyState(): InboxScanState {
  return { version: 1, lastScan: null, handled: {} };
}

const HANDLED_KEY_RE = /^[A-Za-z0-9_-]{4,128}$/;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Parse and validate state-file text. Throws StateFileError when damaged. */
export function parseState(text: string): InboxScanState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new StateFileError('not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new StateFileError('top level must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new StateFileError('missing or unsupported version (expected 1)');
  }
  let lastScan: string | null;
  if (obj.lastScan === null || obj.lastScan === undefined) {
    lastScan = null;
  } else if (typeof obj.lastScan === 'string' && !Number.isNaN(new Date(obj.lastScan).getTime())) {
    lastScan = obj.lastScan;
  } else {
    throw new StateFileError('lastScan must be an ISO timestamp or null');
  }
  if (typeof obj.handled !== 'object' || obj.handled === null || Array.isArray(obj.handled)) {
    throw new StateFileError('handled must be an object');
  }
  const handled: Record<string, HandledEntry> = {};
  for (const [key, val] of Object.entries(obj.handled as Record<string, unknown>)) {
    if (!HANDLED_KEY_RE.test(key)) {
      throw new StateFileError(`invalid handled key "${key}"`);
    }
    if (typeof val !== 'object' || val === null || Array.isArray(val)) {
      throw new StateFileError(`handled entry "${key}" must be an object`);
    }
    const entry = val as Record<string, unknown>;
    if (typeof entry.date !== 'string' || !DATE_ONLY_RE.test(entry.date)) {
      throw new StateFileError(`handled entry "${key}" has an invalid date`);
    }
    if (entry.note !== undefined && typeof entry.note !== 'string') {
      throw new StateFileError(`handled entry "${key}" has an invalid note`);
    }
    const clean: HandledEntry = { date: entry.date };
    if (typeof entry.note === 'string' && entry.note.length > 0) clean.note = entry.note;
    handled[key] = clean;
  }
  return { version: 1, lastScan, handled };
}

/**
 * Load the state file. A missing file starts fresh (empty state). A file that
 * exists but is damaged throws StateFileError — callers must stop and never
 * overwrite it.
 */
export function loadStateFile(path: string): InboxScanState {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
    throw new StateFileError(`could not read state file ${path}: ${errorMessage(err)}`);
  }
  try {
    return parseState(text);
  } catch (err) {
    if (err instanceof StateFileError) {
      throw new StateFileError(`state file ${path} is damaged (${err.message}); refusing to overwrite it`);
    }
    throw err;
  }
}

/** Write JSON to a temp file beside `path`, then rename over `path`. */
export function writeStateAtomic(path: string, state: InboxScanState): void {
  const sorted: Record<string, HandledEntry> = {};
  for (const key of Object.keys(state.handled).sort()) {
    const entry = state.handled[key];
    if (!entry) continue;
    sorted[key] = entry.note ? { date: entry.date, note: entry.note } : { date: entry.date };
  }
  const payload = `${JSON.stringify({ version: 1, lastScan: state.lastScan, handled: sorted }, null, 2)}\n`;
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* temp file never created or already gone */
    }
    throw err;
  }
}

export function normalizeHandledKey(key: string): string {
  const k = key.trim();
  if (!HANDLED_KEY_RE.test(k)) {
    throw new Error('--handled needs a key from the report (4-128 letters, digits, _ or -)');
  }
  return k;
}

/**
 * Mark one item done. The note is masked and capped so the state file never
 * holds email addresses or email text. lastScan is left untouched.
 */
export function markHandled(
  state: InboxScanState,
  key: string,
  note: string | undefined,
  now: Date,
): InboxScanState {
  const k = normalizeHandledKey(key);
  const existing = state.handled[k];
  const cleanNote =
    note !== undefined ? shortenText(maskText(note), 300) : existing?.note;
  const entry: HandledEntry = { date: now.toISOString().slice(0, 10) };
  if (cleanNote) entry.note = cleanNote;
  return {
    ...state,
    handled: { ...state.handled, [k]: entry },
  };
}

/** File-backed --handled: loads, marks, writes atomically, returns the entry. */
export function markHandledInFile(
  path: string,
  key: string,
  note: string | undefined,
  now: Date,
): { state: InboxScanState; entry: HandledEntry } {
  const state = loadStateFile(path);
  const next = markHandled(state, key, note, now);
  const k = normalizeHandledKey(key);
  writeStateAtomic(path, next);
  const entry = next.handled[k];
  if (!entry) throw new Error('handled entry missing after update');
  return { state: next, entry };
}

/** A successful scan advances lastScan; a failed one leaves it unchanged. */
export function nextStateAfterScan(
  state: InboxScanState,
  report: Pick<ScanReport, 'ok'>,
  now: Date,
): InboxScanState {
  if (!report.ok) return state;
  return { ...state, lastScan: now.toISOString() };
}

// ---- Dates ----------------------------------------------------------------

type DateInput = Date | string | number | null | undefined;

export function toDate(value: DateInput): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'string' && value.trim() === '') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Parse a --since YYYY-MM-DD value as 00:00 UTC. */
export function parseSinceArg(value: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) throw new Error(`--since must be YYYY-MM-DD (got "${value}")`);
  const d = new Date(`${value.trim()}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value.trim()) {
    throw new Error(`--since is not a valid date: "${value}"`);
  }
  return d;
}

/** Default: --since if given, else the state file's last scan, else 7 days. */
export function resolveSince(
  sinceArg: string | undefined,
  state: InboxScanState,
  now: Date,
): Date {
  if (sinceArg !== undefined) return parseSinceArg(sinceArg);
  if (state.lastScan) {
    const last = toDate(state.lastScan);
    if (last) return last;
  }
  return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
}

/**
 * IMAP SEARCH SINCE is date-only (UTC date vs server-local date can miss
 * messages near midnight), so search from one day earlier and let
 * buildReport apply the exact timestamp cutoff.
 */
export function imapSearchSince(since: Date): Date {
  return new Date(since.getTime() - 24 * 60 * 60 * 1000);
}

// ---- Masking / redaction --------------------------------------------------

// The leading boundary is what keeps these linear on long runs of letters
// (a long run is one candidate, not one per character). Local parts and
// domain labels are deliberately unbounded: automated senders use long reply
// addresses, and the boundary already prevents rescans from every position.
const EMAIL_ADDR = String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+`;
const EMAIL_RE = new RegExp(String.raw`(?<![A-Za-z0-9._%+-])${EMAIL_ADDR}`, 'g');
const ENCODED_EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+)(?:%2540|%40)([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/gi;
const LINK_RE = /\b(?:https?:\/\/|www\.|mailto:)[^\s<>"'`]+/gi;

/**
 * Mask every email address: `jane.doe@example.com` -> `ja***@example.com`.
 * Also handles URL-encoded `%40` addresses (and double-encoded `%2540`) that
 * appear in links.
 */
export function maskEmails(input: string): string {
  if (!input) return '';
  const mask = (local: string, domain: string): string =>
    `${local.slice(0, Math.min(2, local.length))}***@${domain}`;
  return input
    .replace(EMAIL_RE, (match) => {
      const at = match.lastIndexOf('@');
      if (at <= 0) return match;
      return mask(match.slice(0, at), match.slice(at + 1));
    })
    .replace(ENCODED_EMAIL_RE, (_match, local: string, domain: string) => mask(local, domain));
}

/** Drop query strings (and fragments after `?`) from http(s)/www/mailto links. */
export function stripLinkQueries(input: string): string {
  if (!input) return '';
  return input.replace(LINK_RE, (url) => {
    const q = url.indexOf('?');
    return q === -1 ? url : url.slice(0, q);
  });
}

// A code-shaped token: the whole hyphenated run (at least one digit), or two
// groups split by one space. It is taken whole or not at all, so no tail leaks.
// CODE_RE is anchored by its context word; CODE_TOKEN adds a leading boundary
// for the patterns that start with the code.
const CODE_BODY = String.raw`(?:\d{3} \d{3,4}|(?!(?:is|are) )[A-Za-z]{2,4} \d{3,6}|(?=[A-Za-z0-9-]{0,24}\d)[A-Za-z0-9]{1,20}(?:-[A-Za-z0-9]{1,20}){0,4})(?!-?[A-Za-z0-9])`;
const CODE_TOKEN = String.raw`(?<![A-Za-z0-9-])${CODE_BODY}`;
const CODE_NOUN = String.raw`(?:code|pin|passcode|otp)`;
const CODE_WS = String.raw`[ \t]{1,16}`;
// Verbs/nouns like verify, access, reset and security only count when a code
// noun sits beside them ("verify code 1234", NOT "verify 217-555-0142").
const CODE_CONTEXT = String.raw`(?:\b(?:login|log[ -]?in|sign[ -]?in|verification|verify|security|one[ -]?time|authentication|auth|reset|confirmation|access|2fa|two[ -]?factor)${CODE_WS}${CODE_NOUN}\b|\b(?:confirmation|verification)${CODE_WS}number\b|\b${CODE_NOUN}\b)`;
// Bounded, non-overlapping whitespace/punctuation groups: no adjacent \s*
// runs, and allows "is:" / "is -" / "=" / "#" / "(" / "*" decorations.
const CODE_SEP = String.raw`[ \t]{0,16}(?:(?:is|are)\b[ \t]{0,16})?(?:[:=#(*-]{1,3}[ \t]{0,16}){0,2}`;
const CODE_RE = new RegExp(`(${CODE_CONTEXT})(${CODE_SEP})(${CODE_BODY})`, 'gi');
const CODE_FIRST_RE = new RegExp(
  `(${CODE_TOKEN})(${CODE_WS}is${CODE_WS}(?:your|the)${CODE_WS}(?:[A-Za-z0-9-]{1,64}${CODE_WS}){0,3}?${CODE_NOUN}\\b)`,
  'gi',
);
const ENTER_RE = new RegExp(
  `(\\b(?:enter|type|paste|use)${CODE_WS})(${CODE_TOKEN})(${CODE_WS}(?:to${CODE_WS})?(?:(?:sign|log)[ -]?in|verify)\\b)`,
  'gi',
);
const BARE_CODE_CONTEXT_RE = /^(?:code|pin|passcode|otp)$/i;
const NON_CODE_PRECEDER_RE =
  /(?:^|[^A-Za-z])(?:zip|postal|area|shop|store|promo|coupon|discount|country|dial(?:ing)?|phone|address|business)\s+$/i;
const NON_CODE_PHRASE_RE =
  /(?:zip|postal|area|shop|store|promo|coupon|discount|country|dial(?:ing)?|phone|address|business)\s+(?:code|pin|passcode|otp)\b/i;

/**
 * Replace login / verification codes with `<code>`. Only code-shaped tokens in
 * a code context are replaced (a code noun must be present), and ZIP/postal/
 * area/shop/promo "code" phrases are skipped so phone numbers, addresses and
 * ZIP codes stay readable.
 */
export function maskLoginCodes(input: string): string {
  if (!input) return '';
  const replaced = input.replace(
    CODE_RE,
    (match: string, context: string, sep: string, _token: string, offset: number, whole: string) => {
      if (BARE_CODE_CONTEXT_RE.test(context.trim())) {
        const before = whole.slice(Math.max(0, offset - 40), offset);
        if (NON_CODE_PRECEDER_RE.test(before)) return match;
      }
      return `${context}${sep}<code>`;
    },
  );
  // "482913 is your login code" / "G-482913 is your Google verification code"
  // — code first, noun after.
  const codeFirst = replaced.replace(CODE_FIRST_RE, (match: string, _token: string, rest: string) =>
    NON_CODE_PHRASE_RE.test(match) ? match : `<code>${rest}`,
  );
  // "Enter 482 913 to sign in" / "Type ABC-1234 to verify" — code first, verb after.
  return codeFirst.replace(ENTER_RE, (_match, lead: string, _code: string, trail: string) => `${lead}<code>${trail}`);
}

/** The env var name of one of a brand's mailbox settings. */
function mailboxVar(brand: BrandProfile, name: 'USER' | 'PASS'): string {
  return brand.envPrefix ? `${brand.envPrefix}_EMAIL_${name}` : `EMAIL_${name}`;
}

/** A brand with neither half of its mailbox login set. */
export class NotConfiguredError extends Error {}

/** A brand's mailbox login. Throws when it is absent or only half there. */
export function mailboxCredentials(
  brand: BrandProfile,
  env: Readonly<Record<string, string | undefined>>,
): { user: string; pass: string } {
  const user = env[mailboxVar(brand, 'USER')];
  const pass = env[mailboxVar(brand, 'PASS')];
  if (user && pass) return { user, pass };
  if (!user && !pass) throw new NotConfiguredError('mailbox credentials are not configured');
  throw new Error(`mailbox credentials are incomplete (set both ${mailboxVar(brand, 'USER')} and ${mailboxVar(brand, 'PASS')})`);
}

/** Every value the report must never print: each brand's mailbox password and
 *  the database URLs, plus the passwords inside those URLs. */
export function scanSecrets(
  env: Readonly<Record<string, string | undefined>>,
  brands: readonly BrandProfile[],
): string[] {
  const keys = [...brands.map((b) => mailboxVar(b, 'PASS')), 'DATABASE_URL', 'EBL_DATABASE_URL'];
  const secrets = keys
    .map((key) => env[key])
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  return appendUrlPasswords(secrets, [env.DATABASE_URL, env.EBL_DATABASE_URL]);
}

/**
 * Add embedded URL passwords (raw and percent-decoded) to a secrets list.
 * Unparseable URLs are ignored so callers can pass env values defensively.
 */
export function appendUrlPasswords(
  secrets: string[],
  urls: readonly (string | undefined)[],
): string[] {
  for (const raw of urls) {
    if (!raw) continue;
    try {
      const url = new URL(raw);
      const password = url.password;
      if (!password) continue;
      secrets.push(password);
      try {
        const decoded = decodeURIComponent(password);
        if (decoded && decoded !== password) secrets.push(decoded);
      } catch {
        /* malformed percent escape: keep the raw password only */
      }
    } catch {
      /* not a parseable URL: carry on without crashing */
    }
  }
  return secrets;
}

/** Remove secrets, connection strings and credential-like assignments. */
export function redactSecrets(input: string, secrets: readonly string[] = []): string {
  if (!input) return '';
  let out = input;
  const values = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 3))]
    .sort((a, b) => b.length - a.length);
  for (const value of values) {
    out = out.split(value).join('[redacted]');
    const encoded = encodeURIComponent(value);
    if (encoded !== value) out = out.split(encoded).join('[redacted]');
  }
  out = out.replace(
    /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss):\/\/[^\s"'<>]+/gi,
    '[redacted]',
  );
  // A URL login only counts before the first `/` of the host part: userinfo
  // cannot contain `/`, so `https://example.com/u/12:jane@example.com` is not
  // treated as credentials (the address is masked by maskEmails instead).
  out = out.replace(
    /\b(?:https?|ftp|smtp|smtps|imap|imaps):\/\/[^\s"'<>/@:]*:[^\s"'<>/@]*@[^\s"'<>]+/gi,
    '[redacted]',
  );
  out = out.replace(
    /\b(?:password|passwd|pwd|pass|secret|api[_-]?key|token)[ \t]{0,16}[:=][ \t]{0,16}[^\s,;]+/gi,
    '[redacted]',
  );
  return out;
}

/** Collapse whitespace and cap length with an ellipsis. */
export function shortenText(input: string, max = 160): string {
  const flat = input.replace(/\s+/g, ' ').trim();
  if (max <= 1) return flat.slice(0, Math.max(0, max));
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}

const MAX_MASK_INPUT = 8000;

/** Collapse whitespace, then cap at 8,000 chars without cutting a word in half. */
export function capForMask(input: string): string {
  const flat = input.replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_MASK_INPUT) return flat;
  const slice = flat.slice(0, MAX_MASK_INPUT);
  const lastSpace = slice.lastIndexOf(' ');
  return lastSpace > 0 ? slice.slice(0, lastSpace) : '[text too long]';
}

/** Mask links, codes and addresses; redact secrets and connection strings. */
export function maskText(input: string, secrets: readonly string[] = []): string {
  if (!input) return '';
  let out = capForMask(input);
  out = redactSecrets(out, secrets);
  out = stripLinkQueries(out);
  out = maskEmails(out);
  out = maskLoginCodes(out);
  return out;
}

/** Masked, single-line, shortened text (used for error reasons). */
export function sanitizeErrorText(
  input: string,
  secrets: readonly string[] = [],
  max = 160,
): string {
  return shortenText(maskText(input ?? '', secrets), max);
}

function cleanField(
  value: string | null | undefined,
  secrets: readonly string[] | undefined,
  max: number,
): string {
  if (!value) return '';
  return shortenText(maskText(value, secrets ?? []), max);
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const base = err.message || err.name || 'Error';
    const responseText = (err as Error & { responseText?: unknown }).responseText;
    if (typeof responseText === 'string') {
      const extra = responseText.replace(/\s+/g, ' ').trim();
      if (extra && !base.includes(extra)) return `${base}: ${extra}`;
    }
    return base;
  }
  return String(err);
}

// ---- Sender classification ------------------------------------------------

const NOREPLY_LOCAL_RE =
  /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|mailer-daemon|postmaster|bounces?|notifications?|alerts?|auto(?:matic)?[-_.]?(?:reply|responder)|newsletter)(?:[+._-].*)?$/i;

const SOCIAL_DOMAINS: readonly string[] = [
  'facebook.com',
  'facebookmail.com',
  'instagram.com',
  'twitter.com',
  'x.com',
  'linkedin.com',
  'tiktok.com',
  'pinterest.com',
  'nextdoor.com',
  'reddit.com',
  'youtube.com',
  'snapchat.com',
  'discord.com',
  'threads.net',
  'tumblr.com',
  'mastodon.social',
];

export function isSocialSenderDomain(domain: string): boolean {
  const d = domain.trim().toLowerCase();
  if (!d) return false;
  return SOCIAL_DOMAINS.some((s) => d === s || d.endsWith(`.${s}`));
}

/** True for no-reply / bot senders and social-network notifications. */
export function isNoReplyOrSocial(fromAddr: string | null | undefined): boolean {
  const addr = (fromAddr ?? '').trim().toLowerCase();
  if (!addr) return false;
  const at = addr.lastIndexOf('@');
  if (at <= 0) return false;
  const local = addr.slice(0, at);
  const domain = addr.slice(at + 1);
  return NOREPLY_LOCAL_RE.test(local) || isSocialSenderDomain(domain);
}

// ---- Keys -----------------------------------------------------------------

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

const ID_BASE_RE = /[^a-z0-9]/g;

function idBase(id: string): string {
  return id.trim().toLowerCase().replace(ID_BASE_RE, '');
}

export function normalizeMessageId(id: string | null | undefined): string {
  if (!id) return '';
  return id.trim().replace(/^<+/, '').replace(/>+$/, '').trim().toLowerCase();
}

// Must match lib/poll/runner.ts fallbackMessageId(): ROI keeps the original
// `no-message-id:<uid>` form; other brands namespace by brand so UIDs from
// different mailboxes never collide.
export function fallbackMessageId(brand: string, uid: number): string {
  return brand === 'roi' ? `no-message-id:${uid}` : `no-message-id:${brand}:${uid}`;
}

function headerMessageKey(h: MailboxHeader): string {
  const id = normalizeMessageId(h.messageId);
  return id || fallbackMessageId(h.brand, h.uid);
}

function headerBase(h: MailboxHeader): string {
  const id = normalizeMessageId(h.messageId);
  return sha256Hex(id || `no-message-id:${h.brand}:${h.folder}:${h.uid}`);
}

/**
 * Count an item as handled when a stored key is an exact key or a prefix of
 * the item's full base (id / sha256 hash) at least as long as the item's
 * current key. A shorter stored key must not match, because it could hide the
 * wrong item.
 */
export function isHandledKey(state: InboxScanState, key: string, base: string): boolean {
  if (Object.prototype.hasOwnProperty.call(state.handled, key)) return true;
  if (!base) return false;
  for (const stored of Object.keys(state.handled)) {
    if (stored.length < key.length) continue;
    if (base.startsWith(stored)) return true;
  }
  return false;
}

const KEY_LENGTHS = [8, 12, 16, 24, 32, 48, 64] as const;

/**
 * Short stable keys: the first 8 chars of each base (row id / sha256 of a
 * Message-ID), lengthened for any group whose prefixes clash.
 */
export function assignKeys(bases: readonly string[]): string[] {
  const lengths = bases.map(() => 8);
  const keyAt = (i: number): string => (bases[i] ?? '').slice(0, lengths[i] ?? 8);
  for (let guard = 0; guard < 20; guard++) {
    const groups = new Map<string, number[]>();
    for (let i = 0; i < bases.length; i++) {
      const key = keyAt(i);
      const group = groups.get(key);
      if (group) group.push(i);
      else groups.set(key, [i]);
    }
    let changed = false;
    for (const idxs of groups.values()) {
      if (idxs.length < 2) continue;
      const distinct = new Set(idxs.map((i) => bases[i]));
      if (distinct.size < 2) continue; // identical base = same item
      for (const i of idxs) {
        const base = bases[i] ?? '';
        const next = KEY_LENGTHS.find((len) => len > (lengths[i] ?? 0));
        if (next !== undefined) {
          const newLen = Math.min(next, base.length);
          if (newLen > (lengths[i] ?? 0)) {
            lengths[i] = newLen;
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }
  return bases.map((_, i) => keyAt(i));
}

// ---- Bounce helpers -------------------------------------------------------

const EXTRACT_MAX = 8000;

/** Cap bounce-text input while keeping its line breaks intact. */
function capKeepLines(text: string, max = EXTRACT_MAX): string {
  return text.length > max ? text.slice(0, max) : text;
}

const FAILED_ADDRESS_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `Final-Recipient:[ \\t]{0,16}(?:rfc822[ \\t]{0,8};[ \\t]{0,8})?<?(?<![A-Za-z0-9._%+-])(${EMAIL_ADDR})>?`,
    'i',
  ),
  new RegExp(
    `X-Failed-Recipients:[ \\t]{0,16}<?(?<![A-Za-z0-9._%+-])(${EMAIL_ADDR})>?`,
    'i',
  ),
  new RegExp(`mailto:(?<![A-Za-z0-9._%+-])(${EMAIL_ADDR})`, 'i'),
  new RegExp(`<(?<![A-Za-z0-9._%+-])(${EMAIL_ADDR})>`),
];
const BARE_EMAIL_RE = new RegExp(String.raw`(?<![A-Za-z0-9._%+-])(${EMAIL_ADDR})`);
const BOUNCE_DIAG_RE = /Diagnostic-Code:[ \t]{0,16}([^\r\n]{1,512})/i;
const BOUNCE_STATUS_RE = /\b(5\d\d[ .-][\w .-]{2,80})/;

export function extractFailedAddress(text: string | null | undefined): string | null {
  if (!text) return null;
  const capped = capKeepLines(text);
  for (const re of FAILED_ADDRESS_PATTERNS) {
    const m = re.exec(capped);
    if (m?.[1]) return m[1].replace(/[.,;:]+$/, '').trim();
  }
  const bare = BARE_EMAIL_RE.exec(capped);
  return bare?.[1] ?? null;
}

export function extractBounceReason(text: string | null | undefined): string | null {
  if (!text) return null;
  const capped = capKeepLines(text);
  const diag = BOUNCE_DIAG_RE.exec(capped);
  if (diag?.[1]) return diag[1].trim().slice(0, 160);
  const status = BOUNCE_STATUS_RE.exec(capped);
  if (status?.[1]) return status[1].trim().slice(0, 160);
  return null;
}

// ---- Report types ---------------------------------------------------------

export interface DirectoryUpdateItem {
  key: string;
  brand: string;
  status: string;
  category: string | null;
  receivedAt: string | null;
  fromName: string;
  fromAddr: string;
  subject: string;
  promise: string | null;
  body: string;
  reason: 'category' | 'promise' | 'category+promise';
}

export interface WaitingItem {
  key: string;
  brand: string;
  status: string;
  category: string | null;
  receivedAt: string | null;
  hoursWaiting: number;
  fromName: string;
  fromAddr: string;
  subject: string;
  body: string;
}

export interface FailedItem {
  key: string;
  brand: string;
  status: string;
  category: string | null;
  receivedAt: string | null;
  updatedAt: string | null;
  fromName: string;
  fromAddr: string;
  subject: string;
  reason: string;
}

export interface SkippedItem {
  key: string;
  brand: string;
  category: string | null;
  skipReason: string | null;
  receivedAt: string | null;
  fromName: string;
  fromAddr: string;
  subject: string;
  /** Null for no-reply / social senders: never show their body. */
  body: string | null;
}

export interface BounceMatchedReply {
  key: string;
  subject: string;
  to: string;
  sentAt: string | null;
}

export interface BounceItem {
  key: string;
  brand: string;
  receivedAt: string | null;
  fromName: string;
  fromAddr: string;
  subject: string;
  failedAddr: string | null;
  reason: string | null;
  matchedReply: BounceMatchedReply | null;
}

export interface MailboxItem {
  key: string;
  brand: string;
  folder: string;
  receivedAt: string | null;
  fromName: string;
  fromAddr: string;
  toName: string;
  toAddr: string;
  subject: string;
}

export interface ClaimDisplayRow {
  key: string;
  id: string;
  shop_id: string;
  claimant_role: string | null;
  message: string | null;
  status: string;
  submitted_at: string | null;
}

export interface MailboxCheck {
  brand: string;
  folder: 'INBOX' | 'Drafts' | 'Spam';
  checked: boolean;
  error: string | null;
}

export interface RawMailboxCheck {
  brand: string;
  folder: 'INBOX' | 'Drafts' | 'Spam';
  checked: boolean;
  error?: string | null;
}

export interface MailboxSection {
  queueChecked: boolean;
  inboxNotQueued: MailboxItem[];
  drafts: MailboxItem[];
  spam: MailboxItem[];
  /** Per brand and folder: whether it was actually checked (JSON-safe). */
  checks: MailboxCheck[];
}

export type EbikeLocalClaimsSection =
  | { checked: false; configured: boolean }
  | { checked: true; rows: ClaimDisplayRow[] };

/** A report section that distinguishes "empty" from "source not checked". */
export interface SectionResult<T> {
  checked: boolean;
  items: T[];
}

export interface ScanReport {
  generatedAt: string;
  since: string;
  lastScan: string | null;
  ok: boolean;
  failures: SourceFailure[];
  /** Ready-to-print failure lines, also present in --json output. */
  notices: string[];
  /** Brands not set up yet: no login and never polled. Not checked, not a failure. */
  notConfigured: string[];
  sections: {
    directoryUpdates: SectionResult<DirectoryUpdateItem>;
    waiting: SectionResult<WaitingItem>;
    failed: SectionResult<FailedItem>;
    skipped: SectionResult<SkippedItem>;
    bounces: SectionResult<BounceItem>;
    mailbox: MailboxSection;
    ebikeLocalClaims: EbikeLocalClaimsSection;
  };
}

export interface BuildReportInput {
  now: Date;
  since: Date;
  queueRows: QueueRow[];
  mailboxHeaders: MailboxHeader[];
  /** null = claims were not checked (EBL_DATABASE_URL unset or query failed). */
  claims: ShopClaimRow[] | null;
  /** True when EBL_DATABASE_URL was set (distinguishes "not configured" from "failed"). */
  claimsConfigured?: boolean;
  state: InboxScanState;
  failures: SourceFailure[];
  /** False when the queue database failed: sections 1-5 say "not checked". */
  queueChecked?: boolean;
  /** Per brand/folder check outcomes. When omitted, every folder is assumed checked. */
  mailboxChecks?: RawMailboxCheck[];
  secrets?: readonly string[];
}

const HOUR_MS = 60 * 60 * 1000;
const WAITING_LIMIT_MS = 48 * HOUR_MS;
const SENDING_LIMIT_MS = 30 * 60 * 1000;
/** REA-5 queues a recycling request until its Discord card is posted. */
const AWAITING_CARD_LIMIT_MS = 2 * HOUR_MS;
const FOLDER_NOT_FOUND = 'folder not found in mailbox';
const NOT_CONFIGURED = 'not configured';

const NOISE_CATEGORIES: ReadonlySet<string> = new Set([
  'newsletter',
  'dmarc',
  'bounce',
  'recycling_request',
]);
/** REA-5 spam is shown despite its noise category: a real visitor who mistyped
 *  their ZIP would otherwise never be noticed. */
const SHOWN_SKIP_REASONS: ReadonlySet<string> = new Set(['recycling_form_spam']);
const NOISE_SKIP_REASONS: ReadonlySet<string> = new Set([
  'newsletter',
  'dmarc_report',
  'bounce',
  'recycling_form_make_handled',
  'recycling_request',
]);

function queueRowTime(row: QueueRow): Date | null {
  return toDate(row.receivedAt) ?? toDate(row.createdAt) ?? toDate(row.updatedAt);
}

/** For --since cutoffs (sections 4-5): the later of received_at and created_at. */
function queueCutoffTime(row: QueueRow): Date | null {
  const received = toDate(row.receivedAt);
  const created = toDate(row.createdAt);
  if (received && created) return received.getTime() >= created.getTime() ? received : created;
  return received ?? created;
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  const d = toDate(value);
  return d ? d.toISOString() : null;
}

function recipientOf(row: QueueRow): string {
  const replyTo = (row.replyTo ?? '').trim();
  const from = (row.fromAddr ?? '').trim();
  if (replyTo && replyTo.includes('@') && !/^unreadable/i.test(replyTo)) return replyTo.toLowerCase();
  return from.toLowerCase();
}

function isSkippedNoise(row: QueueRow): boolean {
  if (row.skipReason && SHOWN_SKIP_REASONS.has(row.skipReason)) return false;
  if (row.category && NOISE_CATEGORIES.has(row.category)) return true;
  if (row.skipReason && NOISE_SKIP_REASONS.has(row.skipReason)) return true;
  return false;
}

/**
 * Build the fully masked/sanitized report from raw rows and headers. Pure:
 * no I/O and no network.
 */
export function buildReport(input: BuildReportInput): ScanReport {
  const { now, since, queueRows, mailboxHeaders, state, secrets = [] } = input;
  const queueChecked = input.queueChecked ?? true;

  // Keys are assigned across every item (including handled/excluded rows) so
  // a key never shifts when an item is handled and matched replies share keys.
  const queueBases = queueRows.map((r) => idBase(r.id));
  const headerBases = mailboxHeaders.map((h) => headerBase(h));
  const claimBases = (input.claims ?? []).map((c) => idBase(c.id));
  const allKeys = assignKeys([...queueBases, ...headerBases, ...claimBases]);
  const queueKeys = allKeys.slice(0, queueBases.length);
  const headerKeys = allKeys.slice(queueBases.length, queueBases.length + headerBases.length);
  const claimKeys = allKeys.slice(queueBases.length + headerBases.length);

  const directoryUpdates: DirectoryUpdateItem[] = [];
  const waiting: WaitingItem[] = [];
  const failed: FailedItem[] = [];
  const skipped: SkippedItem[] = [];
  const bounces: BounceItem[] = [];

  const sentRows = queueRows
    .map((row, index) => ({ row, index, key: queueKeys[index] ?? '', time: toDate(row.updatedAt) ?? queueRowTime(row) }))
    .filter((entry) => entry.row.status === 'sent');

  for (let i = 0; i < queueRows.length; i++) {
    const row = queueRows[i];
    if (!row) continue;
    const key = queueKeys[i] ?? '';
    if (isHandledKey(state, key, queueBases[i] ?? '')) continue;

    const brand = row.brand || 'roi';
    const status = row.status ?? 'unknown';
    const receivedAt = queueRowTime(row);
    const receivedIso = receivedAt ? receivedAt.toISOString() : null;
    const fromName = cleanField(row.fromName, secrets, 80);
    const fromAddr = cleanField(row.fromAddr, secrets, 120);
    const subject = cleanField(row.subject, secrets, 180);
    const body = cleanField(row.bodySnippet, secrets, 400);

    const category = row.category ?? null;
    const promiseRaw = row.draftReply ? findListingPromise(row.draftReply) : null;
    const byCategory =
      category !== null && (FOLLOWUP_CATEGORIES.has(category) || category === 'listing_request');

    // 1. Directory updates still open — every status, no --since cutoff.
    if (byCategory || promiseRaw) {
      const promise = promiseRaw ? cleanField(promiseRaw, secrets, 300) : null;
      const reason: DirectoryUpdateItem['reason'] =
        byCategory && promise ? 'category+promise' : byCategory ? 'category' : 'promise';
      // Corrections put hours/brands at the end of the email: keep 1,200 chars.
      const longBody = cleanField(row.bodySnippet, secrets, 1200);
      directoryUpdates.push({
        key,
        brand,
        status,
        category,
        receivedAt: receivedIso,
        fromName,
        fromAddr,
        subject,
        promise,
        body: longBody,
        reason,
      });
      continue;
    }

    // 2. Waiting for a button — pending over 48 hours (no --since cutoff).
    if (status === 'pending') {
      if (receivedAt && now.getTime() - receivedAt.getTime() > WAITING_LIMIT_MS) {
        waiting.push({
          key,
          brand,
          status,
          category,
          receivedAt: receivedIso,
          hoursWaiting: Math.floor((now.getTime() - receivedAt.getTime()) / HOUR_MS),
          fromName,
          fromAddr,
          subject,
          body,
        });
      }
      continue;
    }

    // 3. Failed — error, sending for over 30 minutes, or no card 2 hours after
    // the request arrived (no --since cutoff).
    if (status === 'error' || status === 'sending' || status === 'awaiting_draft') {
      const updatedAt = toDate(row.updatedAt) ?? toDate(row.createdAt) ?? receivedAt;
      const sendingStuck =
        status === 'sending' &&
        updatedAt !== null &&
        now.getTime() - updatedAt.getTime() > SENDING_LIMIT_MS;
      // Age from arrival: a failing card post keeps touching updated_at.
      const cardOverdue =
        status === 'awaiting_draft' &&
        receivedAt !== null &&
        now.getTime() - receivedAt.getTime() > AWAITING_CARD_LIMIT_MS;
      if (status === 'error' || sendingStuck || cardOverdue) {
        const rawReason = cardOverdue
          ? `no Discord card yet, ${Math.floor((now.getTime() - receivedAt!.getTime()) / HOUR_MS)}h after it arrived`
          : (row.errorDetail ?? '').trim() ||
            (status === 'sending'
              ? `stuck in sending since ${updatedAt ? updatedAt.toISOString() : 'unknown'}`
              : 'no error detail recorded');
        failed.push({
          key,
          brand,
          status,
          category,
          receivedAt: receivedIso,
          updatedAt: isoOrNull(row.updatedAt),
          fromName,
          fromAddr,
          subject,
          reason: sanitizeErrorText(rawReason, secrets, 160),
        });
        continue;
      }
      continue;
    }

    // 5. Bounced replies — since-scoped, matched to the sent reply if the
    // failed address can be found. Checked before section 4 because bounce
    // rows are stored as status='skipped', skip_reason='bounce' but are
    // deliberately excluded from "skipped, worth a look".
    if (category === 'bounce' || row.skipReason === 'bounce') {
      const bounceCutoff = queueCutoffTime(row);
      if (!bounceCutoff || bounceCutoff.getTime() < since.getTime()) continue;
      const failedRaw = extractFailedAddress(row.bodySnippet);
      let matchedReply: BounceMatchedReply | null = null;
      if (failedRaw) {
        const target = failedRaw.toLowerCase();
        const candidates = sentRows
          .filter((entry) => recipientOf(entry.row) === target)
          .sort((a, b) => (b.time?.getTime() ?? 0) - (a.time?.getTime() ?? 0));
        // Prefer a reply sent from the same brand's mailbox before falling
        // back to another brand that wrote to the same address.
        const sameBrand = candidates.filter((entry) => (entry.row.brand || 'roi') === brand);
        const otherBrand = candidates.filter((entry) => (entry.row.brand || 'roi') !== brand);
        const ordered = [...sameBrand, ...otherBrand];
        const beforeOrAtBounce = ordered.filter(
          (entry) =>
            !entry.time || !receivedAt || entry.time.getTime() <= receivedAt.getTime() + 60_000,
        );
        const match = beforeOrAtBounce[0] ?? ordered[0];
        if (match) {
          matchedReply = {
            key: match.key,
            subject: cleanField(match.row.subject, secrets, 180),
            to: cleanField(recipientOf(match.row), secrets, 120),
            sentAt: match.time ? match.time.toISOString() : null,
          };
        }
      }
      const reasonRaw = extractBounceReason(row.bodySnippet);
      bounces.push({
        key,
        brand,
        receivedAt: receivedIso,
        fromName,
        fromAddr,
        subject,
        failedAddr: failedRaw ? cleanField(failedRaw, secrets, 120) : null,
        reason: reasonRaw ? sanitizeErrorText(reasonRaw, secrets, 160) : null,
        matchedReply,
      });
      continue;
    }

    // 4. Skipped, worth a look — since-scoped; drop newsletter/DMARC/
    // recycling_request noise. No-reply and social senders lose the body.
    if (status === 'skipped') {
      if (isSkippedNoise(row)) continue;
      const skippedCutoff = queueCutoffTime(row);
      if (!skippedCutoff || skippedCutoff.getTime() < since.getTime()) continue;
      const headerOnly = isNoReplyOrSocial(row.fromAddr);
      skipped.push({
        key,
        brand,
        category,
        skipReason: row.skipReason,
        receivedAt: receivedIso,
        fromName,
        fromAddr,
        subject,
        body: headerOnly ? null : body,
      });
    }
  }

  // 6. In the mailbox but not in the queue.
  const queueIds = new Set(
    queueRows.map((r) => normalizeMessageId(r.messageId)).filter((id) => id.length > 0),
  );
  const inboxNotQueued: MailboxItem[] = [];
  const drafts: MailboxItem[] = [];
  const spam: MailboxItem[] = [];

  for (let i = 0; i < mailboxHeaders.length; i++) {
    const h = mailboxHeaders[i];
    if (!h) continue;
    const key = headerKeys[i] ?? '';
    if (isHandledKey(state, key, headerBases[i] ?? '')) continue;
    const when = toDate(h.receivedAt);
    if (when && when.getTime() < since.getTime()) continue;
    const folder = (h.folder || '').toLowerCase();
    const item: MailboxItem = {
      key,
      brand: h.brand,
      folder: h.folder,
      receivedAt: when ? when.toISOString() : null,
      fromName: cleanField(h.fromName, secrets, 80),
      fromAddr: cleanField(h.fromAddr, secrets, 120),
      toName: cleanField(h.toName, secrets, 80),
      toAddr: cleanField(h.toAddr, secrets, 120),
      subject: cleanField(h.subject, secrets, 180),
    };
    if (folder === 'inbox') {
      if (!queueChecked) continue;
      const msgKey = headerMessageKey(h);
      if (!queueIds.has(msgKey)) inboxNotQueued.push(item);
    } else if (folder === 'drafts') {
      drafts.push(item);
    } else if (folder === 'spam') {
      spam.push(item);
    }
  }

  const byTimeDesc = (a: { receivedAt: string | null }, b: { receivedAt: string | null }): number =>
    (b.receivedAt ?? '').localeCompare(a.receivedAt ?? '');
  const byTimeAsc = (a: { receivedAt: string | null }, b: { receivedAt: string | null }): number =>
    (a.receivedAt ?? '').localeCompare(b.receivedAt ?? '');

  directoryUpdates.sort(byTimeAsc); // oldest promise first
  waiting.sort(byTimeDesc);
  failed.sort(byTimeDesc);
  skipped.sort(byTimeDesc);
  bounces.sort(byTimeDesc);
  inboxNotQueued.sort(byTimeDesc);
  drafts.sort(byTimeDesc);
  spam.sort(byTimeDesc);

  // 7. eBikeLocal shop claims with status='pending'. Pending claims ignore
  // --since so an open claim never disappears after a day.
  let ebikeLocalClaims: EbikeLocalClaimsSection;
  if (input.claims === null) {
    ebikeLocalClaims = { checked: false, configured: input.claimsConfigured ?? false };
  } else {
    const rows: ClaimDisplayRow[] = [];
    for (let i = 0; i < input.claims.length; i++) {
      const claim = input.claims[i];
      if (!claim) continue;
      if (claim.status !== 'pending') continue;
      const when = toDate(claim.submitted_at);
      const key = claimKeys[i] ?? '';
      if (isHandledKey(state, key, claimBases[i] ?? '')) continue;
      rows.push({
        key,
        id: claim.id,
        shop_id: claim.shop_id,
        claimant_role: claim.claimant_role
          ? cleanField(claim.claimant_role, secrets, 80)
          : null,
        message: claim.message ? cleanField(claim.message, secrets, 400) : null,
        status: cleanField(claim.status, secrets, 40),
        submitted_at: when ? when.toISOString() : null,
      });
    }
    rows.sort((a, b) => (b.submitted_at ?? '').localeCompare(a.submitted_at ?? ''));
    ebikeLocalClaims = { checked: true, rows };
  }

  const failures: SourceFailure[] = input.failures.map((f) => ({
    source: f.source,
    error: sanitizeErrorText(f.error, secrets, 200),
  }));
  const notices = failures.map(
    (f) => `COULD NOT CHECK ${f.source}${f.error ? `: ${f.error}` : ''}`,
  );
  const checks: MailboxCheck[] = (input.mailboxChecks ?? []).map((c) => ({
    brand: c.brand,
    folder: c.folder,
    checked: c.checked,
    error: c.checked ? null : sanitizeErrorText(c.error ?? 'not checked', secrets, 160),
  }));

  return {
    generatedAt: now.toISOString(),
    since: since.toISOString(),
    lastScan: state.lastScan,
    ok: failures.length === 0,
    failures,
    notices,
    notConfigured: [...new Set(checks.filter((c) => c.error === NOT_CONFIGURED).map((c) => c.brand))],
    sections: {
      directoryUpdates: { checked: queueChecked, items: directoryUpdates },
      waiting: { checked: queueChecked, items: waiting },
      failed: { checked: queueChecked, items: failed },
      skipped: { checked: queueChecked, items: skipped },
      bounces: { checked: queueChecked, items: bounces },
      mailbox: { queueChecked, inboxNotQueued, drafts, spam, checks },
      ebikeLocalClaims,
    },
  };
}

// ---- Orchestration (injected readers, no direct network) -----------------

export interface ScanReaders {
  brands: readonly BrandProfile[];
  readQueue: () => Promise<QueueRow[]>;
  readMailbox: (brand: BrandProfile) => Promise<MailboxReadResult | MailboxHeader[]>;
  /** null when EBL_DATABASE_URL is not set (claims "not checked"). */
  readClaims: (() => Promise<ShopClaimRow[]>) | null;
}

export interface CollectScanInput {
  now: Date;
  since: Date;
  state: InboxScanState;
  readers: ScanReaders;
  secrets?: readonly string[];
}

/**
 * Read every source independently. One database or mailbox failing records a
 * failure and lets the other sources finish; never stops the scan.
 */
export async function collectInboxScan(input: CollectScanInput): Promise<ScanReport> {
  const failures: SourceFailure[] = [];
  let queueRows: QueueRow[] = [];
  let queueChecked = true;

  try {
    queueRows = await input.readers.readQueue();
  } catch (err) {
    queueChecked = false;
    failures.push({ source: 'queue database', error: errorMessage(err) });
  }

  const mailboxHeaders: MailboxHeader[] = [];
  const mailboxChecks: RawMailboxCheck[] = [];
  const FOLDERS: readonly ('INBOX' | 'Drafts' | 'Spam')[] = ['INBOX', 'Drafts', 'Spam'];
  for (const brand of input.readers.brands) {
    try {
      const result = await input.readers.readMailbox(brand);
      const headers = Array.isArray(result) ? result : result.headers;
      const missingFolders = Array.isArray(result) ? [] : (result.missingFolders ?? []);
      mailboxHeaders.push(...headers);
      for (const folder of FOLDERS) {
        if (folder !== 'INBOX' && missingFolders.includes(folder)) {
          mailboxChecks.push({ brand: brand.id, folder, checked: false, error: FOLDER_NOT_FOUND });
          failures.push({ source: `${brand.id} ${folder} folder`, error: FOLDER_NOT_FOUND });
        } else {
          mailboxChecks.push({ brand: brand.id, folder, checked: true });
        }
      }
    } catch (err) {
      // No login is fine only for a brand that has never been polled. One with
      // rows in the queue has lost its login, and that is a failure.
      const notSetUp =
        err instanceof NotConfiguredError &&
        queueChecked &&
        !queueRows.some((row) => (row.brand || 'roi') === brand.id);
      const message = notSetUp ? NOT_CONFIGURED : errorMessage(err);
      if (!notSetUp) failures.push({ source: `${brand.id} mailbox`, error: message });
      for (const folder of FOLDERS) {
        mailboxChecks.push({ brand: brand.id, folder, checked: false, error: message });
      }
    }
  }

  let claims: ShopClaimRow[] | null = null;
  const claimsConfigured = input.readers.readClaims !== null;
  if (input.readers.readClaims) {
    try {
      claims = await input.readers.readClaims();
    } catch (err) {
      failures.push({ source: 'eBikeLocal claims', error: errorMessage(err) });
    }
  }

  return buildReport({
    now: input.now,
    since: input.since,
    queueRows,
    mailboxHeaders,
    claims,
    claimsConfigured,
    state: input.state,
    failures,
    queueChecked,
    mailboxChecks,
    secrets: input.secrets,
  });
}

/** 0 for a clean run, 2 when any source could not be checked. */
export function exitCodeForReport(report: Pick<ScanReport, 'ok'>): number {
  return report.ok ? 0 : 2;
}

// ---- Formatting -----------------------------------------------------------

function formatWhen(iso: string | null | undefined): string {
  if (!iso) return 'unknown date';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function fromLine(fromName: string, fromAddr: string): string {
  if (fromName && fromAddr) return `${fromName} <${fromAddr}>`;
  if (fromName) return fromName;
  return fromAddr ? `<${fromAddr}>` : '(unknown sender)';
}

function claimCell(value: string | null): string {
  return value === null || value === undefined || value === '' ? '' : value.replace(/[\r\n]+/g, ' ');
}

/** Human-readable report, sections strictly in order 1..7. */
export function formatReportText(report: ScanReport): string {
  const lines: string[] = [];
  lines.push(`Inbox scan — ${report.generatedAt}`);
  lines.push(
    `Since: ${report.since}${report.lastScan ? ` (last scan: ${report.lastScan})` : ' (no previous scan)'}`,
  );
  if (report.failures.length > 0) {
    for (const notice of report.notices) lines.push(notice);
    const n = report.failures.length;
    lines.push(
      `INCOMPLETE: ${n} source${n === 1 ? '' : 's'} could not be checked. Last scan time was not updated.`,
    );
  } else {
    lines.push(report.notConfigured.length === 0 ? 'All sources checked.' : 'All configured sources checked.');
  }
  for (const brand of report.notConfigured) {
    lines.push(`NOT CONFIGURED ${brand} mailbox: not checked.`);
  }

  const s = report.sections;
  const queueUnavailable = '  not checked (queue database unavailable)';

  // 1
  lines.push(
    '',
    s.directoryUpdates.checked
      ? `1. Directory updates still open (${s.directoryUpdates.items.length})`
      : '1. Directory updates still open (not checked)',
  );
  if (!s.directoryUpdates.checked) lines.push(queueUnavailable);
  else if (s.directoryUpdates.items.length === 0) lines.push('  (none)');
  for (const item of s.directoryUpdates.items) {
    lines.push(
      `- [${item.key}] ${item.brand} · ${item.status} · ${item.category ?? 'no category'} · ${formatWhen(item.receivedAt)}`,
    );
    lines.push(`  From: ${fromLine(item.fromName, item.fromAddr)}`);
    lines.push(`  Subject: ${item.subject || '(no subject)'}`);
    if (item.promise) lines.push(`  Promise: ${item.promise}`);
    lines.push(`  Body: ${item.body || '(no body snippet)'}`);
  }

  // 2
  lines.push(
    '',
    s.waiting.checked
      ? `2. Waiting for a button (${s.waiting.items.length})`
      : '2. Waiting for a button (not checked)',
  );
  if (!s.waiting.checked) lines.push(queueUnavailable);
  else if (s.waiting.items.length === 0) lines.push('  (none)');
  for (const item of s.waiting.items) {
    lines.push(
      `- [${item.key}] ${item.brand} · pending ${item.hoursWaiting}h · ${item.category ?? 'no category'} · ${formatWhen(item.receivedAt)}`,
    );
    lines.push(`  From: ${fromLine(item.fromName, item.fromAddr)}`);
    lines.push(`  Subject: ${item.subject || '(no subject)'}`);
    lines.push(`  Body: ${item.body || '(no body snippet)'}`);
  }

  // 3
  lines.push(
    '',
    s.failed.checked ? `3. Failed (${s.failed.items.length})` : '3. Failed (not checked)',
  );
  if (!s.failed.checked) lines.push(queueUnavailable);
  else if (s.failed.items.length === 0) lines.push('  (none)');
  for (const item of s.failed.items) {
    lines.push(
      `- [${item.key}] ${item.brand} · ${item.status} · ${item.category ?? 'no category'} · ${formatWhen(item.receivedAt)}`,
    );
    lines.push(`  From: ${fromLine(item.fromName, item.fromAddr)}`);
    lines.push(`  Subject: ${item.subject || '(no subject)'}`);
    lines.push(`  Reason: ${item.reason || '(none)'}`);
  }

  // 4
  lines.push(
    '',
    s.skipped.checked
      ? `4. Skipped, worth a look (${s.skipped.items.length})`
      : '4. Skipped, worth a look (not checked)',
  );
  if (!s.skipped.checked) lines.push(queueUnavailable);
  else if (s.skipped.items.length === 0) lines.push('  (none)');
  for (const item of s.skipped.items) {
    lines.push(
      `- [${item.key}] ${item.brand} · skipped (${item.skipReason ?? item.category ?? 'unknown'}) · ${item.category ?? 'no category'} · ${formatWhen(item.receivedAt)}`,
    );
    lines.push(`  From: ${fromLine(item.fromName, item.fromAddr)}`);
    lines.push(`  Subject: ${item.subject || '(no subject)'}`);
    if (item.body !== null) lines.push(`  Body: ${item.body || '(no body snippet)'}`);
  }

  // 5
  lines.push(
    '',
    s.bounces.checked ? `5. Bounced replies (${s.bounces.items.length})` : '5. Bounced replies (not checked)',
  );
  if (!s.bounces.checked) lines.push(queueUnavailable);
  else if (s.bounces.items.length === 0) lines.push('  (none)');
  for (const item of s.bounces.items) {
    lines.push(`- [${item.key}] ${item.brand} · bounce · ${formatWhen(item.receivedAt)}`);
    lines.push(`  From: ${fromLine(item.fromName, item.fromAddr)}`);
    lines.push(`  Subject: ${item.subject || '(no subject)'}`);
    lines.push(
      `  Failed address: ${item.failedAddr ?? '(not found in message)'}${item.reason ? ` — ${item.reason}` : ''}`,
    );
    if (item.matchedReply) {
      lines.push(
        `  Matched reply: [${item.matchedReply.key}] ${item.matchedReply.subject || '(no subject)'} (sent ${formatWhen(item.matchedReply.sentAt)} to ${item.matchedReply.to})`,
      );
    } else if (item.failedAddr) {
      lines.push('  Matched reply: (no sent reply found to that address)');
    } else {
      lines.push('  Matched reply: (not matched — no failed address)');
    }
  }

  // 6
  const mb = s.mailbox;
  const mailboxTotal = mb.inboxNotQueued.length + mb.drafts.length + mb.spam.length;
  lines.push('', `6. In the mailbox but not in the queue (${mailboxTotal})`);
  const mailboxLine = (item: MailboxItem): void => {
    const who =
      item.folder.toLowerCase() === 'drafts' && (item.toAddr || item.toName)
        ? `To: ${fromLine(item.toName, item.toAddr)}`
        : fromLine(item.fromName, item.fromAddr);
    lines.push(
      `  - [${item.key}] ${item.brand} ${item.folder} · ${formatWhen(item.receivedAt)} · ${who} · ${item.subject || '(no subject)'}`,
    );
  };
  const uncheckedIn = (folder: 'INBOX' | 'Drafts' | 'Spam'): MailboxCheck[] =>
    mb.checks.filter((c) => c.folder === folder && !c.checked);
  const uncheckedLabel = (c: MailboxCheck): string =>
    c.error === FOLDER_NOT_FOUND ? `${c.brand} ${c.folder} folder` : `${c.brand} mailbox`;
  const printUnchecked = (checks: MailboxCheck[]): void => {
    for (const c of checks) {
      lines.push(`    not checked: ${uncheckedLabel(c)}${c.error ? ` (${c.error})` : ''}`);
    }
  };

  const inboxUnchecked = uncheckedIn('INBOX');
  lines.push(
    mb.queueChecked
      ? `  INBOX not in the queue (${mb.inboxNotQueued.length}):`
      : '  INBOX not in the queue (not checked):',
  );
  if (!mb.queueChecked) lines.push('    not checked (queue database unavailable)');
  else if (mb.inboxNotQueued.length === 0 && inboxUnchecked.length === 0) lines.push('    (none)');
  else mb.inboxNotQueued.forEach(mailboxLine);
  printUnchecked(inboxUnchecked);

  const draftsUnchecked = uncheckedIn('Drafts');
  lines.push(`  Drafts (${mb.drafts.length}):`);
  if (mb.drafts.length === 0 && draftsUnchecked.length === 0) lines.push('    (none)');
  else mb.drafts.forEach(mailboxLine);
  printUnchecked(draftsUnchecked);

  const spamUnchecked = uncheckedIn('Spam');
  lines.push(`  Spam (${mb.spam.length}):`);
  if (mb.spam.length === 0 && spamUnchecked.length === 0) lines.push('    (none)');
  else mb.spam.forEach(mailboxLine);
  printUnchecked(spamUnchecked);

  // 7
  const claims = s.ebikeLocalClaims;
  if (!claims.checked) {
    lines.push('', '7. eBikeLocal shop claims (pending)');
    lines.push(
      claims.configured
        ? '  not checked (query failed — see COULD NOT CHECK above)'
        : '  not checked (EBL_DATABASE_URL is not set)',
    );
  } else {
    lines.push('', `7. eBikeLocal shop claims (pending, ${claims.rows.length})`);
    lines.push('  key | id | shop_id | claimant_role | message | status | submitted_at');
    if (claims.rows.length === 0) lines.push('  (none)');
    for (const row of claims.rows) {
      lines.push(
        `  ${claimCell(row.key)} | ${claimCell(row.id)} | ${claimCell(row.shop_id)} | ${claimCell(row.claimant_role)} | ${claimCell(row.message)} | ${claimCell(row.status)} | ${formatWhen(row.submitted_at)}`,
      );
    }
  }

  lines.push(
    '',
    'Mark an item handled: tsx scripts/inbox-scan.ts --state <file> --handled <key> --note "what you did"',
  );
  return lines.join('\n');
}

export function formatReportJson(report: ScanReport): string {
  return JSON.stringify(report, null, 2);
}
