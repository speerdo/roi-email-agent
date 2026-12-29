// lib/poll/cardRetry.ts
//
// REA-11: posts the approval card for a row whose first post failed. The poll
// cursor has already passed that email, so the row is the only way back to it.
// Recycling requests have their own pass (lib/recycling/cards.ts).

import { and, asc, eq, gte, isNull, ne } from 'drizzle-orm';
import { getDb } from '../db.js';
import { emailQueue, type EmailQueueRow } from '../../db/schema.js';
import type { BrandProfile } from '../brands/index.js';
import { ABANDONED_AFTER_MS } from '../recycling/cards.js';
import { dbStore } from '../recycling/store.js';

/** Rows older than this are left alone, so a deploy cannot post stale cards. */
export const CARD_RETRY_SINCE = new Date('2026-12-29T00:00:00Z');
const RETRIES_PER_RUN = 10;
const SAVE_ID_ATTEMPTS = 3;

/**
 * Record the posted card on its row. Retried, because a row that has a card
 * but no id would be given a second one.
 */
export async function saveCardId(rowId: string, discordMessageId: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await getDb()
        .update(emailQueue)
        .set({ discordMessageId, updatedAt: new Date() })
        .where(eq(emailQueue.id, rowId));
      return;
    } catch (err) {
      if (attempt >= SAVE_ID_ATTEMPTS) {
        throw new Error(`card ${discordMessageId} posted but not recorded: ${(err as Error).message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}

export interface CardRetryDeps {
  /** Posts the card and returns the Discord message id. Throws on failure. */
  post: (row: EmailQueueRow) => Promise<string>;
  onError: (stage: string, message: string, uid?: number) => void;
  now?: Date;
}

/** One pass for one brand. Returns how many rows still owe a card. */
export async function retryCards(brand: BrandProfile, deps: CardRetryDeps): Promise<{ waiting: number }> {
  const rows = await getDb()
    .select()
    .from(emailQueue)
    .where(and(
      eq(emailQueue.brand, brand.id),
      eq(emailQueue.status, 'pending'),
      isNull(emailQueue.discordMessageId),
      // The same test the routing policy uses to decide on a card.
      eq(emailQueue.shouldReply, true),
      ne(emailQueue.category, 'spam'),
      ne(emailQueue.category, 'recycling_request'),
      gte(emailQueue.createdAt, CARD_RETRY_SINCE),
    ))
    // Least recently tried first, so failing rows can't starve the rest.
    .orderBy(asc(emailQueue.updatedAt));

  let waiting = rows.length;
  const abandonedBefore = new Date((deps.now ?? new Date()).getTime() - ABANDONED_AFTER_MS);
  // A newer row may still be mid-post in another run.
  for (const row of rows.filter((r) => r.updatedAt < abandonedBefore).slice(0, RETRIES_PER_RUN)) {
    try {
      // The claim: only one of two overlapping polls gets to post.
      const won = await dbStore.transition(
        row.id,
        { status: 'pending', noCard: true, updatedBefore: abandonedBefore },
        {},
      );
      if (!won) continue;
      await saveCardId(row.id, await deps.post(row));
      waiting--;
    } catch (err) {
      deps.onError('postCard', (err as Error).message, row.imapUid ?? undefined);
    }
  }
  return { waiting };
}
