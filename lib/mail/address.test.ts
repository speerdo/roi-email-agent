// Runs the REAL mailparser through the real fetch path: these cases decide who
// an approved reply goes to, so a library upgrade must not move them silently.

import { describe, it, expect, vi } from 'vitest';
import type { ImapFlow } from 'imapflow';
import { fetchSinceUid } from '../imap.js';
import { replyRecipient } from './recipient.js';
import { UNREADABLE_REPLY_TO } from './address.js';

vi.mock('../env.js', () => ({ getEnv: () => ({}) }));

async function fetchOne(headers: string[]) {
  const source = Buffer.from([...headers, 'Subject: hi', '', 'body', ''].join('\r\n'));
  const client = {
    getMailboxLock: async () => ({ release: () => {} }),
    fetch: async function* () {
      yield { uid: 1, source };
    },
  } as unknown as ImapFlow;
  for await (const msg of fetchSinceUid(client, 'INBOX', 0)) return msg;
  throw new Error('no message');
}

const BOT = '"Notifications" <notify+abc@web3forms.com>';

describe('From / Reply-To reading', () => {
  it.each([
    ['jane@example.com', 'jane@example.com'],
    ['Jane Doe <jane@example.com>', 'jane@example.com'],
    ['Jane @ Shop <jane@example.com>', 'jane@example.com'],
    ['info@shop.example <owner@shop.example>', 'owner@shop.example'],
    ["'jane@example.com' <jane@example.com>", 'jane@example.com'],
    ['=?utf-8?Q?jane@example.com?= <jane@example.com>', 'jane@example.com'],
    ['Jane @ Shop\r\n <jane@example.com>', 'jane@example.com'],
  ])('replies to the real address for %j', async (header, address) => {
    const msg = await fetchOne([`From: ${BOT}`, `Reply-To: ${header}`]);
    expect(msg.replyTo).toBe(address);
    expect(replyRecipient(msg)).toEqual({ to: address, source: 'reply-to' });
  });

  it('keeps the display name when it contains an @', async () => {
    const msg = await fetchOne(['From: Jane @ Shop <jane@example.com>']);
    expect(msg.fromAddr).toBe('jane@example.com');
    expect(msg.fromName).toBe('Jane @ Shop');
  });

  it.each([
    'jane@gmail..com',
    'jane@@example.com',
    'a@one.example b@two.example',
    'Jane <jane@exa mple.com>',
    '"Jane" <jane@example.com> "x" <y@evil.example>',
    '<jane@example.com> <y@evil.example>',
    'Jane (x@one.example <y@evil.example>',
    'mailto:jane@example.com',
    'Jane: Owner <jane@example.com>',
    'email: jane@gmail..com',
  ])('refuses to reply rather than use the form bot for Reply-To %j', async (header) => {
    const msg = await fetchOne([`From: ${BOT}`, `Reply-To: ${header}`]);
    expect(msg.replyTo).toBe(UNREADABLE_REPLY_TO);
    expect(replyRecipient(msg)).toBeNull();
  });

  it.each(['', '<>', 'N/A', 'undisclosed-recipients:;'])('still falls back to From for Reply-To %j', async (header) => {
    const msg = await fetchOne(['From: Jane <jane@example.com>', `Reply-To: ${header}`]);
    expect(replyRecipient(msg)).toEqual({ to: 'jane@example.com', source: 'from' });
  });

  it('gives no reply target for an unreadable From with no Reply-To', async () => {
    const msg = await fetchOne(['From: a@one.example b@two.example']);
    expect(msg.fromAddr).toBe('');
    expect(replyRecipient(msg)).toBeNull();
  });
});
