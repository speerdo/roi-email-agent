// lib/recycling/cards.ts
//
// REA-5: turns waiting recycling requests into Discord approval cards.
//
// A request is recorded as `awaiting_draft` by the poll runner, so the sync
// cursor can move past it without losing it. Each poll then looks for Make's
// draft. The card goes out when a draft matches, when the match is uncertain,
// or after CARD_DEADLINE_MS without one. Nothing here sends email.
//
// One row per request (message_id is unique) and one atomic claim per send
// (api/discord.ts) mean a repeated card can never lead to a second answer.

import type { EmailQueueRow } from '../../db/schema.js';
import { replyRecipient } from '../mail/recipient.js';
import { stripDraftSignoff } from '../mail/signature.js';
import type { BrandProfile } from '../brands/index.js';
import { formatRequest, isRecyclingInfo, parseRecyclingForm, spamReason, type RecyclingInfo } from './form.js';
import { DRAFT_WINDOW_MS, matchDraft, type DraftFacts, type RequestFacts } from './match.js';
import type { InboxRequest, RecyclingMail } from './mailbox.js';
import type { RecyclingStore } from './store.js';

/** Send the card without a draft once a request is this old. */
export const CARD_DEADLINE_MS = 30 * 60_000;
/** A pending row still without a card after this was abandoned mid-post. Must
 *  exceed the function's maxDuration (120s). */
export const ABANDONED_AFTER_MS = 10 * 60_000;
/** Requests before this were handled by hand; earlier rows are left alone. */
export const LEGACY_CUTOFF = new Date('2026-12-27T17:21:00Z');

export interface RecyclingDeps {
  store: RecyclingStore;
  mail: RecyclingMail;
  /** Posts the card and returns the Discord message id. Throws on failure. */
  post: (row: EmailQueueRow) => Promise<string>;
  onError: (stage: string, message: string) => void;
  now?: Date;
}

const facts = (row: EmailQueueRow, info: RecyclingInfo): RequestFacts => ({
  messageId: row.messageId,
  receivedAt: row.receivedAt ?? row.createdAt,
  name: info.name,
  city: info.city,
  state: info.state,
});

const infoOf = (row: EmailQueueRow): RecyclingInfo =>
  isRecyclingInfo(row.locationHint) ? row.locationHint : parseRecyclingForm(row.bodySnippet ?? '');

/**
 * Move requests the old code skipped since LEGACY_CUTOFF into the queue,
 * unless they have been answered in the meantime. Returns how many are left for
 * the next poll because something failed; they never hold up the other cards.
 */
async function adoptLegacy(brand: BrandProfile, deps: RecyclingDeps): Promise<number> {
  let failed = 0;
  try {
    const rows = await deps.store.legacyRows(brand.id, LEGACY_CUTOFF);
    if (rows.length === 0) return 0;
    const inbox = await deps.mail.requests(LEGACY_CUTOFF);
    for (const row of rows) {
      try {
        await adoptRow(row, inbox, deps);
      } catch (err) {
        failed++;
        deps.onError('recycling-legacy', `uid=${row.imapUid}: ${(err as Error).message}`);
      }
    }
  } catch (err) {
    deps.onError('recycling-legacy', (err as Error).message);
    return 1; // unknown how many: enough to keep the next poll from idling
  }
  return failed;
}

async function adoptRow(row: EmailQueueRow, inbox: InboxRequest[], deps: RecyclingDeps): Promise<void> {
  const original = inbox.find((r) => r.messageId === row.messageId);
  const text = original?.text ?? row.bodySnippet ?? '';
  const info = parseRecyclingForm(text);
  const to = replyRecipient({ replyTo: row.replyTo, fromAddr: row.fromAddr })?.to;
  // A failed Sent lookup throws: better a later card than a second answer.
  const answered = to ? await deps.mail.sentSince(to, row.receivedAt ?? row.createdAt) : false;
  const skipReason = answered
    ? 'recycling_form_answered'
    : spamReason(info, text)
      ? 'recycling_form_spam'
      : null;
  await deps.store.transition(row.id, { status: 'skipped' }, skipReason
    ? { skipReason }
    : {
        status: 'awaiting_draft',
        shouldReply: true,
        skipReason: null,
        bodySnippet: formatRequest(info, row.bodySnippet ?? ''),
        locationHint: info,
      });
}

/** One pass for one brand. Returns how many requests still owe a card. */
export async function runRecyclingCards(brand: BrandProfile, deps: RecyclingDeps): Promise<{ waiting: number }> {
  const now = deps.now ?? new Date();
  const unadopted = await adoptLegacy(brand, deps);

  const open = await deps.store.openRows(brand.id);
  if (open.length === 0) return { waiting: unadopted };

  // Drafts are read BEFORE requests, so every draft seen has its own request
  // in the request list and can't be handed to a lookalike.
  const oldest = Math.min(...open.map((r) => (r.receivedAt ?? r.createdAt).getTime()));
  const since = new Date(oldest - DRAFT_WINDOW_MS - 24 * 3600_000);
  let drafts: DraftFacts[] | null = null;
  let inbox: InboxRequest[] = [];
  try {
    drafts = await deps.mail.drafts(since);
    inbox = await deps.mail.requests(since);
  } catch (err) {
    drafts = null; // never match without the full list of rival requests
    deps.onError('recycling-drafts', (err as Error).message);
  }

  const rivals = new Map<string, RequestFacts>(open.map((r) => [r.messageId, facts(r, infoOf(r))]));
  for (const r of inbox) rivals.set(r.messageId, r);

  let waiting = unadopted;
  for (const row of open) {
    try {
      if (!(await cardFor(row, [...rivals.values()], drafts, deps, now))) waiting++;
    } catch (err) {
      waiting++;
      deps.onError('recycling-card', `uid=${row.imapUid}: ${(err as Error).message}`);
    }
  }
  return { waiting };
}

/** True once the row has its card (or another run is dealing with it). */
async function cardFor(
  row: EmailQueueRow,
  rivals: RequestFacts[],
  drafts: DraftFacts[] | null,
  deps: RecyclingDeps,
  now: Date,
): Promise<boolean> {
  let claimed: EmailQueueRow;

  if (row.status === 'pending') {
    // Claimed earlier but no card recorded: that run died, so post again.
    const abandonedBefore = new Date(now.getTime() - ABANDONED_AFTER_MS);
    if (row.updatedAt >= abandonedBefore) return false;
    const won = await deps.store.transition(row.id, { status: 'pending', noCard: true, updatedBefore: abandonedBefore }, {});
    if (!won) return true;
    claimed = row;
  } else {
    const info = infoOf(row);
    const match = drafts ? matchDraft(facts(row, info), rivals, drafts) : null;
    const overdue = now.getTime() - (row.receivedAt ?? row.createdAt).getTime() >= CARD_DEADLINE_MS;
    if (!overdue && (!match || match.status === 'none')) return false;

    let draftReply: string | null = null;
    if (match?.status === 'matched') {
      draftReply = stripDraftSignoff(match.draft.text).trim() || null;
    }
    const to = replyRecipient({ replyTo: row.replyTo, fromAddr: row.fromAddr })?.to;
    let answered = false;
    if (to) {
      try {
        answered = await deps.mail.sentSince(to, row.receivedAt ?? row.createdAt);
      } catch (err) {
        deps.onError('recycling-sent', (err as Error).message);
      }
    }
    const patch = {
      status: 'pending',
      draftReply,
      locationHint: {
        ...info,
        // "Missing" only if Make wrote nothing that could be this answer.
        draft: draftReply
          ? 'matched'
          : !match
            ? 'unavailable'
            : match.status === 'none' && !match.unclaimed
              ? 'missing'
              : 'uncertain',
        answered,
      } satisfies RecyclingInfo,
    };
    if (!(await deps.store.transition(row.id, { status: 'awaiting_draft' }, patch))) return true;
    claimed = { ...row, ...patch };
  }

  let messageId: string;
  try {
    messageId = await deps.post(claimed);
  } catch (err) {
    // Back in the queue for the next poll. If Discord did post it, the next
    // card is a duplicate of the same row, which still sends only once.
    await deps.store.transition(row.id, { status: 'pending', noCard: true }, { status: 'awaiting_draft' });
    throw err;
  }
  // A fast tap may already have moved the row on; the tap records the card id.
  const saved = await deps.store.transition(row.id, { status: 'pending', noCard: true }, { discordMessageId: messageId });
  if (!saved) console.log(`[recycling] row ${row.id} moved on before its card id was saved`);
  return true;
}
