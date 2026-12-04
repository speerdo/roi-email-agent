// lib/followup.ts
//
// REA-1: make listing-change promises trackable.
//
// Replies to listing corrections, claims and new-shop/venue submissions
// commit us to work a human has to do ("We will update their listing",
// "we will update your hours and brand lineup shortly"). Before this, the
// reply went out and nothing recorded the promise: the Jersey City update
// promised on 2026-11-06 took about a week to land. Now, once such a reply
// is SENT, a follow-up message goes to Discord as a reply to the approval
// card, with the business, the requested changes and a quote of the inbound
// email. Reacting ✅ on it marks the change made.
//
// Discord rather than Buzz: the approval cards, the bot token and every
// brand's channel already live there, so this needs no new credentials.
// FOLLOWUP_DISCORD_CHANNEL_ID can route every follow-up to one dedicated
// channel instead.
//
// The decision and the message text are pure functions so they're tested
// without Discord or Gemini.

import type { BrandProfile } from './brands/index.js';

/** Categories whose sent reply always implies a human listing task.
 *  listing_update (DD, EBL), claim (ROI), shop_listing_submission (EBL)
 *  and venue_submission (DD, the venue equivalent of a shop submission).
 *  ROI's listing_request is NOT here: that reply points the sender at the
 *  self-serve claims form and promises nothing. */
export const FOLLOWUP_CATEGORIES: ReadonlySet<string> = new Set([
  'listing_update',
  'claim',
  'shop_listing_submission',
  'venue_submission',
]);

/** Sentences in a sent reply that promise a listing change. Matched per
 *  sentence so the quote in the follow-up shows exactly what we said. */
const PROMISE_PATTERNS: readonly RegExp[] = [
  // "We will update their listing right away", "We'll check the details and
  // update your hours and brand lineup shortly", "I will add the shop".
  /\b(?:we|i)(?:'ll|’ll| will| are going to| can)\s+(?:\w+\s+){0,6}?(?:update|correct|fix|change|add|remove|edit|list|publish)\b[^.!?\n]{0,80}\b(?:listing|listings|hours|page|profile|details|entry|shop|venue|directory|brands?|lineup|phone|address|website)\b/i,
  // "Your listing will be updated", "the listing is being corrected".
  /\b(?:listing|listings|page|profile|entry)\b[^.!?\n]{0,60}\b(?:will be|gets?|is being|should be)\s+(?:updated|corrected|changed|fixed|added|removed|live|published)\b/i,
];

/** A reply that reports the change as ALREADY made ("We've removed X from
 *  our listings ... The change is live on the site now"). A human did the
 *  work before approving, so there is nothing left to track. */
const DONE_PATTERNS: readonly RegExp[] = [
  /\b(?:we|i)(?:'ve|’ve| have)\s+(?:now\s+|just\s+|already\s+)?(?:updated|removed|corrected|added|fixed|changed|edited|listed|published)\b/i,
  /\b(?:change|update|correction|listing)s?\s+(?:is|are)\s+(?:now\s+)?live\b/i,
];

export function reportsChangeDone(text: string): boolean {
  return DONE_PATTERNS.some((re) => re.test(text));
}

/** The first sentence of `text` that promises a listing change, or null. */
export function findListingPromise(text: string): string | null {
  const sentences = text
    .replace(/\r/g, '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const sentence of sentences) {
    if (PROMISE_PATTERNS.some((re) => re.test(sentence))) return sentence;
  }
  return null;
}

export interface FollowupDecision {
  needed: boolean;
  /** The promise sentence from the sent reply, when one was found. */
  promise: string | null;
  /** Why it fired, for logs: "category:listing_update" / "promise". */
  reason: string | null;
}

/** Whether a SENT reply needs a listing follow-up. */
export function needsListingFollowup(params: { category: string | null; sentText: string }): FollowupDecision {
  const promise = findListingPromise(params.sentText);
  if (params.category && FOLLOWUP_CATEGORIES.has(params.category)) {
    // Already done and nothing further promised: no task to track.
    if (!promise && reportsChangeDone(params.sentText)) {
      return { needed: false, promise: null, reason: null };
    }
    return { needed: true, promise, reason: `category:${params.category}` };
  }
  if (promise) return { needed: true, promise, reason: 'promise' };
  return { needed: false, promise: null, reason: null };
}

/** Discord's hard cap on message content. */
export const DISCORD_CONTENT_MAX = 2000;

/** Quote a block for Discord ("> " per line), collapsing blank-line runs. */
function quote(text: string): string {
  return text
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
}

/**
 * The follow-up message. Header lines first, then the inbound email quote,
 * which absorbs whatever is left of Discord's 2000-char budget so the
 * actionable lines are never the part that gets cut.
 */
export function buildFollowupMessage(params: {
  brand: Pick<BrandProfile, 'cardPrefix'>;
  category: string | null;
  fromName: string | null;
  fromAddr: string;
  subject: string | null;
  business: string | null;
  changes: string[];
  promise: string | null;
  inbound: string;
}): string {
  const who = params.fromName ? `${params.fromName} <${params.fromAddr}>` : params.fromAddr;
  const lines: string[] = [
    `📝 **Listing follow-up** ${params.brand.cardPrefix} — the reply below went out and promises a listing change. Make it, then react ✅ here.`,
    `**Business:** ${params.business ?? '(not named, see email)'}`,
  ];
  if (params.changes.length > 0) {
    lines.push('**Requested changes:**', ...params.changes.map((c) => `• ${c}`));
  } else {
    lines.push('**Requested changes:** see the email below');
  }
  lines.push(
    `**From:** ${who} · **Subject:** ${params.subject ?? '(no subject)'} · **Category:** ${params.category ?? 'n/a'}`,
  );
  if (params.promise) lines.push(`**We told them:** "${params.promise}"`);
  lines.push('**Their email:**');

  const head = lines.join('\n');
  const budget = DISCORD_CONTENT_MAX - head.length - 2; // newline + slack
  const fullQuote = quote(params.inbound || '(empty body)');
  let body = fullQuote;
  if (body.length > budget) {
    body = budget > 20 ? `${fullQuote.slice(0, budget - 1)}…` : '> …';
  }
  const out = `${head}\n${body}`;
  return out.length > DISCORD_CONTENT_MAX ? `${out.slice(0, DISCORD_CONTENT_MAX - 1)}…` : out;
}
