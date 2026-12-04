// lib/poll/runner.errorBrand.test.ts
//
// REA-1: every error row must keep the brand of the mailbox it came from.
// On 2026-11-29 an eBikeLocal message (imap_uid 17) failed to classify
// with a Gemini 402 and its error row was saved as brand='roi', because
// the error-path insertRow calls omitted the brand and the column default
// filled in. A retry of that row would then use ROI's prompt and mailbox.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const inserted: Record<string, unknown>[] = [];

vi.mock('../db.js', () => {
  const chain = (value: unknown): unknown => {
    const target: Record<string, unknown> = {
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(value).then(resolve),
      catch: () => Promise.resolve(value),
    };
    return new Proxy(target, {
      get(t, prop) {
        if (prop === 'then' || prop === 'catch') return t[prop as string];
        return () => chain(value);
      },
    });
  };
  return {
    getDb: () => ({
      select: () => chain([]),
      insert: () => ({
        values: (v: Record<string, unknown>) => {
          inserted.push(v);
          return chain([{ id: 'fake-id' }]);
        },
      }),
      update: () => chain(undefined),
    }),
  };
});

const classifyMock = vi.fn();
vi.mock('../gemini/index.js', () => ({
  classifyAndDraft: (...args: unknown[]) => classifyMock(...args),
}));

import { processMessage, runBatch } from './runner.js';
import { newRunSummary } from '../logging.js';
import { EBIKELOCAL_BRAND } from '../brands/ebikelocal.js';
import { DOWNTOWNDRY_BRAND } from '../brands/downtowndry.js';
import type { FetchedMessage } from '../imap.js';

function mkMsg(overrides: Partial<FetchedMessage> = {}): FetchedMessage {
  return {
    uid: 17,
    messageId: '<cargo@cargotrikeev.asia>',
    fromAddr: 'gavin@cargotrikeev.asia',
    fromName: 'Gavin',
    replyTo: undefined,
    subject: 'Electric cargo tricycles',
    text: 'body',
    textSnippet: 'body',
    receivedAt: new Date('2026-11-29T03:24:08Z'),
    inReplyTo: undefined,
    references: undefined,
    contentType: undefined,
    parseError: undefined,
    ...overrides,
  };
}

const noCardPolicy = () => ({ status: 'pending' as const, markRead: false, cardAction: 'skip' as const });
const client = {} as unknown as import('imapflow').ImapFlow;

beforeEach(() => {
  inserted.length = 0;
  classifyMock.mockReset();
});

describe('error rows keep their brand (REA-1)', () => {
  it('classify error (Gemini 402) is saved under the polling brand', async () => {
    classifyMock.mockRejectedValue(
      new Error('{"error":{"code":402,"message":"Your prepayment credits are depleted.","status":"RESOURCE_EXHAUSTED"}}'),
    );
    const summary = newRunSummary('ebikelocal:INBOX', 'incremental', 16);
    const res = await processMessage(mkMsg(), client, 'INBOX', noCardPolicy, summary, undefined, EBIKELOCAL_BRAND);

    expect(res.status).toBe('error');
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ status: 'error', brand: 'ebikelocal', imapUid: 17 });
    expect(String(inserted[0]?.errorDetail)).toMatch(/^classify error: .*402/);
  });

  it('parse error is saved under the polling brand', async () => {
    const summary = newRunSummary('downtowndry:INBOX', 'incremental', 0);
    await processMessage(
      mkMsg({ parseError: 'boom' }), client, 'INBOX', noCardPolicy, summary, undefined, DOWNTOWNDRY_BRAND,
    );
    expect(inserted[0]).toMatchObject({ status: 'error', brand: 'downtowndry' });
  });

  it('unhandled-throw guard row is saved under the polling brand with a brand-scoped fallback id', async () => {
    // A throw from the policy escapes processMessage and hits runBatch's guard.
    classifyMock.mockResolvedValue({ category: 'other', should_reply: false, draft_reply: '', reason: 'x' });
    const throwingPolicy = () => {
      throw new Error('policy exploded');
    };
    async function* one() {
      yield mkMsg({ messageId: undefined });
    }
    const summary = newRunSummary('ebikelocal:INBOX', 'incremental', 16);
    await runBatch(one(), client, 'INBOX', throwingPolicy, summary, undefined, EBIKELOCAL_BRAND);

    const guardRow = inserted.find((r) => String(r.errorDetail ?? '').startsWith('unhandled throw'));
    expect(guardRow).toMatchObject({ brand: 'ebikelocal', messageId: 'no-message-id:ebikelocal:17' });
  });
});
