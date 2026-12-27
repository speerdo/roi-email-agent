import { describe, it, expect, vi, beforeEach } from 'vitest';

const inserted: Record<string, unknown>[] = [];

vi.mock('../db.js', () => ({
  getDb: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserted.push(v);
        return { returning: async () => [{ id: 'row-1' }] };
      },
    }),
  }),
}));
const classify = vi.fn();
vi.mock('../gemini/index.js', () => ({ classifyAndDraft: (...a: unknown[]) => classify(...a) }));

process.env.AUTOMATED_FORM_SUBJECTS = 'Recycling request from';
process.env.AUTOMATED_FORM_FROM = 'web3forms.com';

import { processMessage } from './runner.js';
import { newRunSummary } from '../logging.js';
import { formBody } from '../recycling/testForm.js';
import type { FetchedMessage } from '../imap.js';

const msg = (text: string): FetchedMessage => ({
  uid: 9, messageId: '<r@x>', fromAddr: 'notify@web3forms.com', fromName: 'Notifications',
  replyTo: 'pat@example.com', subject: 'Recycling request from Kyle, Texas', text, textSnippet: text,
  receivedAt: new Date('2026-12-28T13:00:00Z'), inReplyTo: undefined, references: undefined,
  contentType: undefined, parseError: undefined,
});
const policy = () => ({ status: 'pending' as const, markRead: false, cardAction: 'post' as const });
const run = (text: string, summary = newRunSummary('roi:INBOX', 'incremental', 8)) =>
  processMessage(msg(text), {} as never, 'INBOX', policy, summary);

beforeEach(() => {
  inserted.length = 0;
  classify.mockReset();
});

describe('recycling form requests (REA-5)', () => {
  it('are recorded as waiting for a draft, unread, with no Gemini call', async () => {
    const res = await run(formBody());
    expect(res).toMatchObject({ status: 'inserted', markRead: false });
    expect(inserted[0]).toMatchObject({
      status: 'awaiting_draft', category: 'recycling_request', skipReason: null,
      locationHint: { city: 'Kyle', zip: '78640' },
    });
    expect(classify).not.toHaveBeenCalled();
  });

  it('record spam as skipped under its own reason', async () => {
    const summary = newRunSummary('roi:INBOX', 'incremental', 8);
    await run(formBody({ message: '<a href="http://x.example">x</a>' }), summary);
    expect(inserted[0]).toMatchObject({ status: 'skipped', skipReason: 'recycling_form_spam' });
    expect(summary.bySkipReason).toEqual({ recycling_form_spam: 1 });
  });
});
