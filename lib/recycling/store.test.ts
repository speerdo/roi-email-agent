// The double-claim protection is in the SQL, so it is tested against a real
// Postgres (PGlite, in process) with the repo's own migrations.

import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { emailQueue, type NewEmailQueueRow } from '../../db/schema.js';

const pg = new PGlite();
const db = drizzle(pg);
vi.mock('../db.js', () => ({ getDb: () => db }));
const { dbStore } = await import('./store.js');

beforeAll(async () => {
  await migrate(db, { migrationsFolder: 'drizzle' });
}, 30_000);
beforeEach(async () => {
  await db.delete(emailQueue);
});
afterAll(async () => {
  await pg.close();
});

const received = new Date('2026-12-28T00:00:00Z');

async function add(messageId: string, over: Partial<NewEmailQueueRow> = {}) {
  const [row] = await db
    .insert(emailQueue)
    .values({ messageId, fromAddr: 'notify@web3forms.com', category: 'recycling_request', receivedAt: received, ...over })
    .returning();
  return row!;
}

const ids = (rows: Array<{ messageId: string }>) => rows.map((r) => r.messageId).sort();

describe('dbStore', () => {
  it('openRows: waiting rows and pending rows without a card, recycling and this brand only', async () => {
    await add('waiting', { status: 'awaiting_draft' });
    await add('no-card', { status: 'pending' });
    await add('carded', { status: 'pending', discordMessageId: '1' });
    await add('sent', { status: 'sent' });
    await add('other-category', { status: 'pending', category: 'support' });
    await add('other-brand', { status: 'awaiting_draft', brand: 'ebikelocal' });
    expect(ids(await dbStore.openRows('roi'))).toEqual(['no-card', 'waiting']);
  });

  it('legacyRows: skipped by the old code, since the cutoff', async () => {
    const skipped = { status: 'skipped', skipReason: 'recycling_form_make_handled' };
    await add('legacy', skipped);
    await add('too-old', { ...skipped, receivedAt: new Date('2026-12-01T00:00:00Z') });
    await add('spam', { status: 'skipped', skipReason: 'recycling_form_spam' });
    await add('since-answered', { ...skipped, status: 'sent' });
    expect(ids(await dbStore.legacyRows('roi', new Date('2026-12-27T17:21:00Z')))).toEqual(['legacy']);
  });

  it('transition: only one of two claims wins', async () => {
    const row = await add('waiting', { status: 'awaiting_draft' });
    const claim = () => dbStore.transition(row.id, { status: 'awaiting_draft' }, { status: 'pending' });
    expect((await Promise.all([claim(), claim()])).sort()).toEqual([false, true]);
  });

  it('transition: only from the stated status', async () => {
    const row = await add('sent', { status: 'sent' });
    expect(await dbStore.transition(row.id, { status: 'pending' }, { status: 'awaiting_draft' })).toBe(false);
    expect((await db.select().from(emailQueue))[0]?.status).toBe('sent');
  });

  it('transition: noCard leaves a carded row alone', async () => {
    const row = await add('carded', { status: 'pending', discordMessageId: '1' });
    const from = { status: 'pending', noCard: true };
    expect(await dbStore.transition(row.id, from, { status: 'awaiting_draft' })).toBe(false);
    expect((await db.select().from(emailQueue))[0]).toMatchObject({ status: 'pending', discordMessageId: '1' });
  });

  it('transition: updatedBefore spares a row another run just claimed', async () => {
    const claimedAt = new Date('2020-01-01T00:00:00Z');
    const row = await add('fresh', { status: 'pending', updatedAt: claimedAt });
    const stale = (before: Date) => dbStore.transition(row.id, { status: 'pending', updatedBefore: before }, {});
    const cutoff = new Date(claimedAt.getTime() + 1);
    expect(await stale(claimedAt)).toBe(false);
    expect(await stale(cutoff)).toBe(true);
    // Winning refreshed updated_at, so the same reclaim can't win twice.
    expect(await stale(cutoff)).toBe(false);
  });
});
