// lib/recycling/store.ts — the email_queue reads and writes behind REA-5.

import { and, eq, gte, isNull, lt, or } from 'drizzle-orm';
import { getDb } from '../db.js';
import { emailQueue, type EmailQueueRow, type NewEmailQueueRow } from '../../db/schema.js';

export interface RowCondition {
  status: string;
  /** Only while no card message is recorded. */
  noCard?: boolean;
  updatedBefore?: Date;
}

export interface RecyclingStore {
  /** Requests the old code recorded as Make's job, received since `since`. */
  legacyRows(brand: string, since: Date): Promise<EmailQueueRow[]>;
  /** Rows that still owe a card: awaiting_draft, or pending with no card id. */
  openRows(brand: string): Promise<EmailQueueRow[]>;
  /** Compare-and-set. False when another run got there first. */
  transition(id: string, from: RowCondition, patch: Partial<NewEmailQueueRow>): Promise<boolean>;
}

export const dbStore: RecyclingStore = {
  async legacyRows(brand, since) {
    return getDb()
      .select()
      .from(emailQueue)
      .where(and(
        eq(emailQueue.brand, brand),
        eq(emailQueue.status, 'skipped'),
        eq(emailQueue.skipReason, 'recycling_form_make_handled'),
        gte(emailQueue.receivedAt, since),
      ));
  },

  async openRows(brand) {
    return getDb()
      .select()
      .from(emailQueue)
      .where(and(
        eq(emailQueue.brand, brand),
        eq(emailQueue.category, 'recycling_request'),
        or(
          eq(emailQueue.status, 'awaiting_draft'),
          and(eq(emailQueue.status, 'pending'), isNull(emailQueue.discordMessageId)),
        ),
      ));
  },

  async transition(id, from, patch) {
    const rows = await getDb()
      .update(emailQueue)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(
        eq(emailQueue.id, id),
        eq(emailQueue.status, from.status),
        from.noCard ? isNull(emailQueue.discordMessageId) : undefined,
        from.updatedBefore ? lt(emailQueue.updatedAt, from.updatedBefore) : undefined,
      ))
      .returning({ id: emailQueue.id });
    return rows.length > 0;
  },
};
