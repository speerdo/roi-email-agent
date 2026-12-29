// An idle poll (nothing above the cached cursor) must not touch Neon.
// Anything uncertain must fall through to the full, DB-backed path.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  cursor: null as unknown,
  status: { uidNext: 101, uidValidity: 7 } as { uidNext: number; uidValidity: number } | Error,
  getDb: vi.fn(),
  loadSyncState: vi.fn(),
  withImap: vi.fn(),
  writeCursor: vi.fn(),
  runRecyclingCards: vi.fn(),
  runBatch: vi.fn(),
}));

vi.mock('../lib/recycling/cards.js', () => ({ runRecyclingCards: h.runRecyclingCards }));
vi.mock('../lib/poll/spam.js', () => ({ pollSpamFolder: vi.fn(async () => 0) }));
vi.mock('../lib/poll/cardRetry.js', () => ({ retryCards: vi.fn(async () => ({ waiting: 0 })), saveCardId: vi.fn() }));
vi.mock('../lib/discord/rest.js', () => ({ postCard: vi.fn(), postPlainMessage: vi.fn() }));

vi.mock('../lib/env.js', () => ({ getEnv: () => ({ CRON_SECRET: 's3cret' }) }));
vi.mock('../lib/db.js', () => ({ getDb: h.getDb }));
vi.mock('../lib/brands/env.js', () => ({
  getBrandEnv: () => ({ emailUser: 'u', emailPass: 'p', discordChannelId: 'c' }),
}));
vi.mock('../lib/imap.js', () => ({
  fetchSinceUid: vi.fn(),
  markSeenBatch: vi.fn(),
  withImap: h.withImap,
}));
vi.mock('../lib/poll/cursor.js', async (orig) => ({
  ...(await orig<typeof import('../lib/poll/cursor.js')>()),
  readCursor: vi.fn(async () => h.cursor),
  writeCursor: h.writeCursor,
  fetchMailboxStatus: vi.fn(async () => {
    if (h.status instanceof Error) throw h.status;
    return h.status;
  }),
}));
vi.mock('../lib/poll/runner.js', async () => {
  const logging = await import('../lib/logging.js');
  return {
    incrementalPolicy: {},
    loadSyncState: h.loadSyncState,
    saveSyncState: vi.fn(),
    runBatch: h.runBatch,
    newRunSummary: logging.newRunSummary,
    finish: logging.finish,
  };
});
vi.mock('../lib/alerts.js', async (orig) => ({
  ...(await orig<typeof import('../lib/alerts.js')>()),
  loadAlertState: vi.fn(async () => {
    h.getDb();
    return null;
  }),
  saveAlertState: vi.fn(),
  clearAlertState: vi.fn(),
}));

import handler from './poll.js';

function call(query: Record<string, string> = {}) {
  const res = {
    code: 0,
    body: undefined as unknown,
    status(c: number) { this.code = c; return this; },
    json(b: unknown) { this.body = b; return this; },
  };
  const req = { headers: { authorization: 'Bearer s3cret' }, query };
  return handler(req as never, res as never).then(() => res);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.cursor = { lastUid: 100, uidValidity: 7, alertActive: false };
  h.status = { uidNext: 101, uidValidity: 7 };
  h.loadSyncState.mockResolvedValue({ lastUid: 100, existed: true });
  h.withImap.mockResolvedValue(undefined);
  h.runBatch.mockResolvedValue({ seenUids: [] });
  h.runRecyclingCards.mockResolvedValue({ waiting: 0 });
});

/** Let the full path run its mailbox callback against a stand-in connection. */
function openMailbox() {
  h.status = { uidNext: 102, uidValidity: 7 };
  const client = {
    getMailboxLock: async () => ({ release: () => {} }),
    mailbox: { uidValidity: 7n },
    search: async () => [],
  };
  h.withImap.mockImplementation(async (fn: (c: unknown) => unknown) => fn(client));
}

const cardsWaiting = () => h.writeCursor.mock.calls.at(-1)?.[1].cardsWaiting;

describe('recycling cards and the idle shortcut (REA-5)', () => {
  it('takes the full path while a row waits for its card', async () => {
    h.cursor = { lastUid: 100, uidValidity: 7, alertActive: false, cardsWaiting: true };
    await call();
    expect(h.loadSyncState).toHaveBeenCalled();
  });

  it('remembers that a row is still waiting, and that none is', async () => {
    openMailbox();
    h.runRecyclingCards.mockResolvedValue({ waiting: 1 });
    await call();
    expect(cardsWaiting()).toBe(true);

    h.runRecyclingCards.mockResolvedValue({ waiting: 0 });
    await call();
    expect(cardsWaiting()).toBe(false);
  });

  it('assumes rows are waiting when the card step fails', async () => {
    openMailbox();
    h.runRecyclingCards.mockRejectedValue(new Error('neon down'));
    await call();
    expect(cardsWaiting()).toBe(true);
  });

  it('assumes rows are waiting when the run fails before the card step', async () => {
    openMailbox();
    h.runBatch.mockRejectedValue(new Error('imap dropped'));
    await call();
    expect(h.runRecyclingCards).not.toHaveBeenCalled();
    expect(cardsWaiting()).toBe(true);
  });

  it('leaves the other brands out of it', async () => {
    openMailbox();
    await call({ brand: 'ebikelocal' });
    expect(h.runRecyclingCards).not.toHaveBeenCalled();
    expect(cardsWaiting()).toBe(false);
  });
});

describe('poll idle shortcut', () => {
  it('no new mail → 200 idle and zero DB access', async () => {
    const res = await call();
    expect(res.code).toBe(200);
    expect(res.body).toMatchObject({ status: 'idle' });
    expect(h.loadSyncState).not.toHaveBeenCalled();
    expect(h.getDb).not.toHaveBeenCalled();
    expect(h.withImap).not.toHaveBeenCalled();
  });

  it('new UID above the cursor → full path', async () => {
    h.status = { uidNext: 102, uidValidity: 7 };
    await call();
    expect(h.loadSyncState).toHaveBeenCalled();
  });

  it('UIDVALIDITY changed → full path', async () => {
    h.status = { uidNext: 101, uidValidity: 8 };
    await call();
    expect(h.loadSyncState).toHaveBeenCalled();
  });

  it('open alert → full path so recovery can be announced', async () => {
    h.cursor = { lastUid: 100, uidValidity: 7, alertActive: true };
    await call();
    expect(h.loadSyncState).toHaveBeenCalled();
  });

  it('cache miss → full path', async () => {
    h.cursor = null;
    await call();
    expect(h.loadSyncState).toHaveBeenCalled();
  });

  it('STATUS failure → full path', async () => {
    h.status = new Error('imap down');
    await call();
    expect(h.loadSyncState).toHaveBeenCalled();
  });

  it('IMAP connect failure → cached cursor marked alertActive so the next tick announces recovery', async () => {
    h.status = new Error('imap down');
    h.withImap.mockRejectedValue(new Error('imap connect failed after 3 attempts: Command failed'));
    await call();
    expect(h.writeCursor).toHaveBeenCalledWith(expect.any(String), {
      lastUid: 100,
      uidValidity: 7,
      alertActive: true,
    });
  });
});
