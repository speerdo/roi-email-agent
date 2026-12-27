// REA-8: a privacy request the model calls spam still reaches Discord.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const inserted: Record<string, unknown>[] = [];
const updated: Record<string, unknown>[] = [];

vi.mock('../db.js', () => ({
  getDb: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserted.push(v);
        return { returning: async () => [{ id: 'row-1' }] };
      },
    }),
    update: () => ({ set: (v: Record<string, unknown>) => ({ where: async () => updated.push(v) }) }),
  }),
}));

const classifyMock = vi.fn();
vi.mock('../gemini/index.js', () => ({ classifyAndDraft: (...args: unknown[]) => classifyMock(...args) }));

import { processMessage, type RoutingPolicy } from './runner.js';
import { newRunSummary } from '../logging.js';
import { YIELDTOFREEDOM_BRAND } from '../brands/yieldtofreedom.js';
import type { FetchedMessage } from '../imap.js';

const message = (subject: string, body: string): FetchedMessage => ({
  uid: 3,
  messageId: '<a@example.com>',
  fromAddr: 'notify@web3forms.com',
  fromName: 'Notifications',
  replyTo: 'pat@example.com',
  subject,
  text: body,
  textSnippet: body,
  receivedAt: new Date('2026-12-27T12:00:00Z'),
  inReplyTo: undefined,
  references: undefined,
  contentType: undefined,
  parseError: undefined,
});

// The routing rule of incrementalPolicy, without its env reads.
const policy: RoutingPolicy = (ctx) =>
  ctx.shouldReply && ctx.category !== 'spam'
    ? { status: 'pending', markRead: false, cardAction: 'post' }
    : { status: 'skipped', markRead: true, cardAction: 'skip', skipReason: 'spam' };

const run = async (body: string) => {
  const post = vi.fn(async () => {});
  const result = await processMessage(
    message('Yield to Freedom contact form', body),
    {} as never,
    'INBOX',
    policy,
    newRunSummary('yieldtofreedom:INBOX', 'incremental', 2),
    post,
    YIELDTOFREEDOM_BRAND,
  );
  return { result, post };
};

beforeEach(() => {
  inserted.length = 0;
  updated.length = 0;
  classifyMock.mockReset();
  classifyMock.mockResolvedValue({ category: 'spam', should_reply: false, draft_reply: '', reason: 'x' });
});

describe('Yield to Freedom must-reply mail in the poll', () => {
  it('posts a card with a draft and leaves it unread', async () => {
    const { result, post } = await run('name : Pat\nemail : pat@example.com\nmessage : Please delete my data.');
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.markRead).toBe(false);
    expect(inserted[0]).toMatchObject({
      brand: 'yieldtofreedom',
      category: 'privacy_request',
      shouldReply: true,
      status: 'pending',
    });
    expect(String(inserted[0]?.draftReply)).toContain('a person will review it');
    expect(updated).toEqual([]);
  });

  it('still skips ordinary spam', async () => {
    const { result, post } = await run('message : Buy our backlinks. Click to unsubscribe.');
    expect(post).not.toHaveBeenCalled();
    expect(result.markRead).toBe(true);
    expect(updated[0]).toMatchObject({ status: 'skipped', skipReason: 'spam' });
  });
});
