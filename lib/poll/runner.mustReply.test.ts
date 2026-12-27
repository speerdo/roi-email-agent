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
const { parseClassifyResult } = await vi.importActual<typeof import('../gemini/index.js')>('../gemini/index.js');

import { processMessage, type RoutingPolicy } from './runner.js';
import { NEUTRAL_DRAFT } from '../brands/mustReply.js';
import { newRunSummary } from '../logging.js';
import { YIELDTOFREEDOM_BRAND } from '../brands/yieldtofreedom.js';
import type { FetchedMessage } from '../imap.js';

const message = (subject: string, body: string, fromAddr: string): FetchedMessage => ({
  uid: 3,
  messageId: '<a@example.com>',
  fromAddr,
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

const run = async (body: string, subject = 'Yield to Freedom contact form', from = 'notify@web3forms.com') => {
  const post = vi.fn<(ctx: { bodySnippet: string }) => Promise<void>>(async () => {});
  const result = await processMessage(
    message(subject, body, from),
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
  const padding = 'I have been reading the site for a while and I like how the grades are laid out. '.repeat(5);

  it('matches a request that wraps over two lines', async () => {
    const { post } = await run(`message : ${padding}\nPlease delete the copy of\nmy data.`);
    expect(post).toHaveBeenCalledTimes(1);
    expect(inserted[0]).toMatchObject({ category: 'privacy_request', status: 'pending' });
  });

  it('matches a request below "Thanks," and shows it on the card', async () => {
    const { result, post } = await run('message : Hello there\n\nThanks,\nPat\n\nPS please delete my data');
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.markRead).toBe(false);
    expect(inserted[0]).toMatchObject({ category: 'privacy_request', status: 'pending' });
    expect(String(inserted[0]?.bodySnippet)).toContain('please delete my data');
    expect(post.mock.calls[0]?.[0].bodySnippet).toContain('please delete my data');
  });

  it('reads the subject line of a long message', async () => {
    const { post } = await run(padding, 'Unsubscribe', 'sam@example.com');
    expect(post).toHaveBeenCalledTimes(1);
    expect(inserted[0]).toMatchObject({ category: 'newsletter_help', status: 'pending' });
  });

  it('cards a long contact form message the model calls spam', async () => {
    const { result, post } = await run(`name : Pat\nemail : pat@example.com\nmessage : ${padding}`);
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.markRead).toBe(false);
    expect(inserted[0]).toMatchObject({ category: 'other', status: 'pending', draftReply: NEUTRAL_DRAFT });
  });

  it.each(['', 'Sorry, I cannot do that.'])('cards an unreadable model reply: %j', async (raw) => {
    classifyMock.mockResolvedValue(parseClassifyResult(raw));
    const { result, post } = await run('message : A quick note about the site.');
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.markRead).toBe(false);
    expect(inserted[0]).toMatchObject({
      category: 'other',
      shouldReply: true,
      status: 'pending',
      draftReply: NEUTRAL_DRAFT,
    });
  });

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
    const pitch = 'Buy our backlinks and watch your pages climb the rankings. '.repeat(8);
    const { result, post } = await run(`${pitch}\nClick here to unsubscribe.`, 'Offer', 'sam@example.com');
    expect(post).not.toHaveBeenCalled();
    expect(result.markRead).toBe(true);
    expect(updated[0]).toMatchObject({ status: 'skipped', skipReason: 'spam' });
  });
});
