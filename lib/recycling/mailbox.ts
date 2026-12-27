// lib/recycling/mailbox.ts
//
// What the card step needs from the mailbox. Everything is read-only: every
// folder is opened with EXAMINE and fetched with BODY.PEEK.

import type { ImapFlow } from 'imapflow';
import { simpleParser, type ParsedMail } from 'mailparser';
import { findSentFolder } from '../imap.js';
import { readHeaderAddress } from '../mail/address.js';
import { matchRecyclingRequest } from '../mail/prefilter.js';
import type { BrandProfile } from '../brands/index.js';
import { parseRecyclingForm } from './form.js';
import { htmlToPlain, type DraftFacts, type RequestFacts } from './match.js';

/** Make's subject, typo included ("Conifidence Needs Review"). */
const DRAFT_SUBJECT = /^coni?fidence needs review$/i;

export interface InboxRequest extends RequestFacts {
  text: string;
}

export interface RecyclingMail {
  drafts(since: Date): Promise<DraftFacts[]>;
  requests(since: Date): Promise<InboxRequest[]>;
  /** True when Sent has mail to `address` dated at or after `since`. */
  sentSince(address: string, since: Date): Promise<boolean>;
}

async function findDraftsFolder(client: ImapFlow): Promise<string> {
  const boxes = await client.list();
  const box = boxes.find((b) => b.specialUse === '\\Drafts')
    ?? boxes.find((b) => /^(inbox\.)?drafts$/i.test(b.path));
  if (!box) throw new Error('no Drafts folder');
  return box.path;
}

async function examine<T>(client: ImapFlow, mailbox: string, fn: () => Promise<T>): Promise<T> {
  const lock = await client.getMailboxLock(mailbox, { readOnly: true, acquireTimeout: 15_000 });
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

async function parsedSince(
  client: ImapFlow,
  query: Record<string, unknown>,
): Promise<Array<{ uid: number; internalDate: Date | undefined; mail: ParsedMail }>> {
  const uids = await client.search(query, { uid: true });
  if (!Array.isArray(uids) || uids.length === 0) return [];
  const out = [];
  for await (const raw of client.fetch(uids.join(','), { uid: true, source: true, internalDate: true }, { uid: true })) {
    if (!raw.source) continue;
    try {
      out.push({
        uid: raw.uid,
        internalDate: raw.internalDate instanceof Date ? raw.internalDate : undefined,
        mail: await simpleParser(raw.source),
      });
    } catch (err) {
      console.warn(`[recycling] could not parse uid=${raw.uid}: ${(err as Error).message}`);
    }
  }
  return out;
}

export function imapMail(client: ImapFlow, brand: BrandProfile): RecyclingMail {
  return {
    async drafts(since) {
      const folder = await findDraftsFolder(client);
      const found = await examine(client, folder, () => parsedSince(client, { since }));
      return found.flatMap(({ uid, internalDate, mail }) => {
        const date = internalDate ?? mail.date;
        if (!date || !DRAFT_SUBJECT.test(mail.subject?.trim() ?? '')) return [];
        const text = mail.html ? htmlToPlain(mail.html) : (mail.text ?? '').trim();
        return [{ uid, date, text }];
      });
    },

    async requests(since) {
      const found = await examine(client, 'INBOX', () =>
        parsedSince(client, { since, subject: 'Recycling request from' }));
      return found.flatMap(({ internalDate, mail }) => {
        const from = readHeaderAddress(mail, 'from').address ?? '';
        if (!mail.messageId || !matchRecyclingRequest(mail.subject ?? '', from, brand)) return [];
        const text = mail.text ?? '';
        const { name, city, state } = parseRecyclingForm(text);
        return [{ messageId: mail.messageId.trim(), receivedAt: mail.date ?? internalDate ?? new Date(), name, city, state, text }];
      });
    },

    async sentSince(address, since) {
      const folder = await findSentFolder(client);
      if (!folder) return false;
      return examine(client, folder, async () => {
        // IMAP SINCE is by day; the exact time is checked below.
        const uids = await client.search({ to: address, since }, { uid: true });
        if (!Array.isArray(uids) || uids.length === 0) return false;
        // Drain the fetch before deciding: leaving the loop early can stall
        // the connection, and the whole poll with it.
        const dates: unknown[] = [];
        for await (const m of client.fetch(uids.join(','), { uid: true, internalDate: true }, { uid: true })) {
          dates.push(m.internalDate);
        }
        return dates.some((d) => d instanceof Date && d >= since);
      });
    },
  };
}
