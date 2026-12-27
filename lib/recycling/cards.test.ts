import { describe, it, expect, beforeEach } from 'vitest';
import type { EmailQueueRow } from '../../db/schema.js';
import { ROI_BRAND } from '../brands/roi.js';
import { runRecyclingCards, type RecyclingDeps } from './cards.js';
import { parseRecyclingForm } from './form.js';
import type { DraftFacts } from './match.js';
import type { InboxRequest } from './mailbox.js';
import type { RecyclingStore } from './store.js';
import { formBody } from './testForm.js';

process.env.EMAIL_USER = 'hello@recycleoldtech.com';

const T0 = Date.parse('2026-12-28T13:00:00Z');
const min = (m: number) => new Date(T0 + m * 60_000);

let rows: EmailQueueRow[];
let inbox: InboxRequest[];
let drafts: DraftFacts[];
let sent: string[];
let posted: EmailQueueRow[];
let errors: string[];
let now: Date;
let postError: Error | null;
let draftsError: Error | null;
let requestsError: Error | null;
let sentError: string | null;

const store: RecyclingStore = {
  legacyRows: async (_b, since) =>
    rows.filter((r) => r.status === 'skipped' && r.skipReason === 'recycling_form_make_handled' && r.receivedAt! >= since)
      .map((r) => ({ ...r })),
  openRows: async () =>
    rows.filter((r) => r.status === 'awaiting_draft' || (r.status === 'pending' && !r.discordMessageId))
      .map((r) => ({ ...r })),
  transition: async (id, from, patch) => {
    const r = rows.find((x) => x.id === id);
    if (!r || r.status !== from.status) return false;
    if (from.noCard && r.discordMessageId) return false;
    if (from.updatedBefore && !(r.updatedAt < from.updatedBefore)) return false;
    Object.assign(r, patch, { updatedAt: now });
    return true;
  },
};

const deps = (): RecyclingDeps => ({
  store,
  now,
  mail: {
    drafts: async () => {
      if (draftsError) throw draftsError;
      return drafts;
    },
    requests: async () => {
      if (requestsError) throw requestsError;
      return inbox;
    },
    sentSince: async (to) => {
      if (to === sentError) throw new Error('Sent lookup failed');
      return sent.includes(to);
    },
  },
  post: async (row) => {
    if (postError) throw postError;
    posted.push(structuredClone(row));
    return `card-${posted.length}`;
  },
  onError: (stage, message) => errors.push(`${stage}: ${message}`),
});

const run = () => runRecyclingCards(ROI_BRAND, deps());

function addRequest(id: string, name: string, city: string, m: number, over: Partial<EmailQueueRow> = {}): EmailQueueRow {
  const text = formBody({ name, city });
  const row = {
    id: `row-${id}`, brand: 'roi', messageId: `<${id}@x>`, imapUid: rows.length + 1,
    fromAddr: 'notify@web3forms.com', fromName: 'Notifications', replyTo: `${id}@example.com`,
    subject: `Recycling request from ${city}, Texas`, bodySnippet: '', category: 'recycling_request',
    shouldReply: true, draftReply: null, status: 'awaiting_draft', skipReason: null, discordMessageId: null,
    inReplyTo: null, emailReferences: null, errorDetail: null, locationHint: parseRecyclingForm(text),
    resolvedCityUrl: null, routingLabel: null, receivedAt: min(m), createdAt: min(m), updatedAt: min(m), ...over,
  } as EmailQueueRow;
  rows.push(row);
  inbox.push({ messageId: row.messageId, receivedAt: min(m), name, city, state: 'Texas', text });
  return row;
}

const addDraft = (uid: number, first: string, town: string, m: number) =>
  drafts.push({ uid, date: min(m), text: `Hi ${first},\n\nOptions in ${town}, TX 78640.\n\nBest,\nAdam` });

beforeEach(() => {
  rows = []; inbox = []; drafts = []; sent = []; posted = []; errors = [];
  now = min(1); postError = null; draftsError = null; requestsError = null; sentError = null;
});

describe('runRecyclingCards', () => {
  it('waits when the poll beats the draft, then cards it with the draft', async () => {
    const row = addRequest('pat', 'Pat Example', 'Kyle', 0);
    expect(await run()).toEqual({ waiting: 1 });
    expect(posted).toHaveLength(0);
    expect(row.status).toBe('awaiting_draft');

    addDraft(1, 'Pat', 'Kyle', 2);
    now = min(16);
    expect(await run()).toEqual({ waiting: 0 });
    expect(posted).toHaveLength(1);
    expect(posted[0]?.draftReply).toBe('Hi Pat,\n\nOptions in Kyle, TX 78640.');
    expect(row).toMatchObject({ status: 'pending', discordMessageId: 'card-1' });
  });

  it('gives two close requests their own drafts', async () => {
    addRequest('pat', 'Pat Example', 'Kyle', 0);
    addRequest('lee', 'Lee Example', 'Buda', 0.5);
    addDraft(2, 'Lee', 'Buda', 0.7);
    addDraft(1, 'Pat', 'Kyle', 0.8);
    await run();
    expect(posted.map((r) => [r.id, r.draftReply?.split('\n')[0]])).toEqual([['row-pat', 'Hi Pat,'], ['row-lee', 'Hi Lee,']]);
  });

  it('posts one card when two polls overlap', async () => {
    addRequest('pat', 'Pat Example', 'Kyle', 0);
    addDraft(1, 'Pat', 'Kyle', 0.2);
    await Promise.all([run(), run()]);
    await run();
    expect(posted).toHaveLength(1);
  });

  it('retries after a Discord failure without losing the request', async () => {
    const row = addRequest('pat', 'Pat Example', 'Kyle', 0);
    addDraft(1, 'Pat', 'Kyle', 0.2);
    postError = new Error('discord 503');
    expect(await run()).toEqual({ waiting: 1 });
    expect(row.status).toBe('awaiting_draft');
    expect(errors[0]).toContain('discord 503');

    postError = null;
    expect(await run()).toEqual({ waiting: 0 });
    expect(posted).toHaveLength(1);
  });

  it('reposts a row abandoned between the claim and the card, but not a fresh one', async () => {
    const row = addRequest('pat', 'Pat Example', 'Kyle', 0, { status: 'pending', draftReply: 'Hi' });
    now = min(5);
    expect(await run()).toEqual({ waiting: 1 });
    expect(posted).toHaveLength(0);
    now = min(15);
    await run();
    await run();
    expect(posted).toHaveLength(1);
    expect(row.discordMessageId).toBe('card-1');
  });

  it.each(['pending', 'sending', 'sent', 'rejected'])('never cards a row again once it has a card (%s)', async (status) => {
    addRequest('pat', 'Pat Example', 'Kyle', 0, { status, discordMessageId: 'card-0' });
    now = min(120);
    await run();
    expect(posted).toHaveLength(0);
  });

  it('cards without a draft after 30 minutes, with the reason recorded', async () => {
    const row = addRequest('pat', 'Pat Example', 'Kyle', 0);
    now = min(29);
    await run();
    expect(posted).toHaveLength(0);
    now = min(31);
    await run();
    expect(posted[0]?.draftReply).toBeNull();
    expect(row.locationHint).toMatchObject({ draft: 'missing', answered: false });
  });

  it('shows no draft when the match is uncertain', async () => {
    addRequest('pat1', 'Pat Example', 'Kyle', 0);
    addRequest('pat2', 'Pat Example', 'Kyle', 1);
    addDraft(1, 'Pat', 'Kyle', 1.2);
    now = min(2);
    await run();
    expect(posted).toHaveLength(2);
    for (const r of posted) {
      expect(r.draftReply).toBeNull();
      expect(r.locationHint).toMatchObject({ draft: 'uncertain' });
    }
  });

  it('never matches when the Drafts folder cannot be read', async () => {
    addRequest('pat', 'Pat Example', 'Kyle', 0);
    addDraft(1, 'Pat', 'Kyle', 0.2);
    draftsError = new Error('no Drafts folder');
    await run();
    expect(posted).toHaveLength(0);
    now = min(31);
    await run();
    expect(posted[0]?.locationHint).toMatchObject({ draft: 'unavailable' });
  });

  it('never matches when the rival requests cannot be read', async () => {
    addRequest('pat', 'Pat Example', 'Kyle', 0);
    addDraft(1, 'Pat', 'Kyle', 0.2);
    requestsError = new Error('INBOX search failed');
    await run();
    expect(posted).toHaveLength(0);
    now = min(31);
    await run();
    expect(posted[0]?.draftReply).toBeNull();
    expect(posted[0]?.locationHint).toMatchObject({ draft: 'unavailable' });
  });

  it('calls a stray draft uncertain, not missing, and only at 30 minutes', async () => {
    addRequest('pat', 'Pat Example', 'Kyle', 0);
    drafts.push({ uid: 1, date: min(0.2), text: 'Hi there,\n\nOptions in Kyle, TX 78640.' });
    now = min(29);
    await run();
    expect(posted).toHaveLength(0);
    now = min(31);
    await run();
    expect(posted[0]?.draftReply).toBeNull();
    expect(posted[0]?.locationHint).toMatchObject({ draft: 'uncertain' });
  });

  it('warns when Sent already has mail to the visitor', async () => {
    addRequest('pat', 'Pat Example', 'Kyle', 0);
    addDraft(1, 'Pat', 'Kyle', 0.2);
    sent = ['pat@example.com'];
    await run();
    expect(posted[0]?.locationHint).toMatchObject({ answered: true });
  });
});

describe('requests the old code skipped', () => {
  const legacy = { status: 'skipped', skipReason: 'recycling_form_make_handled', locationHint: null, shouldReply: false } as const;
  const afterCutoff = (id: string, name: string, over: Partial<EmailQueueRow> = {}) =>
    addRequest(id, name, 'Kyle', 0, { ...legacy, ...over });

  it('cards the unanswered ones and leaves older and answered ones alone', async () => {
    const fresh = afterCutoff('pat', 'Pat Example');
    const answered = afterCutoff('lee', 'Lee Example');
    const old = afterCutoff('old', 'Old Example', { receivedAt: new Date('2026-12-27T16:14:00Z') });
    sent = ['lee@example.com'];
    addDraft(1, 'Pat', 'Kyle', 0.2);
    now = min(60);
    await run();
    expect(posted.map((r) => r.id)).toEqual(['row-pat']);
    expect(fresh.draftReply).toContain('Hi Pat');
    expect(fresh.shouldReply).toBe(true);
    expect(answered).toMatchObject({ status: 'skipped', skipReason: 'recycling_form_answered' });
    expect(old).toMatchObject({ status: 'skipped', skipReason: 'recycling_form_make_handled' });
  });

  it('leaves a row whose Sent lookup fails for later, and still cards the others', async () => {
    const stuck = afterCutoff('lee', 'Lee Example');
    addRequest('pat', 'Pat Example', 'Kyle', 0);
    addDraft(1, 'Pat', 'Kyle', 0.2);
    sentError = 'lee@example.com';
    expect(await run()).toEqual({ waiting: 1 });
    expect(posted.map((r) => r.id)).toEqual(['row-pat']);
    expect(stuck).toMatchObject({ status: 'skipped', skipReason: 'recycling_form_make_handled' });
    expect(errors).toEqual(['recycling-legacy: uid=1: Sent lookup failed']);

    sentError = null;
    now = min(60);
    await run();
    expect(posted.map((r) => r.id)).toEqual(['row-pat', 'row-lee']);
  });

  it('counts a left-over row as waiting even with nothing else open', async () => {
    afterCutoff('lee', 'Lee Example');
    sentError = 'lee@example.com';
    expect(await run()).toEqual({ waiting: 1 });
  });

  it('still cards open rows when the whole legacy step fails', async () => {
    afterCutoff('lee', 'Lee Example');
    addRequest('pat', 'Pat Example', 'Kyle', 0);
    requestsError = new Error('INBOX search failed');
    now = min(31);
    expect(await run()).toEqual({ waiting: 1 });
    expect(posted.map((r) => r.id)).toEqual(['row-pat']);
    expect(errors[0]).toBe('recycling-legacy: INBOX search failed');
  });

  it('records spam among them without a card', async () => {
    const spam = afterCutoff('bot', 'Bot');
    inbox[0]!.text = formBody({ message: 'http://spam.example' });
    now = min(60);
    await run();
    expect(posted).toHaveLength(0);
    expect(spam.skipReason).toBe('recycling_form_spam');
  });
});
