// lib/brands/mustReply.ts
//
// Some requests (a privacy request, a newsletter problem) must never be dropped
// because the model called them spam or "no reply needed", or because it gave
// no readable answer at all. A brand lists them in `mustReply`; this applies
// that list to a classify result. A wrong match costs one tap on Reject, a
// missed one costs a person who never hears back, so it errs towards a card.

import type { BrandProfile } from './types.js';
import type { ClassifyResult } from '../gemini/index.js';

/** A message this short is something a person typed, not a marketing footer. */
export const BRIEF_MAX_CHARS = 300;
/** Bounds the matching cost on very large mail. */
const SCAN_MAX_CHARS = 100_000;
/** How much of the card's copy of the email a reviewer can see. */
const CARD_VISIBLE_CHARS = 900;

/** Used when the model's answer can't be read and nothing else matched. */
export const UNREADABLE_DRAFT = 'Thanks for writing. We have your message and a person will review it.';

export interface MustReplyMail {
  subject: string;
  /** The whole body, before cleanBody() strips and truncates it. */
  body: string;
  /** What cleanBody() kept: what the model reads and the card shows. */
  cleaned: string;
}

/** One line of plain text: straight apostrophes, no links, single spaces. */
function normalize(text: string): string {
  return text
    .replace(/[\u2018\u2019\u02BC\u2032]/g, "'")
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/(?:https?:\/\/|www\.|mailto:)\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SCAN_MAX_CHARS);
}

/** What the person typed: a contact form wraps it in "name :" and "email :"
 *  lines, which should not count towards the length. */
const typedPart = (text: string): string => text.replace(/^\s*name\s*:[\s\S]*?\bmessage\s*:/i, '');

/** The typed text when it is short enough to be read as a note, else nothing.
 *  Footers make a message long, so their links count towards the length. */
function briefText(text: string): string {
  const typed = typedPart(text);
  return typed.replace(/\s+/g, ' ').trim().length <= BRIEF_MAX_CHARS ? normalize(typed) : '';
}

interface Hit {
  category: string;
  fallbackDraft: string;
  /** The words that matched, with some context, when the card would not
   *  otherwise show them. */
  unseen?: string;
}

function findRule(rules: NonNullable<BrandProfile['mustReply']>, mail: MustReplyMail): Hit | undefined {
  const subject = normalize(mail.subject);
  const body = normalize(mail.body);
  const cleaned = normalize(mail.cleaned);
  const visible = cleaned.slice(0, CARD_VISIBLE_CHARS);
  // The body where it is short. Its subject is read loosely too: a long mail's
  // subject ("Your subscription has expired") is not a short note.
  const shortBodies = [briefText(mail.cleaned), briefText(mail.body)];
  const isShort = briefText(mail.cleaned) !== '' || mail.cleaned.trim() === '';
  const brief = isShort ? [subject, ...shortBodies] : shortBodies;

  for (const { category, fallbackDraft, patterns, subjectPatterns, briefPatterns } of rules) {
    const searches = [
      [brief, briefPatterns],
      [[subject], subjectPatterns],
      [[subject, cleaned, body], patterns],
    ] as const;
    for (const [texts, list] of searches) {
      for (const text of texts) {
        for (const pattern of list) {
          const match = pattern.exec(text);
          if (!match) continue;
          const seen = text === subject || visible.includes(match[0]);
          const unseen = seen
            ? undefined
            : text.slice(Math.max(0, match.index - 80), match.index + match[0].length + 120).trim();
          return { category, fallbackDraft, unseen };
        }
      }
    }
  }
  return undefined;
}

/**
 * Force a card for mail a person must see. Brands without rules get the result
 * back unchanged.
 */
export function applyMustReply(brand: BrandProfile, result: ClassifyResult, mail: MustReplyMail): ClassifyResult {
  const rules = brand.mustReply;
  if (!rules) return result;

  const own = rules.find((r) => r.category === result.category);
  // Already getting a card under another category: leave it alone.
  const carded = result.should_reply && result.category !== 'spam';
  const hit: Hit | undefined = own ?? (carded ? undefined : findRule(rules, mail));

  if (!hit) {
    // No answer to trust, so a person decides.
    return result.unreadable ? { ...result, should_reply: true, draft_reply: UNREADABLE_DRAFT } : result;
  }

  // An empty draft can't be approved, so there is always something to send.
  return {
    ...result,
    category: hit.category,
    should_reply: true,
    draft_reply: result.draft_reply.trim() || hit.fallbackDraft,
    mustReplyExcerpt: hit.unseen,
  };
}
