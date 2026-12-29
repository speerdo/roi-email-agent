// REA-11: no email skipped, no card lost. The real poll and Discord handlers
// run against a real Postgres (PGlite, in process) and a stand-in mailbox.
// Discord, Gemini and SMTP are stubbed: nothing leaves the process.

import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { sql } from 'drizzle-orm';
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { emailQueue } from '../db/schema.js';
import { formBody } from '../lib/recycling/testForm.js';
import { resetEnvCache } from '../lib/env.js';
import { resetPrefilterConfig } from '../lib/mail/prefilter.js';
import { newRunSummary } from '../lib/logging.js';
import type { FetchedMessage } from '../lib/imap.js';

interface Mail { uid: number; date: Date; source: string; from: string }

const h = vi.hoisted(() => ({
  db: null as unknown,
  folders: new Map<string, unknown[]>(),
  cache: new Map<string, unknown>(),
  background: [] as Promise<unknown>[],
  postCard: vi.fn(),
  classify: vi.fn(),
  markedSeen: [] as Array<{ folder: string; range: unknown }>,
  interaction: undefined as unknown,
}));

const REPLY = vi.hoisted(() => ({
  category: 'support', should_reply: true, draft_reply: 'Thanks for writing.', reason: 'test',
}));

vi.mock('../lib/db.js', () => ({ getDb: () => h.db }));
vi.mock('@vercel/functions', () => ({
  getCache: () => ({
    get: async (k: string) => h.cache.get(k),
    set: async (k: string, v: unknown) => void h.cache.set(k, v),
  }),
  waitUntil: (p: Promise<unknown>) => void h.background.push(p),
}));
vi.mock('../lib/gemini/index.js', () => ({
  classifyAndDraft: h.classify,
  extractListingRequest: vi.fn(),
}));
vi.mock('../lib/discord/rest.js', async (orig) => ({
  ...(await orig<typeof import('../lib/discord/rest.js')>()),
  postCard: h.postCard,
  postPlainMessage: vi.fn(),
  editCard: vi.fn(),
  deferInteraction: vi.fn(),
}));
vi.mock('../lib/discord/verify.js', async (orig) => ({
  ...(await orig<typeof import('../lib/discord/verify.js')>()),
  verifyInteraction: vi.fn(async () => ({ ok: true, interaction: h.interaction })),
}));
vi.mock('imapflow', () => {
  type Query = { uid?: string; since?: Date; before?: Date; from?: string; to?: string; subject?: string };
  class ImapFlow {
    private open = 'INBOX';
    mailbox = { uidValidity: 7n };
    on() {}
    async connect() {}
    async logout() {}
    close() {}
    private all(folder = this.open) { return (h.folders.get(folder) ?? []) as Mail[]; }
    async list() {
      const use: Record<string, string> = { Junk: '\\Junk', Sent: '\\Sent', Drafts: '\\Drafts' };
      return [...h.folders.keys()].map((path) => ({ path, specialUse: use[path] }));
    }
    async status(folder: string) {
      return { uidNext: Math.max(0, ...this.all(folder).map((m) => m.uid)) + 1, uidValidity: 7n };
    }
    async getMailboxLock(folder: string) {
      this.open = folder;
      return { release: () => {} };
    }
    async search(q: Query) {
      const min = q.uid ? Number(q.uid.split(':')[0]) : 0;
      return this.all()
        .filter((m) => m.uid >= min)
        .filter((m) => !q.since || m.date >= q.since)
        .filter((m) => !q.before || m.date < q.before)
        .filter((m) => !q.from || m.from.includes(q.from))
        .filter(() => !q.to)
        .map((m) => m.uid);
    }
    async *fetch(range: string) {
      const uids = range.split(',').map(Number);
      for (const m of this.all()) {
        if (uids.includes(m.uid)) yield { uid: m.uid, internalDate: m.date, source: Buffer.from(m.source) };
      }
    }
    async messageFlagsAdd(range: unknown) { h.markedSeen.push({ folder: this.open, range }); }
  }
  return { ImapFlow };
});

const env = {
  EMAIL_IMAP_HOST: 'imap.test', EMAIL_IMAP_PORT: '993', EMAIL_SMTP_HOST: 'smtp.test', EMAIL_SMTP_PORT: '465',
  EMAIL_USER: 'hello@roi.test', EMAIL_PASS: 'pw', GEMINI_API_KEY: 'k', GEMINI_MODEL: 'm',
  GEMINI_CLASSIFY_MODEL: 'm', DATABASE_URL: 'postgres://u:p@h/db', CRON_SECRET: 's3cret',
  AUTOMATED_FORM_SUBJECTS: 'Recycling request from', AUTOMATED_FORM_FROM: 'notify@web3forms.com',
  NEWSLETTER_FROM: 'news.example', DMARC_SUBJECTS: 'Report domain:',
  DISCORD_BOT_TOKEN: 't', DISCORD_PUBLIC_KEY: 'k', DISCORD_CHANNEL_ID: 'c', DISCORD_APPLICATION_ID: 'a',
};

const pg = new PGlite();
const db = drizzle(pg);
h.db = db;

const { default: poll } = await import('./poll.js');
const { default: discord } = await import('./discord.js');
const { runBatch, incrementalPolicy } = await import('../lib/poll/runner.js');

const START = new Date('2027-01-10T12:00:00Z');
const minutesLater = (n: number) => vi.setSystemTime(new Date(Date.now() + n * 60_000));

function mail(uid: number, over: {
  from?: string; subject?: string; text?: string; replyTo?: string; date?: Date; messageId?: string;
} = {}): Mail {
  const from = over.from ?? `person${uid}@example.com`;
  const date = over.date ?? new Date(START.getTime() - 3600_000);
  const source = [
    `Message-ID: ${over.messageId ?? `<m${uid}-${from}>`}`,
    `From: ${from}`,
    ...(over.replyTo ? [`Reply-To: ${over.replyTo}`] : []),
    'To: hello@roi.test',
    `Subject: ${over.subject ?? `Question ${uid}`}`,
    `Date: ${date.toUTCString()}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    over.text ?? 'Can you help me?',
  ].join('\r\n');
  return { uid, date, source, from };
}

async function runPoll() {
  const res = {
    body: undefined as unknown,
    status() { return this; },
    json(b: unknown) { this.body = b; return this; },
  };
  await poll({ headers: { authorization: 'Bearer s3cret' }, query: {} } as never, res as never);
  return res.body as { status?: string; errors?: Array<{ stage: string }>; lastUidAfter?: number };
}

const rows = () => db.select().from(emailQueue).orderBy(emailQueue.imapUid);
const rowFor = async (from: string) => (await rows()).find((r) => r.fromAddr === from);
const cursor = async (key = 'roi:INBOX') => {
  const r = await db.execute(sql`select last_uid from email_sync_state where mailbox = ${key}`);
  return (r.rows[0] as { last_uid: number } | undefined)?.last_uid;
};
const cardsFor = (from: string) => h.postCard.mock.calls.filter(([row]) => row.fromAddr === from).length;

/** Make inserts of one sender's mail fail, the way a bad value would. */
async function refuseInserts(from: string, onlyWithSubject = false) {
  await db.execute(sql.raw(`
    create or replace function refuse() returns trigger language plpgsql as $$
    begin
      if NEW.from_addr = '${from}' ${onlyWithSubject ? 'and NEW.subject is not null' : ''} then
        raise exception 'refused';
      end if;
      return NEW;
    end $$`));
  await db.execute(sql`create or replace trigger refuse before insert on email_queue for each row execute function refuse()`);
}
const allowInserts = () => db.execute(sql`drop trigger if exists refuse on email_queue`);

beforeAll(async () => {
  Object.assign(process.env, env);
  resetEnvCache();
  resetPrefilterConfig();
  await migrate(db, { migrationsFolder: 'drizzle' });
}, 30_000);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  await allowInserts();
  await db.execute(sql`truncate email_queue, email_sync_state, alert_state`);
  h.folders.clear();
  for (const f of ['INBOX', 'Drafts', 'Sent', 'Junk']) h.folders.set(f, []);
  h.cache.clear();
  h.background.length = 0;
  h.markedSeen.length = 0;
  h.postCard.mockReset();
  h.classify.mockReset();
  h.classify.mockResolvedValue(REPLY);
  let n = 0;
  h.postCard.mockImplementation(async () => ({ messageId: `card-${++n}`, channelId: 'c' }));
});
afterAll(async () => {
  vi.useRealTimers();
  await pg.close();
});

const inbox = (...m: Mail[]) => h.folders.set('INBOX', m);
const junk = (...m: Mail[]) => h.folders.set('Junk', m);

describe('an email that fails to save', () => {
  it('holds the cursor below it, saves the newer mail, and retries it', async () => {
    inbox(mail(41), mail(42));
    await refuseInserts('person41@example.com');
    const first = await runPoll();
    expect(await rowFor('person42@example.com')).toBeDefined();
    expect((await cursor()) ?? 0).toBeLessThan(41);
    expect(first.errors?.map((e) => e.stage)).toContain('save');

    await allowInserts();
    minutesLater(15);
    await runPoll();
    expect((await rowFor('person41@example.com'))?.status).toBe('pending');
    expect(await cursor()).toBe(42);
    expect(cardsFor('person42@example.com')).toBe(1);
  });

  it('gets a minimal error row after three polls, so it blocks nothing', async () => {
    inbox(mail(41), mail(42));
    await refuseInserts('person41@example.com', true);
    for (let i = 0; i < 2; i++) {
      await runPoll();
      expect(await rowFor('person41@example.com')).toBeUndefined();
      minutesLater(15);
    }
    // The trigger refuses any row with a subject, so only the bare one lands.
    const third = await runPoll();
    const bare = (await rows()).find((r) => r.status === 'error');
    expect(bare).toMatchObject({ imapUid: 41, fromAddr: '(unknown)', messageId: 'no-message-id:41' });
    expect(third.errors?.map((e) => e.stage)).toContain('save-gave-up');
    expect(await cursor()).toBe(42);
  });
});

describe('the minimal row is written once', () => {
  /** The normal insert fails; the 'error' row is accepted. */
  async function refusePending(extra = '') {
    await db.execute(sql.raw(`
      create or replace function refuse() returns trigger language plpgsql as $$
      begin
        if NEW.status <> 'error' ${extra} then
          raise exception 'refused';
        end if;
        return NEW;
      end $$`));
    await db.execute(sql`create or replace trigger refuse before insert on email_queue for each row execute function refuse()`);
  }

  it('when two polls give up on the same email together', async () => {
    inbox(mail(41));
    await refusePending();
    for (let i = 0; i < 2; i++) {
      await runPoll();
      minutesLater(15);
    }
    // Hold both polls in classify until each is there, so neither sees the
    // other's row before trying to write its own.
    let arrived = 0;
    let release = () => {};
    const both = new Promise<void>((resolve) => { release = resolve; });
    h.classify.mockImplementation(async () => {
      if (++arrived === 2) release();
      await both;
      return REPLY;
    });
    await Promise.all([runPoll(), runPoll()]);
    expect(arrived).toBe(2);
    expect((await rows()).map((r) => r.imapUid)).toEqual([41]);
    expect(await cursor()).toBe(41);
  });

  it('when its id is shortened to fit and an earlier email holds the cursor', async () => {
    inbox(mail(40), mail(41, { messageId: `<${'x'.repeat(600)}@example.com>` }));
    // uid 40 is refused whatever we write, so it keeps the cursor back.
    await refusePending('or NEW.imap_uid = 40');
    for (let i = 0; i < 5; i++) {
      await runPoll();
      minutesLater(15);
    }
    expect((await rows()).map((r) => r.imapUid)).toEqual([41]);
  });

  it('under the fallback id when nothing is left of its own', async () => {
    await refusePending();
    const nul: FetchedMessage = {
      uid: 41, messageId: '\u0000\u0000', fromAddr: 'nul@example.com', fromName: undefined, replyTo: undefined,
      subject: 's', text: 't', textSnippet: 't', receivedAt: START, inReplyTo: undefined,
      references: undefined, contentType: undefined, parseError: undefined,
    };
    async function* one() {
      yield nul;
    }
    for (let i = 0; i < 3; i++) {
      await runBatch(one(), {} as never, 'INBOX', incrementalPolicy, newRunSummary('roi:INBOX', 'incremental', 40));
    }
    expect((await rows()).map((r) => r.messageId)).toEqual(['no-message-id:41']);
  });
});

describe('a card that failed to post', () => {
  it('is retried with no new mail, and posted once', async () => {
    inbox(mail(5));
    h.postCard.mockRejectedValueOnce(new Error('discord 500'));
    await runPoll();
    expect((await rowFor('person5@example.com'))?.discordMessageId).toBeNull();

    minutesLater(15);
    await runPoll();
    expect((await rowFor('person5@example.com'))?.discordMessageId).toBe('card-1');

    for (let i = 0; i < 2; i++) {
      minutesLater(15);
      await runPoll();
    }
    expect(cardsFor('person5@example.com')).toBe(2); // the failure, then the one card
    expect((await runPoll()).status).toBe('idle');
  });

  it('is posted once when two polls retry it together', async () => {
    inbox(mail(5));
    h.postCard.mockRejectedValueOnce(new Error('discord 500'));
    await runPoll();
    minutesLater(15);
    await Promise.all([runPoll(), runPoll()]);
    expect(cardsFor('person5@example.com')).toBe(2);
  });
});

describe('a late Reject tap', () => {
  async function tapReject(id: string) {
    h.interaction = { id: 'i', token: 't', type: 3, message: { id: 'card', channel_id: 'c' }, data: { custom_id: `reject:${id}` } };
    const req = {
      method: 'POST',
      headers: {},
      on(event: string, fn: (chunk?: Buffer) => void) {
        if (event === 'data') fn(Buffer.from('{}'));
        if (event === 'end') fn();
        return this;
      },
    };
    const res = { status() { return this; }, json() { return this; } };
    await discord(req as never, res as never);
    await Promise.all(h.background);
  }
  async function add(status: string) {
    const [row] = await db.insert(emailQueue)
      .values({ messageId: status, fromAddr: 'a@example.com', status, imapUid: 3 })
      .returning();
    return row!;
  }

  it.each(['sent', 'sending'])('leaves a %s email alone', async (status) => {
    const row = await add(status);
    await tapReject(row.id);
    expect((await rows())[0]?.status).toBe(status);
    expect(h.markedSeen).toEqual([]);
  });

  it.each(['pending', 'error'])('still rejects a %s one', async (status) => {
    const row = await add(status);
    await tapReject(row.id);
    expect((await rows())[0]?.status).toBe('rejected');
    expect(h.markedSeen).toHaveLength(1);
  });
});

describe('form mail in the Spam folder', () => {
  const request = (uid: number, over: Parameters<typeof mail>[1] = {}) => mail(uid, {
    from: 'notify@web3forms.com',
    subject: 'Recycling request from Toms River, New Jersey',
    text: formBody({ city: 'Toms River', state: 'New Jersey' }),
    replyTo: 'visitor@example.com',
    ...over,
  });

  it('is read, carded once, and kept apart from INBOX UIDs', async () => {
    inbox(mail(900));
    junk(request(3, { date: new Date(START.getTime() - 40 * 86400_000) }));
    await runPoll();

    const row = await rowFor('notify@web3forms.com');
    expect(row).toMatchObject({ status: 'pending', category: 'recycling_request', imapUid: null });
    expect(cardsFor('notify@web3forms.com')).toBe(1);
    expect(await cursor('roi:INBOX')).toBe(900);
    expect(await cursor('roi:Spam')).toBe(3);
    expect(h.markedSeen.filter((m) => m.folder === 'Junk')).toEqual([]);

    minutesLater(15);
    expect((await runPoll()).status).toBe('idle');
  });

  it('wakes an idle poll when it is the only new mail', async () => {
    inbox(mail(900));
    await runPoll();
    minutesLater(15);
    expect((await runPoll()).status).toBe('idle');

    junk(request(3));
    minutesLater(31);
    await runPoll();
    expect(await rowFor('notify@web3forms.com')).toBeDefined();
  });

  it('takes only the form relay, and only the last 60 days', async () => {
    junk(
      mail(1, { from: 'spammer@example.com' }),
      mail(2, { from: 'evil@web3forms.com.example' }),
      request(3, { date: new Date(START.getTime() - 90 * 86400_000) }),
    );
    await runPoll();
    expect(await rows()).toEqual([]);
    expect(h.postCard).not.toHaveBeenCalled();
  });

  it('applies the form spam rules', async () => {
    junk(request(3, { text: formBody({ form_elapsed_ms: '' }) }));
    await runPoll();
    expect(await rowFor('notify@web3forms.com')).toMatchObject({ status: 'skipped', skipReason: 'recycling_form_spam' });
    expect(h.postCard).not.toHaveBeenCalled();
  });
});
