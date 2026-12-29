// tests/discord.send.test.ts (outside api/ so Vercel does not deploy it as a function)
//
// REA-1 review: once the email has gone out, nothing may flip the row back
// to 'error'. A transient Discord PATCH failure on the card edit used to
// land in the send-failure catch, revert a sent row and keep the buttons
// live, so a retry would email the customer twice and double-post the
// listing follow-up. Also covers the follow-up's plain-message fallback,
// which must only retry on a definite 400/403 rejection.

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- Shared fake state ------------------------------------------------------

const h = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  statusWrites: [] as string[],
  sendReply: vi.fn(),
  editCard: vi.fn(),
  postReplyMessage: vi.fn(),
  extract: vi.fn(),
}));

function freshRow(): Record<string, unknown> {
  return {
    id: 'row-1',
    brand: 'ebikelocal',
    messageId: '<in-1@example.com>',
    imapUid: 5,
    fromAddr: 'shop@example.com',
    fromName: 'Arvada E-Bike',
    replyTo: null,
    subject: 'Listing correction',
    bodySnippet: 'Please fix our hours: Tue-Fri 12-5.',
    category: 'listing_update',
    shouldReply: true,
    draftReply: 'Thanks, we will review this and update the listing.',
    status: 'pending',
    skipReason: null,
    discordMessageId: 'card-1',
    inReplyTo: null,
    emailReferences: null,
    errorDetail: null,
    locationHint: null,
    resolvedCityUrl: null,
    routingLabel: null,
    receivedAt: new Date('2026-12-04T00:00:00Z'),
    createdAt: new Date('2026-12-04T00:00:00Z'),
    updatedAt: new Date('2026-12-04T00:00:00Z'),
  };
}

// ---- Mocks -------------------------------------------------------------------

vi.mock('../lib/db.js', () => {
  const chain = (value: unknown): unknown =>
    new Proxy(
      { then: (r: (v: unknown) => unknown) => Promise.resolve(value).then(r) } as Record<string, unknown>,
      { get: (t, p) => (p === 'then' ? t.then : () => chain(value)) },
    );
  return {
    getDb: () => ({
      select: () => chain([{ ...h.row }]),
      update: () => ({
        set: (v: Record<string, unknown>) => {
          Object.assign(h.row, v);
          if (typeof v.status === 'string') h.statusWrites.push(v.status);
          return chain([{ id: h.row.id }]);
        },
      }),
    }),
  };
});
vi.mock('@vercel/functions', () => ({ waitUntil: () => {} }));
vi.mock('../lib/smtp.js', () => ({ sendReply: (...a: unknown[]) => h.sendReply(...a) }));
vi.mock('../lib/imap.js', () => ({ withImap: async () => {}, markSeen: async () => {} }));
vi.mock('../lib/brands/env.js', () => ({
  getBrandEnv: () => ({ emailUser: 'u', emailPass: 'p', discordChannelId: 'chan-1' }),
}));
vi.mock('../types/env.js', () => ({
  getDiscordEnv: () => ({ DISCORD_BOT_TOKEN: 't', DISCORD_PUBLIC_KEY: 'k', DISCORD_CHANNEL_ID: 'chan-roi' }),
}));
vi.mock('../lib/gemini/index.js', () => ({ extractListingRequest: (...a: unknown[]) => h.extract(...a) }));
vi.mock('../lib/discord/rest.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/discord/rest.js')>('../lib/discord/rest.js');
  return {
    ...actual,
    editCard: (...a: unknown[]) => h.editCard(...a),
    postReplyMessage: (...a: unknown[]) => h.postReplyMessage(...a),
    deferInteraction: async () => {},
  };
});

import { doApproveWork, doEditSubmitWork } from '../api/discord.js';
import { DiscordHttpError } from '../lib/discord/rest.js';

const approveTap = {
  id: 'i-1', token: 'tok', type: 3,
  message: { id: 'card-1', channel_id: 'chan-1' },
} as unknown as Parameters<typeof doApproveWork>[1];

const editSubmit = {
  id: 'i-2', token: 'tok', type: 5,
  message: { id: 'card-1', channel_id: 'chan-1' },
  data: { components: [{ components: [{ custom_id: 'draft_text', value: 'Thanks, we will review this and update the listing.' }] }] },
} as unknown as Parameters<typeof doEditSubmitWork>[1];

beforeEach(() => {
  h.row = freshRow();
  h.statusWrites = [];
  h.sendReply.mockReset().mockResolvedValue({ messageId: '<out@x>' });
  h.editCard.mockReset().mockResolvedValue(undefined);
  h.postReplyMessage.mockReset().mockResolvedValue(undefined);
  h.extract.mockReset().mockResolvedValue({ business: 'Elevated', changes: ['Fix hours'] });
  delete process.env.FOLLOWUP_DISCORD_CHANNEL_ID;
});

describe('card-edit failure after the send', () => {
  it('approve: leaves the row sent and posts the follow-up once', async () => {
    h.editCard.mockRejectedValue(new Error('discord PATCH 503'));
    await doApproveWork('row-1', approveTap);
    expect(h.sendReply).toHaveBeenCalledTimes(1);
    expect(h.row.status).toBe('sent');
    expect(h.statusWrites).toEqual(['sending', 'sent']);
    expect(h.postReplyMessage).toHaveBeenCalledTimes(1);
  });

  it('edit_submit: leaves the row sent', async () => {
    h.editCard.mockRejectedValue(new Error('discord PATCH 503'));
    await doEditSubmitWork('row-1', editSubmit);
    expect(h.sendReply).toHaveBeenCalledTimes(1);
    expect(h.row.status).toBe('sent');
    expect(h.statusWrites).not.toContain('error');
  });
});

describe('send failure before the email leaves', () => {
  it('approve: reverts to error and keeps the buttons', async () => {
    h.sendReply.mockRejectedValue(new Error('SMTP 451'));
    await doApproveWork('row-1', approveTap);
    expect(h.row.status).toBe('error');
    expect(String(h.row.errorDetail)).toContain('SMTP 451');
    expect(h.postReplyMessage).not.toHaveBeenCalled();
  });

  it('edit_submit: a failing failure-card edit does not throw', async () => {
    h.sendReply.mockRejectedValue(new Error('SMTP 451'));
    h.editCard.mockRejectedValue(new Error('discord PATCH 503'));
    await expect(doEditSubmitWork('row-1', editSubmit)).resolves.toBeUndefined();
    expect(h.row.status).toBe('error');
  });
});

describe('follow-up reply fallback', () => {
  it('retries as a plain message on a 403 (no Read Message History)', async () => {
    h.postReplyMessage
      .mockRejectedValueOnce(new DiscordHttpError(403, 'Missing Access'))
      .mockResolvedValueOnce(undefined);
    await doApproveWork('row-1', approveTap);
    expect(h.postReplyMessage).toHaveBeenCalledTimes(2);
    expect(h.postReplyMessage.mock.calls[0]?.[2]).toBe('card-1');
    expect(h.postReplyMessage.mock.calls[1]?.[2]).toBeUndefined();
  });

  it('does NOT retry on a 5xx or a timeout (Discord may have posted it)', async () => {
    h.postReplyMessage.mockRejectedValueOnce(new DiscordHttpError(502, 'Bad Gateway'));
    await doApproveWork('row-1', approveTap);
    expect(h.postReplyMessage).toHaveBeenCalledTimes(1);

    h.row = freshRow();
    h.postReplyMessage.mockReset().mockRejectedValueOnce(new Error('fetch failed: timeout'));
    await doApproveWork('row-1', approveTap);
    expect(h.postReplyMessage).toHaveBeenCalledTimes(1);
    expect(h.row.status).toBe('sent');
  });

  it('passes the Reply-To address to the extractor (Web3Forms)', async () => {
    h.row.fromAddr = 'notify@web3forms.com';
    h.row.replyTo = 'owner@shop.example';
    await doApproveWork('row-1', approveTap);
    expect(h.extract.mock.calls[0]?.[0]).toMatchObject({ from: 'owner@shop.example' });
  });

  it.each([
    ['approve', () => doApproveWork('row-1', approveTap)],
    ['edit_submit', () => doEditSubmitWork('row-1', editSubmit)],
  ])('%s: the follow-up names the address replied to, not a rejected Reply-To', async (_, run) => {
    h.row.replyTo = 'noreply@forms.example';
    await run();
    expect(h.extract.mock.calls[0]?.[0]).toMatchObject({ from: 'shop@example.com' });
    expect(h.postReplyMessage.mock.calls[0]?.[1]).toContain('shop@example.com');
    expect(h.postReplyMessage.mock.calls[0]?.[1]).not.toContain('noreply');
  });

  it('honours a trimmed FOLLOWUP_DISCORD_CHANNEL_ID and ignores a blank one', async () => {
    process.env.FOLLOWUP_DISCORD_CHANNEL_ID = '  ';
    await doApproveWork('row-1', approveTap);
    expect(h.postReplyMessage.mock.calls[0]?.[0]).toBe('chan-1');

    h.row = freshRow();
    h.postReplyMessage.mockClear();
    process.env.FOLLOWUP_DISCORD_CHANNEL_ID = ' chan-follow ';
    await doApproveWork('row-1', approveTap);
    expect(h.postReplyMessage.mock.calls[0]?.[0]).toBe('chan-follow');
  });
});

describe('recycling form card (REA-5)', () => {
  it('approve: sends to the visitor, threaded to their request, never to the form relay', async () => {
    Object.assign(h.row, {
      brand: 'roi',
      category: 'recycling_request',
      fromAddr: 'notify@web3forms.com',
      replyTo: 'visitor@example.com',
      subject: 'Recycling request from Kyle, Texas',
      messageId: '<form-1@example.com>',
      draftReply: 'Hi Pat,',
    });
    await doApproveWork('row-1', approveTap);
    expect(h.sendReply).toHaveBeenCalledTimes(1);
    expect(h.sendReply.mock.calls[0]?.[0]).toMatchObject({
      to: 'visitor@example.com',
      subject: 'Recycling request from Kyle, Texas',
      inboundMessageId: '<form-1@example.com>',
    });
    expect(h.row.status).toBe('sent');
  });
});
