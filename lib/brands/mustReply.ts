// lib/brands/mustReply.ts
//
// Some requests (a privacy request, a newsletter problem) must never be dropped
// because the model called them spam or "no reply needed". A brand lists them in
// `mustReply`; this applies that list to a classify result.

import type { BrandProfile } from './types.js';
import type { ClassifyResult } from '../gemini/index.js';

/**
 * Force a card for mail the brand says a person must see. `text` is the subject
 * and body. Brands without rules get the result back unchanged.
 */
export function applyMustReply(brand: BrandProfile, result: ClassifyResult, text: string): ClassifyResult {
  const rules = brand.mustReply;
  if (!rules) return result;

  // Already getting a card under another category: leave it alone.
  const carded = result.should_reply && result.category !== 'spam';
  const rule =
    rules.find((r) => r.category === result.category) ??
    (carded ? undefined : rules.find((r) => r.patterns.some((p) => p.test(text))));
  if (!rule) return result;

  // An empty draft can't be approved, so there is always something to send.
  return {
    ...result,
    category: rule.category,
    should_reply: true,
    draft_reply: result.draft_reply.trim() || rule.fallbackDraft,
  };
}
