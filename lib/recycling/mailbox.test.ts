import { describe, it, expect } from 'vitest';
import type { ImapFlow } from 'imapflow';
import { ROI_BRAND } from '../brands/roi.js';
import { imapMail } from './mailbox.js';

const since = new Date('2026-12-27T12:00:00Z');

/** A Sent folder holding mail with these dates; records whether fetch was drained. */
function fakeSent(dates: string[]) {
  const seen = { drained: false };
  const client = {
    list: async () => [{ path: 'Sent', specialUse: '\\Sent' }],
    getMailboxLock: async () => ({ release: () => {} }),
    search: async () => dates.map((_, i) => i + 1),
    fetch: async function* () {
      for (const d of dates) yield { internalDate: new Date(d) };
      seen.drained = true;
    },
  } as unknown as ImapFlow;
  return { seen, mail: imapMail(client, ROI_BRAND) };
}

describe('sentSince', () => {
  it('finds mail at or after the time, and finishes the fetch first', async () => {
    const { seen, mail } = fakeSent(['2026-12-27T13:00:00Z', '2026-12-27T14:00:00Z']);
    expect(await mail.sentSince('pat@example.com', since)).toBe(true);
    expect(seen.drained).toBe(true);
  });

  it('ignores mail from earlier the same day', async () => {
    const { mail } = fakeSent(['2026-12-27T08:00:00Z']);
    expect(await mail.sentSince('pat@example.com', since)).toBe(false);
  });
});
