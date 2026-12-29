// lib/poll/runner.ts
//
// Per-message pipeline shared by the incremental poller (Phase 5) and the
// backlog modes (Phase 8). One place owns:
//   - mailparser parse (already done by imap.ts; we receive FetchedMessage)
//   - message_id dedupe (skip duplicates already in email_queue)
//   - deterministic pre-filters (runPrefilters)
//   - Gemini classifyAndDraft (only when pre-filters don't match)
//   - row insert with status reflecting routing decision
//   - markSeen when a pre-filter's *_MARK_READ is true
//   - RunSummary accounting (counters, errors)
//
// Phase 5's incremental caller passes a RoutingPolicy that emits
// "would post card" log lines for reply-worthy mail; Phase 6 swaps that
// for a real postCard() call, and Phase 8's backlog modes pass their own
// no-card / no-draft policies.

import type { ImapFlow } from 'imapflow';
import { and, eq } from 'drizzle-orm';
import { getDb } from '../db.js';
import { emailQueue, emailSyncState, newsletterSubscribers } from '../../db/schema.js';
import { cleanBody } from '../mail/clean.js';
import { runPrefilters } from '../mail/prefilter.js';
import { classifyAndDraft, type ClassifyResult } from '../gemini/index.js';
import { parseNewsletterSignup } from '../mail/newsletter.js';
import { postPlainMessage } from '../discord/rest.js';
import { requireBrandEnv } from '../brands/env.js';
import { DEFAULT_BRAND, type BrandProfile } from '../brands/index.js';
import { applyMustReply } from '../brands/mustReply.js';
import { getEnv } from '../env.js';
import { resolveCityPage } from '../site/resolveCityPage.js';
import { renderRecyclingHelp, greetingName } from '../mail/templates/recyclingHelp.js';
import { stripDraftSignoff } from '../mail/signature.js';
import { formatRequest, parseRecyclingForm, spamReason } from '../recycling/form.js';
import { countSaveFailure, MAX_SAVE_ATTEMPTS } from './saveFailures.js';
import {
  type RunSummary,
  newRunSummary,
  bumpCategory,
  bumpSkipReason,
  bumpStatus,
  recordError,
  finish,
} from '../logging.js';
import type { FetchedMessage } from '../imap.js';

// Drizzle singleton, resolved lazily on first use so this module is safe
// to import from tests that haven't set DATABASE_URL (e.g. the matcher
// unit tests don't touch the runner).
const db = () => getDb();

// ---- Routing policy -------------------------------------------------------

/**
 * Decides what to do with a row AFTER classify/draft. The runner has already
 * inserted the row by this point; the policy only decides side effects
 * (post a card, markSeen, mutate status). Return values:
 *   - status to set on the row (e.g. 'pending', 'skipped', 'sent')
 *   - markRead: whether to call markSeen(uid) on the IMAP server
 *   - cardAction: 'post' | 'skip' — for Phase 5, 'post' just produces a log
 *     line; Phase 6 wires in real Discord posting.
 */
export interface RoutingDecision {
  status: 'pending' | 'skipped';
  markRead: boolean;
  cardAction: 'post' | 'skip';
  skipReason?: string;
}

export interface RoutingContext {
  /** The row that was just inserted into email_queue. */
  rowId: string;
  imapUid: number;
  category: string;
  shouldReply: boolean;
  draftReply: string;
  /** Full row fields needed to build a Discord card. Available since Phase 6. */
  fromAddr: string;
  fromName: string | undefined;
  replyTo: string | undefined;
  subject: string | undefined;
  receivedAt: Date;
  /** Cleaned original-email snippet, shown on the card alongside the draft. */
  bodySnippet: string;
  /** Human-readable routing hint for recycling_help (e.g.
   *  "Greencastle, PA -> /states/pennsylvania/greencastle"). Empty for
   *  non-recycling_help categories. Shown on the card so a reviewer can
   *  catch a bad city resolution BEFORE approving. */
  routing: string;
}

/**
 * Optional side-effect callback the runner invokes when the policy decides
 * `cardAction === 'post'`. Phase 5 passed `undefined` (runner logged only);
 * Phase 6 passes a real `postCard` wrapper that records discord_message_id
 * back onto the row.
 */
export type CardPoster = (ctx: RoutingContext, rowId: string) => Promise<void>;

export type RoutingPolicy = (ctx: RoutingContext) => RoutingDecision;

/**
 * Phase 5 incremental policy. Reply-worthy non-spam -> pending + would-post
 * card log; spam -> skipped + markRead per SPAM_MARK_READ (default true so
 * the inbox unread badge reflects only open work); everything else ->
 * skipped, markRead per OTHER_MARK_READ, no card. Cards themselves are
 * wired in Phase 6.
 *
 * Steady-state target (SPEC §1.4): unread count == open Discord cards +
 * error rows. Setting SPAM_MARK_READ=false or OTHER_MARK_READ=false
 * reintroduces a "safety net" of visible unread in webmail at the cost of
 * a noisy unread badge.
 */
export const incrementalPolicy: RoutingPolicy = (ctx) => {
  const env = getEnv();
  if (ctx.shouldReply && ctx.category !== 'spam') {
    return { status: 'pending', markRead: false, cardAction: 'post' };
  }
  if (ctx.category === 'spam') {
    return {
      status: 'skipped',
      markRead: env.SPAM_MARK_READ,
      cardAction: 'skip',
      skipReason: 'spam',
    };
  }
  return {
    status: 'skipped',
    markRead: env.OTHER_MARK_READ,
    cardAction: 'skip',
    skipReason: `category:${ctx.category}:no_reply`,
  };
};

// ---- Per-message processing -----------------------------------------------

export interface ProcessMessageResult {
  status: 'inserted' | 'duplicate' | 'error';
  uid: number;
  rowId?: string;
  /** An 'error' result whose row landed anyway: the cursor may move past it. */
  saved?: boolean;
  category?: string;
  shouldReply?: boolean;
  /** True when the routing decision / pre-filter said to mark this
   *  message \\Seen. The runner collects these UIDs and the caller
   *  flushes them via markSeenBatch AFTER the fetch generator completes
   *  and the read-only mailbox lock is released. Never call markSeen
   *  inline from processMessage — that nests locks on the same client
   *  and deadlocks (see lib/imap.ts markSeen doc + SPEC §1.2). */
  markRead?: boolean;
}

/**
 * Process a single fetched message end-to-end:
 *   1. Dedupe by Message-ID (skip if already in email_queue).
 *   2. Run pre-filters; on match, insert skipped row + markSeen if asked.
 *   3. Otherwise: cleanBody -> classifyAndDraft -> insert row, apply
 *      routing policy, update row status, optionally markSeen.
 *
 * Errors are caught and recorded in the summary; the cursor is NOT advanced
 * past a message whose row insert failed (see runBatch).
 *
 * `mailbox` is 'INBOX' or the Spam folder's path. imap_uid is stored for INBOX
 * only: Approve, Reject and the repair scripts all read it as an INBOX UID.
 *
 * Note on `client`: an open ImapFlow connection. We DO NOT acquire any
 * mailbox lock in this module — the caller (api/poll.ts) owns the fetch
 * generator whose read-only lock is held for the lifetime of the loop.
 * processMessage must never call markSeen/markSeenBatch on `client`
 * directly: doing so nests a write lock inside the fetch lock on the
 * same connection and deadlocks (ImapFlow locks are a strict
 * per-connection mutex — see lib/imap.ts markSeen doc + SPEC §1.2).
 * Instead we return `markRead` on ProcessMessageResult and let
 * runBatch's caller flush via markSeenBatch after the generator exhausts.
 *
 * Note on Message-ID presence: a message without a Message-ID is rare but
 * possible (some automated senders skip it). We still need to dedupe, so
 * we synthesize a stable key: `no-message-id:<uid>`. This keeps the unique
 * constraint satisfied without dropping the email.
 */
export async function processMessage(
  msg: FetchedMessage,
  client: ImapFlow,
  mailbox: string,
  policy: RoutingPolicy,
  summary: RunSummary,
  cardPoster?: CardPoster,
  brand: BrandProfile = DEFAULT_BRAND,
): Promise<ProcessMessageResult> {
  summary.processed += 1;

  const messageId = messageIdFor(msg, brand, mailbox);
  const imapUid = mailbox === 'INBOX' ? msg.uid : null;
  const snippet = cleanBody(msg.textSnippet);

  // 1. Dedupe by message_id.
  try {
    const existing = await db()
      .select({ id: emailQueue.id })
      .from(emailQueue)
      .where(eq(emailQueue.messageId, messageId))
      .limit(1);
    if (existing.length > 0) {
      // Already processed. Do not re-classify, do not advance cursor past it
      // either way (caller treats 'duplicate' as already-handled, which is
      // fine — the row exists, last_uid can move forward).
      return { status: 'duplicate', uid: msg.uid };
    }
  } catch (err) {
    const e = err as Error;
    recordError(summary, {
      uid: msg.uid,
      messageId,
      stage: 'db-dedupe',
      message: e.message,
    });
    return { status: 'error', uid: msg.uid };
  }

  // 1b. Unparseable message (SPEC §3.5). The fetch generator yields a
  // degraded FetchedMessage with parseError set rather than throwing,
  // because a throw from inside the generator escapes runBatch's
  // for-await entirely (its try/catch only wraps processMessage) and
  // leaves no row — which pins the cursor and stalls every later poll on
  // the same message. Record an error row so the cursor CAN advance;
  // scripts/retry-errors.ts can pick it up later.
  if (msg.parseError) {
    const rowId = await insertRow({
      messageId,
      imapUid,
      fromAddr: msg.fromAddr || '(unparseable)',
      fromName: msg.fromName,
      replyTo: msg.replyTo,
      subject: msg.subject,
      bodySnippet: '(unparseable message)',
      category: null,
      shouldReply: false,
      draftReply: null,
      status: 'error',
      skipReason: null,
      errorDetail: `parse failed: ${msg.parseError}`,
      receivedAt: msg.receivedAt,
      brand,
    });
    recordError(summary, {
      uid: msg.uid,
      messageId,
      stage: 'parse',
      message: msg.parseError,
    });
    bumpStatus(summary, 'error');
    // 'inserted' (not 'error') on purpose: the row is in the DB, so the
    // cursor may advance past this UID. Returning 'error' here would
    // recreate the head-of-line block this branch exists to prevent.
    return rowId === null
      ? { status: 'error', uid: msg.uid }
      : { status: 'inserted', uid: msg.uid, rowId, shouldReply: false, markRead: false };
  }

  // 2. Pre-filters (deterministic, no LLM call).
  const pre = runPrefilters({
    subject: msg.subject ?? '',
    from: { address: msg.fromAddr, name: msg.fromName },
    contentType: msg.contentType,
  }, brand);

  // REA-5: recycling form requests are reply-worthy. Record them and let the
  // card step (lib/recycling/cards.ts) wait for Make's draft; only spam is
  // skipped. No Gemini call either way.
  if (pre.matched && pre.category === 'recycling_request') {
    return recordRecyclingRequest(msg, messageId, imapUid, snippet, pre.markRead, summary, brand);
  }

  if (pre.matched) {
    // DowntownDry newsletter signups: skip + mark read like any pre-filter
    // hit, but ALSO capture the subscriber (upsert; announce only on first
    // sighting). Capture failure must NOT lose the skip — it's logged and
    // the row still lands.
    if (pre.category === 'newsletter' && brand.newsletterSubscribers) {
      await captureNewsletterSubscriber(brand, msg, summary);
    }

    const rowId = await insertRow({
      messageId,
      imapUid,
      fromAddr: msg.fromAddr,
      fromName: msg.fromName,
      replyTo: msg.replyTo,
      subject: msg.subject,
      bodySnippet: snippet,
      category: pre.category,
      shouldReply: false,
      draftReply: null,
      status: 'skipped',
      skipReason: pre.skipReason,
      inReplyTo: msg.inReplyTo,
      emailReferences: msg.references,
      receivedAt: msg.receivedAt,
      brand,
    });

    if (rowId === null) {
      return { status: 'error', uid: msg.uid };
    }

    bumpCategory(summary, pre.category);
    bumpSkipReason(summary, pre.skipReason);
    bumpStatus(summary, 'skipped');

    // NOTE: do NOT call markSeen here. The fetch generator still holds
    // the read-only mailbox lock on this client; a nested write lock
    // deadlocks (see lib/imap.ts markSeen doc). Return the flag and let
    // runBatch's caller flush via markSeenBatch after the generator
    // completes.
    return {
      status: 'inserted',
      uid: msg.uid,
      rowId,
      category: pre.category,
      shouldReply: false,
      markRead: pre.markRead,
    };
  }

  // SPEC §3.11 filter-drift detection (ROI only): a Web3Forms message whose
  // subject looks like a recycling request did NOT match the recycling
  // pre-filter. Usually means the form's subject template changed and 300+
  // form submissions/yr are about to start hitting Gemini + generating
  // cards. Scope to "subject looks like a recycling request" so the
  // legitimate contact-form mail doesn't trip the warning. Sender check
  // matches the @web3forms.com DOMAIN, not the notify@ local part —
  // Web3Forms plus-addresses per form key
  // (e.g. notify+kjvf7p@web3forms.com for DD).
  if (
    brand.id === DEFAULT_BRAND.id &&
    /@web3forms\.com/i.test(msg.fromAddr) &&
    /^recycling request from/i.test(msg.subject ?? '')
  ) {
    const drift = `filter drift: uid=${msg.uid} from web3forms with recycling-shaped subject "${(msg.subject ?? '').slice(0, 80)}" did NOT match the recycling pre-filter — check AUTOMATED_FORM_SUBJECTS`;
    summary.filterDriftWarnings.push(drift);
    console.warn(`[poll] ${drift}`);
  }

  // 3. Gemini classify + draft.
  let classify: ClassifyResult;
  try {
    classify = await classifyAndDraft({
      from: msg.fromAddr,
      subject: msg.subject ?? '',
      snippet,
    }, brand);
  } catch (err) {
    const e = err as Error;
    recordError(summary, {
      uid: msg.uid,
      messageId,
      stage: 'classify',
      message: e.message,
    });
    // Insert an error row so it's visible in Neon for retry:errors.
    const errorRowId = await insertRow({
      messageId,
      imapUid,
      fromAddr: msg.fromAddr,
      fromName: msg.fromName,
      replyTo: msg.replyTo,
      subject: msg.subject,
      bodySnippet: snippet,
      category: null,
      shouldReply: false,
      draftReply: null,
      status: 'error',
      skipReason: null,
      errorDetail: `classify error: ${e.message}`,
      inReplyTo: msg.inReplyTo,
      emailReferences: msg.references,
      receivedAt: msg.receivedAt,
      brand,
    });
    bumpStatus(summary, 'error');
    return { status: 'error', uid: msg.uid, saved: errorRowId !== null };
  }

  summary.classifiedByGemini += 1;
  // Matched against the whole body: cleanBody() cuts at a "Thanks," line and at
  // 2000 characters, and a request can sit below either.
  classify = applyMustReply(brand, classify, {
    from: msg.fromAddr,
    subject: msg.subject ?? '',
    body: msg.text || msg.textSnippet,
    cleaned: snippet,
  });
  // What the card and the row show, led by the words that forced the card when
  // they would otherwise be missing from it.
  const shownSnippet = classify.mustReplyExcerpt
    ? `[Further down: …${classify.mustReplyExcerpt}…]\n\n${snippet}`
    : snippet;

  // 4. Insert the row as pending, then apply routing.
  //
  // recycling_help override (SPEC §2.5-2.7, ROI only): the LLM is barred
  // from emitting a recycleoldtech.com URL for this category (a
  // hallucinated path 404s and the lead is dead). It outputs structured
  // location fields; code resolves the URL deterministically from the site
  // index and composes the reply from a fixed template. The model's draft
  // is discarded; the routing label is persisted for the card + audit.
  // The branch cannot fire for DD anyway — recycling_help is not in DD's
  // category set, so parseClassifyResult maps it to 'other'.
  let draftReply = classify.draft_reply || null;
  let routingLabel = '';
  let locationHint: unknown = null;
  let resolvedCityUrl: string | null = null;
  if (classify.category === 'recycling_help' && classify.should_reply) {
    const resolved = resolveCityPage(classify.location ?? null);
    draftReply = renderRecyclingHelp({
      // Prefer the name stated in the body over the From display name:
      // Web3Forms sends `From: "Notifications" <notify@web3forms.com>`, so
      // the header alone would greet the sender as "Hi Notifications".
      firstName: greetingName(classify.sender_name, msg.fromName),
      resolved,
      location: classify.location ?? null,
    });
    routingLabel = resolved.routingLabel;
    locationHint = classify.location ?? null;
    resolvedCityUrl = resolved.url;
  }

  // Strip the sign-off ONCE, here, before the draft is stored. The Discord
  // card, the edit modal and the outbound email all read this stored row,
  // so stripping only at send time (as we did originally) left the card
  // showing a "RecycleOldTech / Adam" the recipient never actually got.
  // The branded signature block in lib/mail/signature.ts carries the name.
  // A draft that is nothing BUT a sign-off is kept as-is rather than
  // stored empty, which the approve path would refuse to send.
  if (draftReply) {
    const stripped = stripDraftSignoff(draftReply);
    draftReply = stripped.trim() === '' ? draftReply : stripped;
  }

  const rowId = await insertRow({
    messageId,
    imapUid,
    fromAddr: msg.fromAddr,
    fromName: msg.fromName,
    replyTo: msg.replyTo,
    subject: msg.subject,
    bodySnippet: shownSnippet,
    category: classify.category,
    shouldReply: classify.should_reply,
    draftReply,
    status: 'pending',
    skipReason: null,
    inReplyTo: msg.inReplyTo,
    emailReferences: msg.references,
    receivedAt: msg.receivedAt,
    locationHint,
    resolvedCityUrl,
    routingLabel: routingLabel || null,
    brand,
  });

  if (rowId === null) {
    return { status: 'error', uid: msg.uid };
  }

  bumpCategory(summary, classify.category);
  bumpStatus(summary, 'pending');

  // 5. Routing policy.
  const decision = policy({
    rowId,
    imapUid: msg.uid,
    category: classify.category,
    shouldReply: classify.should_reply,
    draftReply: draftReply ?? '',
    fromAddr: msg.fromAddr,
    fromName: msg.fromName,
    replyTo: msg.replyTo,
    subject: msg.subject,
    receivedAt: msg.receivedAt,
    bodySnippet: shownSnippet,
    routing: routingLabel,
  });

  if (decision.status !== 'pending') {
    // Update the row's status + skip reason.
    try {
      await db()
        .update(emailQueue)
        .set({
          status: decision.status,
          skipReason: decision.skipReason ?? null,
          updatedAt: new Date(),
        })
        .where(eq(emailQueue.id, rowId));
      bumpStatus(summary, decision.status);
    } catch (err) {
      const e = err as Error;
      recordError(summary, {
        uid: msg.uid,
        messageId,
        stage: 'db-route-update',
        message: e.message,
      });
    }
  }

  if (decision.cardAction === 'post') {
    if (cardPoster) {
      try {
        await cardPoster(
          {
            rowId,
            imapUid: msg.uid,
            category: classify.category,
            shouldReply: classify.should_reply,
            draftReply: draftReply ?? '',
            fromAddr: msg.fromAddr,
            fromName: msg.fromName,
            replyTo: msg.replyTo,
            subject: msg.subject,
            receivedAt: msg.receivedAt,
            bodySnippet: shownSnippet,
            routing: routingLabel,
          },
          rowId,
        );
      } catch (err) {
        const e = err as Error;
        recordError(summary, {
          uid: msg.uid,
          messageId,
          stage: 'postCard',
          message: e.message,
        });
      }
    } else {
      console.log(
        `[poll] would post card for row=${rowId} uid=${msg.uid} category=${classify.category}`,
      );
    }
  }

  if (decision.markRead) {
    // NOTE: deferred to runBatch's caller (api/poll.ts). Calling markSeen
    // here would nest a write lock inside the fetch generator's read-only
    // lock on the same client and deadlock — see lib/imap.ts markSeen doc
    // and SPEC §1.2. We just record the flag; the caller batches all
    // markRead UIDs into one markSeenBatch call after the generator is
    // exhausted.
  }

  return {
    status: 'inserted',
    uid: msg.uid,
    rowId,
    category: classify.category,
    shouldReply: classify.should_reply,
    markRead: decision.markRead,
  };
}

// ---- Recycling form (REA-5) ------------------------------------------------

async function recordRecyclingRequest(
  msg: FetchedMessage,
  messageId: string,
  imapUid: number | null,
  snippet: string,
  markSpamRead: boolean,
  summary: RunSummary,
  brand: BrandProfile,
): Promise<ProcessMessageResult> {
  const info = parseRecyclingForm(msg.text);
  const spam = spamReason(info, msg.text);
  const status = spam ? 'skipped' : 'awaiting_draft';
  const skipReason = spam ? 'recycling_form_spam' : null;

  const rowId = await insertRow({
    messageId,
    imapUid,
    fromAddr: msg.fromAddr,
    fromName: msg.fromName,
    replyTo: msg.replyTo,
    subject: msg.subject,
    bodySnippet: formatRequest(info, snippet),
    category: 'recycling_request',
    shouldReply: !spam,
    draftReply: null,
    status,
    skipReason,
    inReplyTo: msg.inReplyTo,
    emailReferences: msg.references,
    receivedAt: msg.receivedAt,
    locationHint: info,
    brand,
  });
  if (rowId === null) return { status: 'error', uid: msg.uid };

  // The card says so too.
  if (!info.readable) console.warn(`[poll] recycling form unreadable uid=${msg.uid}: check the Web3Forms template`);
  if (spam) console.log(`[poll] recycling spam uid=${msg.uid}: ${spam}`);
  bumpCategory(summary, 'recycling_request');
  if (skipReason) bumpSkipReason(summary, skipReason);
  bumpStatus(summary, status);

  // A request with a card stays unread until Approve or Reject, like any other.
  return {
    status: 'inserted',
    uid: msg.uid,
    rowId,
    category: 'recycling_request',
    shouldReply: !spam,
    markRead: spam ? markSpamRead : false,
  };
}

// ---- Newsletter capture (brand.newsletterSubscribers) ---------------------

/**
 * Upsert a newsletter subscriber for a brand and announce the FIRST
 * sighting to the brand's Discord channel as a plain one-line message:
 * `📬 New newsletter subscriber: <email> (<Page>)`. A repeat signup
 * (same brand + email) updates last_seen_at and is NOT re-announced.
 *
 * Best-effort: a DB or Discord failure logs against the summary but never
 * loses the underlying skip/mark-read handling of the message itself.
 */
async function captureNewsletterSubscriber(
  brand: BrandProfile,
  msg: FetchedMessage,
  summary: RunSummary,
): Promise<void> {
  const signup = parseNewsletterSignup(msg.textSnippet || msg.text, msg.subject ?? '');
  if (!signup) {
    const warn = `newsletter pre-filter matched but no parsable signup (uid=${msg.uid}, subject="${(msg.subject ?? '').slice(0, 80)}")`;
    summary.filterDriftWarnings.push(warn);
    console.warn(`[poll] ${warn}`);
    return;
  }

  try {
    // Race-safe upsert: insert first with ON CONFLICT DO NOTHING. Two
    // overlapping ticks can't both win the unique (brand, email) index —
    // exactly one insert returns a row. An empty returning() means a
    // repeat signup: refresh last_seen_at, do NOT re-announce.
    const inserted = await db()
      .insert(newsletterSubscribers)
      .values({
        brand: brand.id,
        email: signup.email,
        sourcePage: signup.sourcePage,
      })
      .onConflictDoNothing()
      .returning({ id: newsletterSubscribers.id });

    if (inserted.length === 0) {
      await db()
        .update(newsletterSubscribers)
        .set({ lastSeenAt: new Date(), sourcePage: signup.sourcePage })
        .where(
          and(
            eq(newsletterSubscribers.brand, brand.id),
            eq(newsletterSubscribers.email, signup.email),
          ),
        );
      return; // Repeat signup: refresh, do not re-announce.
    }
  } catch (err) {
    const e = err as Error;
    console.error(`[poll] newsletter upsert failed (uid=${msg.uid}):`, e.message);
    recordError(summary, {
      uid: msg.uid,
      stage: 'newsletter-upsert',
      message: e.message,
    });
    return; // Don't announce a signup we failed to persist.
  }

  // First sighting: announce. Best-effort — a Discord outage must not
  // fail the poll tick.
  try {
    const { discordChannelId } = requireBrandEnv(brand);
    const page = signup.sourcePage ? ` (${signup.sourcePage})` : '';
    await postPlainMessage(
      discordChannelId,
      `📬 New newsletter subscriber: ${signup.email}${page}`,
    );
  } catch (err) {
    const e = err as Error;
    console.warn(`[poll] newsletter announce failed (uid=${msg.uid}):`, e.message);
    recordError(summary, {
      uid: msg.uid,
      stage: 'newsletter-announce',
      message: e.message,
    });
  }
}

// ---- Row insert helper ----------------------------------------------------

interface InsertRowInput {
  messageId: string;
  imapUid: number | null;
  fromAddr: string;
  fromName?: string;
  replyTo?: string;
  subject?: string;
  bodySnippet: string;
  category: string | null;
  shouldReply: boolean;
  draftReply: string | null;
  status: 'pending' | 'skipped' | 'error' | 'awaiting_draft';
  skipReason: string | null;
  errorDetail?: string;
  inReplyTo?: string;
  emailReferences?: string;
  receivedAt: Date;
  /** recycling_help audit trail (SPEC §2.7). Null for non-recycling_help. */
  locationHint?: unknown;
  resolvedCityUrl?: string | null;
  routingLabel?: string | null;
  /** Owning brand. REQUIRED on every path, error rows included: a row
   *  saved under the wrong brand is retried (scripts/retry-errors.ts) and
   *  approved with the wrong prompt, mailbox and signature. On 2026-11-29
   *  an eBikeLocal classify-error row landed as 'roi' because the error
   *  paths omitted this and fell back to the column default. */
  brand: BrandProfile;
}

/**
 * Inserts an email_queue row. Returns the new row id, or null on failure
 * (caller records the error). We use the returning()() of drizzle to get
 * the generated id back without a second round-trip.
 */
async function insertRow(input: InsertRowInput): Promise<string | null> {
  try {
    const inserted = await db()
      .insert(emailQueue)
      .values({
        messageId: input.messageId,
        brand: input.brand.id,
        imapUid: input.imapUid,
        fromAddr: input.fromAddr,
        fromName: input.fromName,
        replyTo: input.replyTo,
        subject: input.subject,
        bodySnippet: input.bodySnippet,
        category: input.category,
        shouldReply: input.shouldReply,
        draftReply: input.draftReply,
        status: input.status,
        skipReason: input.skipReason,
        errorDetail: input.errorDetail,
        inReplyTo: input.inReplyTo,
        emailReferences: input.emailReferences,
        receivedAt: input.receivedAt,
        locationHint: input.locationHint === undefined ? null : input.locationHint,
        resolvedCityUrl: input.resolvedCityUrl ?? null,
        routingLabel: input.routingLabel ?? null,
      })
      .returning({ id: emailQueue.id });
    const row = inserted[0];
    return row?.id ?? null;
  } catch (err) {
    // Don't record here — caller decides whether recordError is appropriate
    // based on context (dedupe failure vs insert failure differ).
    console.error(`[poll] insertRow failed for uid=${input.imapUid}:`, (err as Error).message);
    return null;
  }
}

/**
 * Synthetic message_id for mail with no Message-ID header. message_id is
 * UNIQUE across all brands, and IMAP UIDs are per-mailbox, so the same UID
 * in two brands' mailboxes must not collide. ROI keeps the original
 * `no-message-id:<uid>` form so dedupe still matches its existing rows. The
 * Spam folder numbers its mail separately, so its ids say so.
 */
export function fallbackMessageId(brand: BrandProfile, uid: number, mailbox = 'INBOX'): string {
  const owner = brand.id === DEFAULT_BRAND.id ? '' : `${brand.id}:`;
  const folder = mailbox === 'INBOX' ? '' : 'spam:';
  return `no-message-id:${owner}${folder}${uid}`;
}

function messageIdFor(msg: FetchedMessage, brand: BrandProfile, mailbox: string): string {
  return msg.messageId?.trim() || fallbackMessageId(brand, msg.uid, mailbox);
}

// ---- Emails that would not save (REA-11) ----------------------------------

async function rowExists(messageId: string): Promise<boolean> {
  try {
    const rows = await db()
      .select({ id: emailQueue.id })
      .from(emailQueue)
      .where(eq(emailQueue.messageId, messageId))
      .limit(1);
    return rows.length > 0;
  } catch {
    return false;
  }
}

/** Text Postgres will take: no NUL bytes, and short. */
const storable = (value: string | undefined): string => (value ?? '').replaceAll('\u0000', '').slice(0, 500);

/** The message_id of the minimal row, as Postgres will store it. */
const minimalRowId = (msg: FetchedMessage, brand: BrandProfile, mailbox: string): string =>
  storable(messageIdFor(msg, brand, mailbox)) || fallbackMessageId(brand, msg.uid, mailbox);

/**
 * The least we can keep about an email that will not save: first with what
 * identifies it, then with nothing taken from the email at all. insertRow
 * returns null for "already there" too, so each miss is checked: an
 * overlapping poll must not leave a second row.
 */
async function insertMinimalRow(msg: FetchedMessage, brand: BrandProfile, mailbox: string): Promise<boolean> {
  const messageId = minimalRowId(msg, brand, mailbox);
  const base = {
    imapUid: mailbox === 'INBOX' ? msg.uid : null,
    bodySnippet: '(could not save this email: read it in webmail)',
    category: null,
    shouldReply: false,
    draftReply: null,
    status: 'error' as const,
    skipReason: null,
    errorDetail: `save failed ${MAX_SAVE_ATTEMPTS} polls in a row (${mailbox} uid ${msg.uid})`,
    brand,
  };
  const identified = await insertRow({
    ...base,
    messageId,
    fromAddr: storable(msg.fromAddr) || '(unknown)',
    subject: storable(msg.subject),
    receivedAt: msg.receivedAt,
  });
  if (identified !== null || (await rowExists(messageId))) return true;
  const bareId = fallbackMessageId(brand, msg.uid, mailbox);
  const bare = await insertRow({
    ...base,
    messageId: bareId,
    fromAddr: '(unknown)',
    receivedAt: new Date(),
  });
  return bare !== null || (await rowExists(bareId));
}

/**
 * A message ended its turn with no row. Hold the cursor below it so the next
 * poll retries; after MAX_SAVE_ATTEMPTS, keep a minimal row and move on so it
 * cannot block the mail behind it. True when the message now has a row.
 */
async function handleUnsaved(
  msg: FetchedMessage,
  brand: BrandProfile,
  mailbox: string,
  summary: RunSummary,
): Promise<boolean> {
  const messageId = messageIdFor(msg, brand, mailbox);
  // An insert also fails when the row is already there: an overlapping poll
  // saved it, or an earlier one wrote its minimal or bare row.
  if (await rowExists(messageId)) return true;
  if (await rowExists(minimalRowId(msg, brand, mailbox))) return true;
  if (await rowExists(fallbackMessageId(brand, msg.uid, mailbox))) return true;

  const attempts = await countSaveFailure(summary.mailbox, msg.uid, messageId);
  if (attempts >= MAX_SAVE_ATTEMPTS && (await insertMinimalRow(msg, brand, mailbox))) {
    recordError(summary, {
      uid: msg.uid,
      messageId,
      stage: 'save-gave-up',
      message: `not saved after ${MAX_SAVE_ATTEMPTS} polls; kept a bare error row, read it in webmail (${mailbox})`,
    });
    bumpStatus(summary, 'error');
    return true;
  }
  recordError(summary, { uid: msg.uid, messageId, stage: 'save', message: 'email not saved; the next poll retries it' });
  return false;
}

// ---- Batch runner ---------------------------------------------------------

/**
 * Drives a batch of fetched messages through processMessage, returns the
 * highest UID the cursor may move to plus the UIDs that should be flagged
 * \\Seen. The cursor stops below the lowest UID that has no row, so the next
 * run retries it (see handleUnsaved). Newer mail is still processed.
 *
 * `accept` rejects messages this caller does not want at all; they get no row
 * and the cursor passes them.
 *
 * `summary.highestPersistedUid` is updated on every iteration (not just at
 * the end) so a caller can still read out partial progress even if this
 * loop throws partway through (e.g. the IMAP connection dies on message 20
 * of 25) — the thrown exception propagates past this function's own
 * `return`, but the mutation already happened on the shared `summary`.
 *
 * The returned `seenUids` MUST be flushed via markSeenBatch AFTER the
 * fetch generator has been fully consumed (i.e. after this function
 * returns, when the read-only mailbox lock has been released). Calling
 * markSeen/markSeenBatch on `client` while the generator's lock is still
 * held deadlocks — see lib/imap.ts markSeen doc.
 */
export async function runBatch(
  messages: AsyncIterableIterator<FetchedMessage>,
  client: ImapFlow,
  mailbox: string,
  policy: RoutingPolicy,
  summary: RunSummary,
  cardPoster?: CardPoster,
  brand: BrandProfile = DEFAULT_BRAND,
  accept?: (msg: FetchedMessage) => boolean,
): Promise<{ highestPersistedUid: number | null; seenUids: number[] }> {
  const seenUids: number[] = [];
  const savedUids: number[] = [];
  let firstUnsaved = Infinity;
  const settle = (uid: number, saved: boolean): void => {
    if (saved) savedUids.push(uid);
    else firstUnsaved = Math.min(firstUnsaved, uid);
    const safe = savedUids.filter((u) => u < firstUnsaved);
    summary.highestPersistedUid = safe.length > 0 ? Math.max(...safe) : null;
  };
  for await (const msg of messages) {
    if (accept && !accept(msg)) {
      settle(msg.uid, true);
      continue;
    }
    let result: ProcessMessageResult;
    try {
      result = await processMessage(msg, client, mailbox, policy, summary, cardPoster, brand);
    } catch (err) {
      // Poison-message guard (SPEC §3.5), second layer. Parse failures are
      // already handled upstream (lib/imap.ts yields a degraded message
      // with parseError set, and processMessage writes an error row for
      // it), so what reaches here is an unexpected throw from anywhere
      // else in processMessage. Left unguarded it escapes the for-await,
      // leaving no row for that UID: the cursor never advances past it, so
      // every subsequent poll re-fetches the same message, throws again,
      // and processes NOTHING — a permanent head-of-line block with no
      // alert. Insert a minimal error row keyed on no-message-id:<uid> so
      // the cursor CAN advance and the message is auditable in Neon.
      const e = err as Error;
      recordError(summary, {
        uid: msg.uid,
        stage: 'processMessage',
        message: `unhandled throw: ${e.message}`,
      });
      const guardRowId = await insertRow({
        messageId: fallbackMessageId(brand, msg.uid, mailbox),
        imapUid: mailbox === 'INBOX' ? msg.uid : null,
        fromAddr: msg.fromAddr ?? '(unknown)',
        fromName: msg.fromName,
        replyTo: msg.replyTo,
        subject: msg.subject,
        bodySnippet: '(unparseable message)',
        category: null,
        shouldReply: false,
        draftReply: null,
        status: 'error',
        skipReason: null,
        errorDetail: `unhandled throw in processMessage: ${e.message}`,
        inReplyTo: msg.inReplyTo,
        emailReferences: msg.references,
        receivedAt: msg.receivedAt,
        brand,
      });
      if (guardRowId !== null) {
        bumpStatus(summary, 'error');
        // 'inserted', not 'error': the row landed, so the cursor may move
        // past this UID. Reporting 'error' here would hold the cursor and
        // recreate the exact head-of-line block this guard exists to
        // prevent.
        result = { status: 'inserted', uid: msg.uid, markRead: false };
      } else {
        result = { status: 'error', uid: msg.uid };
      }
    }

    const saved =
      result.status !== 'error' ||
      result.saved === true ||
      (await handleUnsaved(msg, brand, mailbox, summary));
    settle(msg.uid, saved);

    if (result.markRead === true && result.status !== 'error') {
      seenUids.push(msg.uid);
    }
  }

  return { highestPersistedUid: summary.highestPersistedUid, seenUids };
}

// ---- Sync state helpers ---------------------------------------------------

/**
 * Load last_uid for a mailbox key, or seed with 0 if absent. Returns the
 * current value along with whether a row was pre-existing (caller may want
 * to log "first-run" behavior).
 */
export async function loadSyncState(
  mailbox: string,
): Promise<{ lastUid: number; existed: boolean }> {
  const rows = await db()
    .select()
    .from(emailSyncState)
    .where(eq(emailSyncState.mailbox, mailbox))
    .limit(1);
  const row = rows[0];
  if (row) return { lastUid: row.lastUid ?? 0, existed: true };
  return { lastUid: 0, existed: false };
}

/**
 * Persist last_uid for a mailbox. Upserts (insert ... on conflict update)
 * so the first run that seeds 0 then advances doesn't need a separate
 * insert path.
 */
export async function saveSyncState(mailbox: string, lastUid: number): Promise<void> {
  await db()
    .insert(emailSyncState)
    .values({ mailbox, lastUid })
    .onConflictDoUpdate({
      target: emailSyncState.mailbox,
      set: { lastUid, updatedAt: new Date() },
    });
}

// re-export summary helpers for convenience
export {
  type RunSummary,
  newRunSummary,
  finish,
};