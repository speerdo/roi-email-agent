import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  StateFileError,
  appendUrlPasswords,
  assignKeys,
  buildReport,
  collectInboxScan,
  emptyState,
  errorMessage,
  exitCodeForReport,
  extractBounceReason,
  extractFailedAddress,
  fallbackMessageId,
  formatReportJson,
  formatReportText,
  imapSearchSince,
  isHandledKey,
  isNoReplyOrSocial,
  isSocialSenderDomain,
  loadStateFile,
  markHandled,
  markHandledInFile,
  maskEmails,
  maskLoginCodes,
  maskText,
  nextStateAfterScan,
  parseSinceArg,
  redactSecrets,
  resolveSince,
  sanitizeErrorText,
  stripLinkQueries,
  toDate,
  writeStateAtomic,
  mailboxCredentials,
  scanSecrets,
  type BuildReportInput,
  type InboxScanState,
  type MailboxHeader,
  type QueueRow,
  type ScanReport,
  type ShopClaimRow,
} from './inboxScan.js';
import { listBrands } from './brands/index.js';

const NOW = new Date('2026-12-27T12:00:00.000Z');
const SINCE = new Date('2026-12-20T00:00:00.000Z');

function row(partial: Partial<QueueRow> & { id: string }): QueueRow {
  return {
    brand: 'roi',
    messageId: `<${partial.id}@example.com>`,
    fromAddr: 'pat@example.com',
    fromName: 'Pat Example',
    replyTo: null,
    subject: 'Hello there',
    bodySnippet: 'A made-up body on example.com.',
    category: 'support',
    shouldReply: true,
    draftReply: null,
    status: 'pending',
    skipReason: null,
    errorDetail: null,
    receivedAt: '2026-12-22T10:00:00.000Z',
    createdAt: '2026-12-22T10:00:00.000Z',
    updatedAt: '2026-12-22T10:00:00.000Z',
    ...partial,
  };
}

function header(partial: Partial<MailboxHeader> & { uid: number }): MailboxHeader {
  return {
    brand: 'roi',
    folder: 'INBOX',
    messageId: `<msg-${partial.uid}@example.com>`,
    fromName: 'Header Sender',
    fromAddr: 'sender@example.com',
    subject: `Header subject ${partial.uid}`,
    receivedAt: '2026-12-23T09:00:00.000Z',
    ...partial,
  };
}

function claim(partial: Partial<ShopClaimRow> & { id: string }): ShopClaimRow {
  return {
    shop_id: '11111111-1111-4111-8111-111111111111',
    claimant_role: 'owner',
    message: 'Please update our hours.',
    status: 'pending',
    submitted_at: '2026-12-23T09:00:00.000Z',
    ...partial,
  };
}

function reportWith(overrides: Partial<BuildReportInput> = {}): ScanReport {
  return buildReport({
    now: NOW,
    since: SINCE,
    queueRows: [],
    mailboxHeaders: [],
    claims: null,
    state: emptyState(),
    failures: [],
    ...overrides,
  });
}

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-scan-test-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Masking --------------------------------------------------------------

describe('masking', () => {
  it('masks email addresses, including inside bodies and links', () => {
    expect(maskEmails('jane.doe@example.com')).toBe('ja***@example.com');
    expect(maskEmails('a@example.com')).toBe('a***@example.com');
    expect(maskEmails('Write to <pat@example.com> or www.example.com')).toBe(
      'Write to <pa***@example.com> or www.example.com',
    );
    expect(maskEmails('https://example.com/u/jane.doe@example.com')).toBe(
      'https://example.com/u/ja***@example.com',
    );
  });

  it('masks long addresses (long local parts and long domain labels)', () => {
    const longLocal = `${'y'.repeat(70)}@example.com`;
    expect(maskText(longLocal)).toBe('yy***@example.com');
    expect(maskText(`${'y'.repeat(70)}%40example.com`)).toBe('yy***@example.com');
    const longLabel = `jane@${'d'.repeat(70)}.example.com`;
    expect(maskText(longLabel)).toBe(`ja***@${'d'.repeat(70)}.example.com`);
    const encodedLongLabel = `jane%40${'d'.repeat(70)}.example.com`;
    expect(maskText(encodedLongLabel)).toBe(`ja***@${'d'.repeat(70)}.example.com`);
    expect(maskText(`https://x.example.com/u/${'y'.repeat(70)}%40example.com/reset`)).toBe(
      'https://x.example.com/u/yy***@example.com/reset',
    );
    expect(extractFailedAddress(`Final-Recipient: rfc822; ${longLocal}`)).toBe(longLocal);
    expect(extractFailedAddress(`X-Failed-Recipients: <${longLocal}>`)).toBe(longLocal);
    expect(extractFailedAddress(longLocal)).toBe(longLocal);
    expect(extractFailedAddress(`mailto:${longLabel}`)).toBe(longLabel);
  });

  it('drops query strings from links but keeps the link itself', () => {
    expect(stripLinkQueries('See https://example.com/reset?token=abc123&email=x now.')).toBe(
      'See https://example.com/reset now.',
    );
    expect(stripLinkQueries('www.example.com/page?a=1 and https://example.com/plain')).toBe(
      'www.example.com/page and https://example.com/plain',
    );
    expect(stripLinkQueries('mailto:pat@example.com?subject=hi')).toBe('mailto:pat@example.com');
  });

  it('replaces login codes with <code>', () => {
    expect(maskLoginCodes('Your login code is 482913.')).toBe('Your login code is <code>.');
    expect(maskLoginCodes('Verification code: ABC-1234')).toBe('Verification code: <code>');
    expect(maskLoginCodes('Enter 482 913 to sign in.')).toBe('Enter <code> to sign in.');
    expect(maskLoginCodes('Use code 482913 to continue.')).toBe('Use code <code> to continue.');
    expect(maskLoginCodes('OTP: 7788')).toBe('OTP: <code>');
    expect(maskLoginCodes('Your login code is G-482913.')).toBe('Your login code is <code>.');
  });

  it('keeps phone numbers, street addresses and ZIP codes readable', () => {
    const text =
      'Call (941) 555-0123 or visit 123 Main St, Springfield, IL 62704. ZIP code: 62704, postal code 94103, area code 941.';
    const masked = maskText(text);
    expect(masked).toBe(text);
    expect(maskLoginCodes('ZIP code: 62704')).toBe('ZIP code: 62704');
    expect(maskLoginCodes('postal code 94103')).toBe('postal code 94103');
  });

  it('does not treat bare verbs as code context, and handles code-first order', () => {
    const cases: Array<[string, string]> = [
      ['Please verify 217-555-0142 is our phone', 'Please verify 217-555-0142 is our phone'],
      ['Can you verify 123 Main St is right', 'Can you verify 123 Main St is right'],
      ['To confirm access 24 hours a day', 'To confirm access 24 hours a day'],
      ['482913 is your login code', '<code> is your login code'],
      ['G-482913 is your Google verification code', '<code> is your Google verification code'],
    ];
    for (const [input, expected] of cases) {
      expect(maskText(input)).toBe(expected);
    }
    // "is your ZIP code" is still a ZIP code, not a login code.
    expect(maskText('62704 is your ZIP code')).toBe('62704 is your ZIP code');
    expect(maskText('Reset code: 482913')).toBe('Reset code: <code>');
  });

  it('masks decorated code separators and punctuation around the code', () => {
    const cases: Array<[string, string]> = [
      ['Your code is: 482913', 'Your code is: <code>'],
      ['Your verification code is : 482913', 'Your verification code is : <code>'],
      ['Your code is - 482913', 'Your code is - <code>'],
      ['code = 482913', 'code = <code>'],
      ['code (482913)', 'code (<code>)'],
      ['Your code is **482913**', 'Your code is **<code>**'],
    ];
    for (const [input, expected] of cases) {
      expect(maskText(input)).toBe(expected);
    }
  });

  it('masks codes up to 10 characters and does not split longer numbers', () => {
    expect(maskText('1234567890 is your login code')).toBe('<code> is your login code');
    expect(maskText('your code is 123456789')).toBe('your code is <code>');
    expect(maskText('your code is 1234567890')).toBe('your code is <code>');
    // When the text calls it a code, hiding a long number is the safer mistake.
    expect(maskText('12345678901 is your login code')).toBe('<code> is your login code');
    // The phone/address/ZIP cases still survive.
    expect(maskText('Please verify 217-555-0142 is our phone')).toBe(
      'Please verify 217-555-0142 is our phone',
    );
    expect(maskText('123 Main St, Springfield, IL 62704')).toBe(
      '123 Main St, Springfield, IL 62704',
    );
  });

  it('masks the whole code in a generated grid of nouns, separators and contexts', () => {
    const codes = [
      '4821', '482913', '12345678', '123456789', '1234567890', '482 913', '482-913',
      'AB12CD', 'ABC-1234', 'G-482913', 'ABCD-123456', 'ABC123-4567', '12345-67890',
      'ABC 1234', 'A1B2-C3D4',
    ];
    const nouns = [
      'code', 'PIN', 'passcode', 'OTP', 'login code', 'sign-in code',
      'verification code', 'security code', 'one-time passcode', 'reset code',
      'access code', 'confirmation number', '2FA code',
    ];
    const seps = [
      ' ', ': ', ' is ', ' is: ', ' : ', ' - ', ' -', ': #', ' = ', ' (', ' **',
      '-', '  ', ' are ', '\n\n', ':\n',
    ];
    const wrappers: Array<[string, string]> = [
      ['Your ', ''],
      ['Your ', '. Do not share it'],
      ['', ' to sign in'],
      ['Use ', ', then continue'],
    ];
    const leaks: string[] = [];
    for (const code of codes) {
      for (const noun of nouns) {
        for (const sep of seps) {
          for (const [before, after] of wrappers) {
            const text = `${before}${noun}${sep}${code}${after}`;
            const masked = maskText(text);
            const parts = code.split(/[ -]/).filter((part) => /\d{3}/.test(part));
            if (parts.some((part) => masked.includes(part))) {
              leaks.push(`${JSON.stringify(text)} => ${JSON.stringify(masked)}`);
            }
          }
        }
      }
    }
    for (const code of codes) {
      for (const noun of ['login code', 'verification code', 'Google verification code', 'PIN', 'one-time passcode']) {
        for (const possessive of ['your', 'the']) {
          const text = `${code} is ${possessive} ${noun}`;
          const masked = maskText(text);
          if (/\d{3}/.test(masked.replace('2FA', ''))) {
            leaks.push(`${text} => ${masked}`);
          }
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it('keeps phones, addresses, ZIP codes and shop or promo codes unchanged', () => {
    const keep = [
      'Please verify 217-555-0142 is our phone',
      'Call (217) 555-0142',
      'Phone: 217-555-0142',
      '2175550142',
      '217.555.0142',
      'Can you verify 123 Main St is right',
      'To confirm access 24 hours a day',
      'ZIP code 62704',
      'ZIP code: 62704',
      'postal code 62704-1234',
      'area code 217',
      'area code (217) 555-0142',
      '62704 is your ZIP code',
      'Springfield, IL 62704',
      'promo code SAVE20',
      'store code 1234',
      'We reset 2026 hours',
      'security 555 0142',
      '2414 NW 20th St, Miami, FL 33142',
      'Hours Mon-Fri 9-5',
      'Suite 200',
      'barcode 12345',
    ];
    for (const text of keep) {
      expect(maskText(text)).toBe(text);
    }
  });

  it('masks the masking probe examples without leaking tails', () => {
    const cases: Array<[string, string]> = [
      ['code-482913', 'code-<code>'],
      ['PIN-1234', 'PIN-<code>'],
      ['Your code is -482913', 'Your code is -<code>'],
      ['Your code is 12345-67890', 'Your code is <code>'],
      ['Your code is 217-555-0142', 'Your code is <code>'],
      ['Your code is 12345678901', 'Your code is <code>'],
      ['code: #4821', 'code: #<code>'],
      ['Verification code: ABCD-123456', 'Verification code: <code>'],
      ['Your code is ABC123-4567', 'Your code is <code>'],
    ];
    for (const [input, expected] of cases) {
      expect(maskText(input)).toBe(expected);
    }
    expect(maskText(`x https://example.com/reset?sig=${'a'.repeat(4500)}`)).toBe(
      'x https://example.com/reset',
    );
    expect(maskText(`token=${'z'.repeat(700)}`)).toBe('[redacted]');
    expect(maskText('https://:secret@example.com/path')).toBe('[redacted]');
    expect(maskText(`https://user:${'p'.repeat(200)}@example.com/path`)).toBe('[redacted]');
    expect(maskText('https://example.com/u/12:jane@example.com')).toBe(
      'https://example.com/u/12:ja***@example.com',
    );
    expect(maskText(`postgres://u:p@h/${'q'.repeat(5000)}`)).toBe('[redacted]');
  });

  it("keeps Keel's hostile masking inputs under 250 ms each", () => {
    const units = [
      'code ', 'code', 'code-', 'code is ', 'code is : * ', 'a', '1', '1a-', 'a-',
      'a@', '%40', '%40a.', 'http://a:', 'http://a', 'http://:', 'https://',
      '1 is your a b c ', ':', '<', 'mailto:', 'Final-Recipient: ', 'token=',
      'pass : ', 'use 1 ', '482 913 ', 'is 123 ', 'www.', '?',
    ];
    for (const unit of units) {
      const full = unit.repeat(Math.ceil(50000 / unit.length));
      for (const input of [full, full.slice(0, 7990), `${full.slice(0, 7990)}!`]) {
        const started = performance.now();
        maskText(input);
        extractFailedAddress(input);
        expect(performance.now() - started).toBeLessThan(250);
      }
    }
  });

  it('only redacts URL logins before the first slash of the host part', () => {
    expect(redactSecrets('https://example.com/u/12:jane@example.com')).toBe(
      'https://example.com/u/12:jane@example.com',
    );
    expect(maskText('https://example.com/u/12:jane@example.com')).toBe(
      'https://example.com/u/12:ja***@example.com',
    );
    expect(redactSecrets('https://user:pass@example.com/path')).toBe('[redacted]');
  });

  it('collapses whitespace and caps maskText at 8,000 chars on a word boundary', () => {
    expect(maskText('a\n\n b\tc')).toBe('a b c');
    expect(maskText('a'.repeat(9000))).toBe('[text too long]');
    const capped = maskText('word '.repeat(2000));
    expect(capped.length).toBeLessThanOrEqual(8000);
    expect(capped.endsWith('word')).toBe(true);
    // Never leaves half an address at the end: cut back to the space before it.
    const cut = maskText(`${'x '.repeat(3999)}jane.doe@example.com`);
    expect(cut.length).toBeLessThan(8000);
    expect(cut).not.toContain('ja***');
  });

  it('does not backtrack on hostile text (each case under 250 ms)', () => {
    const inputs = [
      `code${' '.repeat(5000)}!`,
      'a'.repeat(50000),
      ':'.repeat(50000),
      '1a-'.repeat(20000),
    ];
    for (const input of inputs) {
      const started = performance.now();
      maskText(input);
      maskLoginCodes(input);
      maskEmails(input);
      redactSecrets(input);
      extractFailedAddress(input);
      extractBounceReason(input);
      expect(performance.now() - started).toBeLessThan(250);
    }
  });

  it('caps bounce extraction input while keeping line breaks', () => {
    const text = `garbage\n${'x'.repeat(9000)}\nFinal-Recipient: rfc822; late@example.com`;
    expect(extractFailedAddress(text)).toBeNull();
    expect(extractBounceReason('Diagnostic-Code: smtp; 550 no\n' + 'x'.repeat(9000))).toBe(
      'smtp; 550 no',
    );
  });

  it('masks URL-encoded email addresses in links', () => {
    expect(maskText('https://x.example.com/u/jane.doe%40example.com/reset')).toBe(
      'https://x.example.com/u/ja***@example.com/reset',
    );
    expect(maskText('https://x.example.com/u/jane.doe%2540example.com/reset')).toBe(
      'https://x.example.com/u/ja***@example.com/reset',
    );
    expect(maskText('https://x.example.com/u/jane.doe%40example.com/reset?token=abc')).toBe(
      'https://x.example.com/u/ja***@example.com/reset',
    );
  });

  it('masks codes, links and addresses in one body while keeping corrections readable', () => {
    const body =
      'Contact Jane at jane.doe@example.com or (941) 555-0123. Address: 123 Main St, Springfield, IL 62704. Reset: https://example.com/reset?token=abc123&x=1. Your login code is 482913.';
    const masked = maskText(body);
    expect(masked).toContain('ja***@example.com');
    expect(masked).toContain('(941) 555-0123');
    expect(masked).toContain('123 Main St, Springfield, IL 62704');
    expect(masked).toContain('https://example.com/reset');
    expect(masked).toContain('Your login code is <code>.');
    expect(masked).not.toContain('jane.doe@example.com');
    expect(masked).not.toContain('482913');
    expect(masked).not.toContain('token=abc123');
    expect(masked).not.toContain('?');
  });

  it('redacts passwords, connection strings and addresses from error text', () => {
    const raw =
      'connect postgres://user:p4ssw0rd@db.example.com/main failed for jane.doe@example.com using password=p4ssw0rd';
    const clean = sanitizeErrorText(raw, ['p4ssw0rd']);
    expect(clean).not.toContain('p4ssw0rd');
    expect(clean).not.toContain('postgres://');
    expect(clean).not.toContain('jane.doe@example.com');
    expect(clean).toContain('[redacted]');
    expect(clean).toContain('ja***@example.com');
    // The exact secret is redacted even without a connection string around it.
    expect(sanitizeErrorText('bad password p4ssw0rd', ['p4ssw0rd'])).not.toContain('p4ssw0rd');
  });
});

// ---- Section 1 ------------------------------------------------------------

describe('section 1: directory updates still open', () => {
  it('keeps an old sent promise until handled, ignoring --since', () => {
    const oldSent = row({
      id: 'aaaaaaaa-0000-4000-8000-000000000001',
      status: 'sent',
      category: 'claim',
      fromAddr: 'owner@example.com',
      subject: 'Please fix our hours',
      bodySnippet: 'Phone (941) 555-0123, 123 Main St, Springfield, IL 62704.',
      draftReply: 'Thanks for the note. We will update their listing right away.',
      receivedAt: '2026-10-18T10:00:00.000Z',
      createdAt: '2026-10-18T10:00:00.000Z',
      updatedAt: '2026-10-19T10:00:00.000Z',
    });
    const first = reportWith({ queueRows: [oldSent] });
    expect(first.sections.directoryUpdates.items).toHaveLength(1);
    const item = first.sections.directoryUpdates.items[0];
    expect(item).toMatchObject({
      key: 'aaaaaaaa',
      brand: 'roi',
      status: 'sent',
      category: 'claim',
      reason: 'category+promise',
    });
    expect(item?.promise).toContain('We will update their listing right away.');
    expect(item?.fromAddr).toBe('ow***@example.com');
    // No other section lists it.
    expect(first.sections.waiting.items).toHaveLength(0);
    expect(first.sections.failed.items).toHaveLength(0);
    expect(first.sections.skipped.items).toHaveLength(0);
    expect(first.sections.bounces.items).toHaveLength(0);

    // Marking handled removes it for good, even though it is old.
    const handled = markHandled(emptyState(), 'aaaaaaaa', 'hours fixed', NOW);
    const after = reportWith({ queueRows: [oldSent], state: handled });
    expect(after.sections.directoryUpdates.items).toHaveLength(0);
    expect(formatReportText(after)).not.toContain('aaaaaaaa');
  });

  it('includes FOLLOWUP_CATEGORIES, listing_request and any promised draft in any status', () => {
    const rows = [
      row({ id: 'b0000001-0000-4000-8000-000000000001', category: 'listing_update', status: 'pending', receivedAt: '2026-12-26T10:00:00.000Z' }),
      row({ id: 'b0000002-0000-4000-8000-000000000002', category: 'listing_request', status: 'skipped', skipReason: 'category:listing_request:no_reply' }),
      row({ id: 'b0000003-0000-4000-8000-000000000003', category: 'shop_listing_submission', status: 'rejected' }),
      row({ id: 'b0000004-0000-4000-8000-000000000004', category: 'venue_submission', status: 'approved' }),
      row({
        id: 'b0000005-0000-4000-8000-000000000005',
        category: 'support',
        status: 'sent',
        draftReply: 'Thanks! Your listing will be updated within 48 hours.',
      }),
    ];
    const report = reportWith({ queueRows: rows });
    // Oldest first: b0000001 is 2026-12-26, the rest default to 2026-12-22.
    expect(report.sections.directoryUpdates.items.map((i) => i.key)).toEqual([
      'b0000002',
      'b0000003',
      'b0000004',
      'b0000005',
      'b0000001',
    ]);
    const byKey = Object.fromEntries(report.sections.directoryUpdates.items.map((i) => [i.key, i]));
    expect(byKey.b0000002?.reason).toBe('category');
    expect(byKey.b0000005?.reason).toBe('promise');
    expect(byKey.b0000005?.promise).toContain('listing will be updated');
  });

  it('keeps 1,200 characters of the body so corrections at the end are not cut off', () => {
    const body = `${'x'.repeat(450)} HOURS: Mon-Fri 9-5; BRANDS: Alpha, Beta`;
    const report = reportWith({
      queueRows: [
        row({
          id: 'b1000001-0000-4000-8000-000000000001',
          category: 'listing_update',
          bodySnippet: body,
        }),
      ],
    });
    const item = report.sections.directoryUpdates.items[0];
    expect(item?.body).toContain('HOURS: Mon-Fri 9-5; BRANDS: Alpha, Beta');
    expect(formatReportText(report)).toContain('BRANDS: Alpha, Beta');
  });

  it('wins over sections 2, 3 and 4 (nothing listed twice)', () => {
    const rows = [
      // Old pending claim: would fit section 2 too.
      row({ id: 'c0000001-0000-4000-8000-000000000001', category: 'claim', status: 'pending', receivedAt: '2026-12-24T10:00:00.000Z' }),
      // Old error claim: would fit section 3 too.
      row({ id: 'c0000002-0000-4000-8000-000000000002', category: 'claim', status: 'error', errorDetail: 'stuck', receivedAt: '2026-10-18T10:00:00.000Z' }),
      // Skipped spam with a promise: would fit section 4 too.
      row({
        id: 'c0000003-0000-4000-8000-000000000003',
        category: 'spam',
        status: 'skipped',
        skipReason: 'spam',
        draftReply: 'We will update your listing.',
        receivedAt: '2026-12-23T10:00:00.000Z',
      }),
    ];
    const report = reportWith({ queueRows: rows });
    expect(report.sections.directoryUpdates.items).toHaveLength(3);
    expect(report.sections.waiting.items).toHaveLength(0);
    expect(report.sections.failed.items).toHaveLength(0);
    expect(report.sections.skipped.items).toHaveLength(0);
    const text = formatReportText(report);
    expect(text.match(/c0000001/g)).toHaveLength(1);
    expect(text.match(/c0000002/g)).toHaveLength(1);
    expect(text.match(/c0000003/g)).toHaveLength(1);
  });
});

// ---- Section 2 ------------------------------------------------------------

describe('section 2: waiting for a button', () => {
  it('lists pending rows over 48 hours and ignores --since', () => {
    const rows = [
      row({ id: 'd0000001-0000-4000-8000-000000000001', status: 'pending', category: 'support', receivedAt: '2026-12-25T11:00:00.000Z' }),
      row({ id: 'd0000002-0000-4000-8000-000000000002', status: 'pending', category: 'support', receivedAt: '2026-12-26T11:00:00.000Z' }),
      row({ id: 'd0000003-0000-4000-8000-000000000003', status: 'pending', category: 'support', receivedAt: '2026-11-01T11:00:00.000Z' }),
    ];
    const report = reportWith({ queueRows: rows });
    expect(report.sections.waiting.items.map((i) => i.key)).toEqual(['d0000001', 'd0000003']);
    expect(report.sections.waiting.items[0]?.hoursWaiting).toBe(49);
    expect(report.sections.waiting.items[1]?.hoursWaiting).toBeGreaterThan(1000);
  });
});

// ---- Section 3 ------------------------------------------------------------

describe('section 3: failed', () => {
  it('lists error rows and sending rows stuck over 30 minutes with a sanitized reason', () => {
    const rows = [
      row({
        id: 'e0000001-0000-4000-8000-000000000001',
        status: 'error',
        category: 'support',
        errorDetail: 'SMTP 550 for jane.doe@example.com; postgres://u:p4ssw0rd@db.example.com/main password=p4ssw0rd',
        receivedAt: '2026-11-15T10:00:00.000Z',
      }),
      row({
        id: 'e0000002-0000-4000-8000-000000000002',
        status: 'sending',
        category: 'support',
        updatedAt: '2026-12-27T11:20:00.000Z', // 40 minutes ago
        receivedAt: '2026-12-27T10:00:00.000Z',
      }),
      row({
        id: 'e0000003-0000-4000-8000-000000000003',
        status: 'sending',
        category: 'support',
        updatedAt: '2026-12-27T11:50:00.000Z', // 10 minutes ago
      }),
    ];
    const report = reportWith({ queueRows: rows, secrets: ['p4ssw0rd'] });
    // Newest first: e0000002 is 2026-12-27, e0000001 is 2026-11-15.
    expect(report.sections.failed.items.map((i) => i.key)).toEqual(['e0000002', 'e0000001']);
    const errorItem = report.sections.failed.items.find((i) => i.key === 'e0000001');
    expect(errorItem?.status).toBe('error');
    expect(errorItem?.reason).not.toContain('p4ssw0rd');
    expect(errorItem?.reason).not.toContain('postgres://');
    expect(errorItem?.reason).not.toContain('jane.doe@example.com');
    expect(errorItem?.reason).toContain('ja***@example.com');
    expect(report.sections.failed.items.find((i) => i.key === 'e0000002')?.reason).toContain('stuck in sending');
    expect(formatReportText(report)).not.toContain('p4ssw0rd');
  });
});

// ---- Section 4 ------------------------------------------------------------

describe('section 4: skipped, worth a look', () => {
  it('shows spam and other skipped rows since the cutoff, excluding noise', () => {
    const rows = [
      row({
        id: 'f0000001-0000-4000-8000-000000000001',
        status: 'skipped',
        category: 'spam',
        skipReason: 'spam',
        fromAddr: 'real.person@example.com',
        fromName: 'Real Person',
        subject: 'Wrongly marked spam',
        bodySnippet: 'Call (941) 555-0123 or write to real.person@example.com at 123 Main St, Springfield, IL 62704.',
        receivedAt: '2026-12-23T10:00:00.000Z',
      }),
      row({
        id: 'f0000002-0000-4000-8000-000000000002',
        status: 'skipped',
        category: 'other',
        skipReason: 'category:other:no_reply',
        subject: 'Other skipped',
        receivedAt: '2026-12-22T10:00:00.000Z',
      }),
      row({ id: 'f0000003-0000-4000-8000-000000000003', status: 'skipped', category: 'newsletter', skipReason: 'newsletter' }),
      row({ id: 'f0000004-0000-4000-8000-000000000004', status: 'skipped', category: 'dmarc', skipReason: 'dmarc_report' }),
      row({ id: 'f0000005-0000-4000-8000-000000000005', status: 'skipped', category: 'bounce', skipReason: 'bounce' }),
      row({ id: 'f0000006-0000-4000-8000-000000000006', status: 'skipped', category: 'recycling_request', skipReason: 'recycling_form_make_handled' }),
      row({
        id: 'f0000007-0000-4000-8000-000000000007',
        status: 'skipped',
        category: 'spam',
        skipReason: 'spam',
        receivedAt: '2026-12-01T10:00:00.000Z',
        createdAt: '2026-12-01T10:00:00.000Z',
      }),
    ];
    const report = reportWith({ queueRows: rows });
    expect(report.sections.skipped.items.map((i) => i.key)).toEqual(['f0000001', 'f0000002']);
    const spam = report.sections.skipped.items[0];
    expect(spam?.body).toContain('(941) 555-0123');
    expect(spam?.body).toContain('123 Main St, Springfield, IL 62704');
    expect(spam?.body).toContain('re***@example.com');
    expect(spam?.body).not.toContain('real.person@example.com');
    // The excluded bounce row belongs to section 5, never section 4.
    expect(report.sections.bounces.items.map((i) => i.key)).toEqual(['f0000005']);
  });

  it('uses the later of received_at and created_at for the --since cutoff', () => {
    const rows = [
      // Arrived just before the cutoff but queued after it: must be included.
      row({
        id: 'f2000001-0000-4000-8000-000000000001',
        status: 'skipped',
        category: 'spam',
        skipReason: 'spam',
        receivedAt: '2026-12-19T23:00:00.000Z',
        createdAt: '2026-12-20T00:30:00.000Z',
      }),
      // Queued before the cutoff but received after it: later value wins.
      row({
        id: 'f2000002-0000-4000-8000-000000000002',
        status: 'skipped',
        category: 'spam',
        skipReason: 'spam',
        receivedAt: '2026-12-20T01:00:00.000Z',
        createdAt: '2026-12-19T23:00:00.000Z',
      }),
      // Both before the cutoff: excluded.
      row({
        id: 'f2000003-0000-4000-8000-000000000003',
        status: 'skipped',
        category: 'spam',
        skipReason: 'spam',
        receivedAt: '2026-12-19T22:00:00.000Z',
        createdAt: '2026-12-19T23:00:00.000Z',
      }),
    ];
    const report = reportWith({ queueRows: rows });
    expect(report.sections.skipped.items.map((i) => i.key)).toEqual(['f2000002', 'f2000001']);
  });

  it('shows only sender and subject for no-reply and social senders', () => {
    expect(isNoReplyOrSocial('no-reply@example.com')).toBe(true);
    expect(isNoReplyOrSocial('mailer-daemon@example.com')).toBe(true);
    expect(isNoReplyOrSocial('pat@example.com')).toBe(false);
    expect(isSocialSenderDomain('facebookmail.com')).toBe(true);
    expect(isSocialSenderDomain('mail.facebookmail.com')).toBe(true);
    expect(isSocialSenderDomain('example.com')).toBe(false);

    const rows = [
      row({
        id: 'f1000001-0000-4000-8000-000000000001',
        status: 'skipped',
        category: 'spam',
        skipReason: 'spam',
        fromAddr: 'no-reply@example.com',
        fromName: 'No Reply',
        subject: 'Automated notice',
        bodySnippet: 'DO-NOT-SHOW-THIS-BODY 123 Main St, Springfield, IL 62704',
        receivedAt: '2026-12-23T10:00:00.000Z',
      }),
    ];
    const report = reportWith({ queueRows: rows });
    expect(report.sections.skipped.items).toHaveLength(1);
    expect(report.sections.skipped.items[0]?.body).toBeNull();
    const text = formatReportText(report);
    expect(text).toContain('no***@example.com');
    expect(text).toContain('Automated notice');
    expect(text).not.toContain('DO-NOT-SHOW-THIS-BODY');
    expect(formatReportJson(report)).not.toContain('DO-NOT-SHOW-THIS-BODY');
  });
});

// ---- Section 5 ------------------------------------------------------------

describe('section 5: bounced replies', () => {
  it('extracts the failed address and reason and matches the sent reply', () => {
    const sent = row({
      id: '51000001-0000-4000-8000-000000000001',
      status: 'sent',
      category: 'support',
      fromAddr: 'jane.doe@example.com',
      subject: 'Re: Question about hours',
      updatedAt: '2026-12-21T09:00:00.000Z',
      receivedAt: '2026-12-20T09:00:00.000Z',
    });
    const bounce = row({
      id: '52000001-0000-4000-8000-000000000002',
      status: 'skipped',
      category: 'bounce',
      skipReason: 'bounce',
      fromAddr: 'mailer-daemon@example.com',
      fromName: 'Mail Delivery Subsystem',
      subject: 'Delivery Status Notification (Failure)',
      bodySnippet:
        'Final-Recipient: rfc822; jane.doe@example.com\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 User unknown <jane.doe@example.com>',
      receivedAt: '2026-12-21T09:05:00.000Z',
    });
    const report = reportWith({ queueRows: [sent, bounce] });
    expect(report.sections.bounces.items).toHaveLength(1);
    const item = report.sections.bounces.items[0];
    expect(item).toMatchObject({
      key: '52000001',
      brand: 'roi',
      failedAddr: 'ja***@example.com',
      reason: 'smtp; 550 5.1.1 User unknown <ja***@example.com>',
    });
    expect(item?.matchedReply).toEqual({
      key: '51000001',
      subject: 'Re: Question about hours',
      to: 'ja***@example.com',
      sentAt: '2026-12-21T09:00:00.000Z',
    });
    const text = formatReportText(report);
    expect(text).toContain('Matched reply: [51000001]');
    expect(text).not.toContain('jane.doe@example.com');
  });

  it('matches via Reply-To and leaves unmatched or old bounces out as appropriate', () => {
    const sent = row({
      id: '51000002-0000-4000-8000-000000000001',
      status: 'sent',
      fromAddr: 'form@example.com',
      replyTo: 'visitor@example.com',
      subject: 'Re: Form submission',
      updatedAt: '2026-12-22T09:00:00.000Z',
      receivedAt: '2026-12-22T08:00:00.000Z',
    });
    const bounce = row({
      id: '52000002-0000-4000-8000-000000000002',
      status: 'skipped',
      category: 'bounce',
      skipReason: 'bounce',
      fromAddr: 'mailer-daemon@example.com',
      subject: 'Undelivered',
      bodySnippet: 'X-Failed-Recipients: visitor@example.com\nStatus: 5.1.1 mailbox unavailable',
      receivedAt: '2026-12-22T09:10:00.000Z',
    });
    const oldBounce = row({
      id: '52000003-0000-4000-8000-000000000003',
      status: 'skipped',
      category: 'bounce',
      skipReason: 'bounce',
      subject: 'Old bounce',
      bodySnippet: 'Final-Recipient: rfc822; someone@example.com',
      receivedAt: '2026-12-01T09:10:00.000Z',
      createdAt: '2026-12-01T09:10:00.000Z',
    });
    const noAddress = row({
      id: '52000004-0000-4000-8000-000000000004',
      status: 'skipped',
      category: 'bounce',
      skipReason: 'bounce',
      subject: 'No address bounce',
      bodySnippet: 'Delivery failed for an unknown reason',
      receivedAt: '2026-12-24T09:10:00.000Z',
    });
    const report = reportWith({ queueRows: [sent, bounce, oldBounce, noAddress] });
    expect(report.sections.bounces.items.map((i) => i.key)).toEqual(['52000004', '52000002']);
    const matched = report.sections.bounces.items[1];
    expect(matched?.matchedReply?.key).toBe('51000002');
    expect(matched?.matchedReply?.to).toBe('vi***@example.com');
    expect(report.sections.bounces.items[0]?.failedAddr).toBeNull();
    expect(report.sections.bounces.items[0]?.matchedReply).toBeNull();
  });

  it('prefers the same brand when matching a bounce to a sent reply', () => {
    const roiSent = row({
      id: '51000020-0000-4000-8000-000000000020',
      brand: 'roi',
      status: 'sent',
      fromAddr: 'shared@example.com',
      subject: 'Re: ROI reply',
      updatedAt: '2026-12-20T09:00:00.000Z',
      receivedAt: '2026-12-20T08:00:00.000Z',
    });
    const ddSent = row({
      id: '51000021-0000-4000-8000-000000000021',
      brand: 'downtowndry',
      status: 'sent',
      fromAddr: 'shared@example.com',
      subject: 'Re: DD reply (newer)',
      updatedAt: '2026-12-21T09:00:00.000Z',
      receivedAt: '2026-12-21T08:00:00.000Z',
    });
    const roiBounce = row({
      id: '52000020-0000-4000-8000-000000000024',
      brand: 'roi',
      status: 'skipped',
      category: 'bounce',
      skipReason: 'bounce',
      fromAddr: 'mailer-daemon@example.com',
      subject: 'ROI bounce',
      bodySnippet: 'Final-Recipient: rfc822; shared@example.com',
      receivedAt: '2026-12-22T09:00:00.000Z',
    });
    const ddBounce = row({
      id: '52000021-0000-4000-8000-000000000025',
      brand: 'downtowndry',
      status: 'skipped',
      category: 'bounce',
      skipReason: 'bounce',
      fromAddr: 'mailer-daemon@example.com',
      subject: 'DD bounce',
      bodySnippet: 'Final-Recipient: rfc822; shared@example.com',
      receivedAt: '2026-12-22T09:05:00.000Z',
    });
    const report = reportWith({ queueRows: [roiSent, ddSent, roiBounce, ddBounce] });
    const byKey = Object.fromEntries(report.sections.bounces.items.map((i) => [i.key, i]));
    expect(byKey['52000020']?.matchedReply?.key).toBe('51000020');
    expect(byKey['52000021']?.matchedReply?.key).toBe('51000021');
  });

  it('uses the later of received_at and created_at for bounces too', () => {
    const bounce = row({
      id: '52000010-0000-4000-8000-000000000010',
      status: 'skipped',
      category: 'bounce',
      skipReason: 'bounce',
      fromAddr: 'mailer-daemon@example.com',
      subject: 'Delayed queue bounce',
      bodySnippet: 'Final-Recipient: rfc822; late@example.com\nStatus: 5.1.1 mailbox unavailable',
      receivedAt: '2026-12-19T23:00:00.000Z',
      createdAt: '2026-12-20T00:30:00.000Z',
    });
    const oldBounce = row({
      id: '52000011-0000-4000-8000-000000000011',
      status: 'skipped',
      category: 'bounce',
      skipReason: 'bounce',
      fromAddr: 'mailer-daemon@example.com',
      subject: 'Too old',
      bodySnippet: 'Final-Recipient: rfc822; old@example.com',
      receivedAt: '2026-12-19T22:00:00.000Z',
      createdAt: '2026-12-19T23:00:00.000Z',
    });
    const report = reportWith({ queueRows: [bounce, oldBounce] });
    expect(report.sections.bounces.items.map((i) => i.key)).toEqual(['52000010']);
  });

  it('extract helpers return null on empty input', () => {
    expect(extractFailedAddress(null)).toBeNull();
    expect(extractBounceReason('')).toBeNull();
    expect(extractFailedAddress('Reply to <help@example.com>')).toBe('help@example.com');
  });
});

// ---- Section 6 ------------------------------------------------------------

describe('section 6: in the mailbox but not in the queue', () => {
  it('compares INBOX Message-IDs with email_queue and lists Drafts and Spam headers', () => {
    const queued = row({ id: '61000001-0000-4000-8000-000000000001', status: 'sent', messageId: '<known@example.com>' });
    const noIdQueued = row({ id: '61000002-0000-4000-8000-000000000002', status: 'sent', messageId: 'no-message-id:42' });
    const headers = [
      header({ uid: 1, folder: 'INBOX', messageId: '<KNOWN@example.com>', subject: 'Already queued' }),
      header({ uid: 2, folder: 'INBOX', messageId: '<new@example.com>', fromAddr: 'new.person@example.com', subject: 'Not queued yet' }),
      header({ uid: 42, folder: 'INBOX', messageId: null, subject: 'No message id' }),
      header({ uid: 3, folder: 'INBOX', messageId: '<old@example.com>', subject: 'Old inbox', receivedAt: '2026-12-01T09:00:00.000Z' }),
      header({ uid: 4, folder: 'Drafts', messageId: '<draft@example.com>', fromAddr: 'draft.author@example.com', subject: 'A draft' }),
      header({ uid: 5, folder: 'Spam', messageId: '<spam@example.com>', fromAddr: 'spam.sender@example.com', subject: 'In spam folder' }),
      header({ uid: 6, folder: 'Spam', messageId: '<oldspam@example.com>', subject: 'Old spam', receivedAt: '2026-12-01T09:00:00.000Z' }),
      header({ uid: 7, folder: 'INBOX', messageId: '<new2@example.com>', subject: 'Also not queued', receivedAt: '2026-12-24T09:00:00.000Z' }),
    ];
    const report = reportWith({ queueRows: [queued, noIdQueued], mailboxHeaders: headers });
    expect(report.sections.mailbox.queueChecked).toBe(true);
    expect(report.sections.mailbox.inboxNotQueued.map((i) => i.subject)).toEqual([
      'Also not queued',
      'Not queued yet',
    ]);
    expect(report.sections.mailbox.drafts.map((i) => i.subject)).toEqual(['A draft']);
    expect(report.sections.mailbox.spam.map((i) => i.subject)).toEqual(['In spam folder']);
    const notQueued = report.sections.mailbox.inboxNotQueued[2] ?? report.sections.mailbox.inboxNotQueued[1];
    const newItem = report.sections.mailbox.inboxNotQueued.find((i) => i.subject === 'Not queued yet');
    expect(newItem?.fromAddr).toBe('ne***@example.com');
    // Key is a sha256 prefix of the Message-ID (brackets/case normalized).
    const expectedKey = createHash('sha256').update('new@example.com').digest('hex').slice(0, 8);
    expect(newItem?.key).toBe(expectedKey);
    expect(notQueued).toBeDefined();
    // No bodies are fetched/displayed for mailbox headers.
    const text = formatReportText(report);
    expect(text).not.toContain('A made-up body');
    expect(text).not.toContain('new.person@example.com');
  });

  it('marks INBOX-vs-queue not checked when the queue source failed, but still lists Drafts/Spam', () => {
    const headers = [
      header({ uid: 1, folder: 'INBOX', messageId: '<new@example.com>', subject: 'Cannot compare' }),
      header({ uid: 2, folder: 'Drafts', messageId: '<draft@example.com>', subject: 'Draft still shown' }),
    ];
    const report = reportWith({
      mailboxHeaders: headers,
      queueChecked: false,
      failures: [{ source: 'queue database', error: 'connect failed' }],
    });
    expect(report.sections.mailbox.inboxNotQueued).toHaveLength(0);
    expect(report.sections.mailbox.drafts.map((i) => i.subject)).toEqual(['Draft still shown']);
    const text = formatReportText(report);
    expect(text).toContain('not checked (queue database unavailable)');
    expect(text).toContain('COULD NOT CHECK queue database: connect failed');
  });

  it('shows the masked To address for Drafts headers', () => {
    const headers = [
      header({
        uid: 1,
        folder: 'Drafts',
        fromName: null,
        fromAddr: null,
        toName: 'Recipient Name',
        toAddr: 'recipient@example.com',
        subject: 'Draft subject',
      }),
    ];
    const report = reportWith({ mailboxHeaders: headers });
    const draft = report.sections.mailbox.drafts[0];
    expect(draft?.toName).toBe('Recipient Name');
    expect(draft?.toAddr).toBe('re***@example.com');
    const text = formatReportText(report);
    expect(text).toContain('To: Recipient Name <re***@example.com>');
    expect(text).not.toContain('(unknown sender)');
    expect(text).not.toContain('recipient@example.com');
    const parsed = JSON.parse(formatReportJson(report)) as ScanReport;
    expect(parsed.sections.mailbox.drafts[0]?.toAddr).toBe('re***@example.com');
  });

  it('drops handled mailbox items', () => {
    const headers = [header({ uid: 1, folder: 'INBOX', messageId: '<new@example.com>', subject: 'Seen' })];
    const key = createHash('sha256').update('new@example.com').digest('hex').slice(0, 8);
    const handled = markHandled(emptyState(), key, 'already sorted', NOW);
    const report = reportWith({ mailboxHeaders: headers, state: handled });
    expect(report.sections.mailbox.inboxNotQueued).toHaveLength(0);
  });

  it('matches no-Message-ID rows using the runner fallback per brand', () => {
    expect(fallbackMessageId('roi', 42)).toBe('no-message-id:42');
    expect(fallbackMessageId('downtowndry', 42)).toBe('no-message-id:downtowndry:42');
    expect(fallbackMessageId('ebikelocal', 42)).toBe('no-message-id:ebikelocal:42');

    const queueRows = [
      row({ id: '62000001-0000-4000-8000-000000000001', status: 'sent', messageId: 'no-message-id:42' }),
      row({ id: '62000002-0000-4000-8000-000000000002', status: 'sent', brand: 'downtowndry', messageId: 'no-message-id:downtowndry:42' }),
      row({ id: '62000003-0000-4000-8000-000000000003', status: 'sent', brand: 'ebikelocal', messageId: 'no-message-id:ebikelocal:42' }),
      // Same UID in ROI as the Downtown Dry message below, but it is a different message.
      row({ id: '62000004-0000-4000-8000-000000000004', status: 'sent', messageId: 'no-message-id:43' }),
    ];
    const headers = [
      header({ uid: 42, brand: 'roi', folder: 'INBOX', messageId: null, subject: 'ROI no id' }),
      header({ uid: 42, brand: 'downtowndry', folder: 'INBOX', messageId: null, subject: 'DD no id' }),
      header({ uid: 42, brand: 'ebikelocal', folder: 'INBOX', messageId: null, subject: 'EBL no id' }),
      header({ uid: 43, brand: 'downtowndry', folder: 'INBOX', messageId: null, subject: 'DD unqueued' }),
    ];
    const report = reportWith({ queueRows, mailboxHeaders: headers });
    expect(report.sections.mailbox.inboxNotQueued.map((i) => i.subject)).toEqual(['DD unqueued']);
  });
});

// ---- Section 7 ------------------------------------------------------------

describe('section 7: eBikeLocal shop claims', () => {
  it('says not checked when EBL_DATABASE_URL is not set', () => {
    const report = reportWith({ claims: null });
    expect(report.sections.ebikeLocalClaims).toEqual({ checked: false, configured: false });
    expect(formatReportText(report)).toContain('not checked (EBL_DATABASE_URL is not set)');
  });

  it('lists all pending claims (ignoring --since), prints keys, masks text and keeps the columns', () => {
    const claims = [
      claim({
        id: '71000001-0000-4000-8000-000000000001',
        claimant_role: 'owner',
        message:
          'Email me at owner@example.com or call (941) 555-0123; shop is at 123 Main St, Springfield, IL 62704. Login code: 482913. https://example.com/claim?x=1',
      }),
      claim({ id: '71000002-0000-4000-8000-000000000002', status: 'approved', message: 'Approved already' }),
      // Older than --since: pending claims must ignore the cutoff.
      claim({ id: '71000003-0000-4000-8000-000000000003', submitted_at: '2026-12-01T09:00:00.000Z' }),
      claim({ id: '71000004-0000-4000-8000-000000000004', submitted_at: '2026-12-24T09:00:00.000Z', message: 'Newer pending' }),
    ];
    const report = reportWith({ claims });
    expect(report.sections.ebikeLocalClaims.checked).toBe(true);
    if (!report.sections.ebikeLocalClaims.checked) throw new Error('expected checked');
    const rows = report.sections.ebikeLocalClaims.rows;
    expect(rows.map((r) => r.id)).toEqual([
      '71000004-0000-4000-8000-000000000004',
      '71000001-0000-4000-8000-000000000001',
      '71000003-0000-4000-8000-000000000003',
    ]);
    expect(rows.map((r) => r.key)).toEqual(['71000004', '71000001', '71000003']);
    const first = rows[1];
    expect(first?.message).toContain('ow***@example.com');
    expect(first?.message).toContain('(941) 555-0123');
    expect(first?.message).toContain('123 Main St, Springfield, IL 62704');
    expect(first?.message).toContain('<code>');
    expect(first?.message).toContain('https://example.com/claim');
    expect(first?.message).not.toContain('owner@example.com');
    expect(first?.message).not.toContain('482913');
    expect(first?.message).not.toContain('?x=1');
    expect(Object.keys(rows[0] ?? {})).toEqual([
      'key',
      'id',
      'shop_id',
      'claimant_role',
      'message',
      'status',
      'submitted_at',
    ]);
    const text = formatReportText(report);
    expect(text).toContain('key | id | shop_id | claimant_role | message | status | submitted_at');
    expect(text).toContain('  71000001 | 71000001-0000-4000-8000-000000000001');
    expect(text).toContain('71000003-0000-4000-8000-000000000003');
    expect(text).not.toContain('owner@example.com');
    expect(text).not.toContain('Approved already');
  });

  it('removes handled claims', () => {
    const claims = [claim({ id: '71000005-0000-4000-8000-000000000005' })];
    const handled = markHandled(emptyState(), '71000005', 'handled', NOW);
    const report = reportWith({ claims, state: handled });
    if (!report.sections.ebikeLocalClaims.checked) throw new Error('expected checked');
    expect(report.sections.ebikeLocalClaims.rows).toHaveLength(0);
  });
});

// ---- Source failures, exit codes, lastScan, orchestration -----------------

describe('source failures and last-scan time', () => {
  const brands = listBrands();

  it('exits 2, prints COULD NOT CHECK, and keeps lastScan when a mailbox fails', async () => {
    const state: InboxScanState = {
      version: 1,
      lastScan: '2026-12-26T09:00:00.000Z',
      handled: { deadbeef: { date: '2026-12-20', note: 'done' } },
    };
    const report = await collectInboxScan({
      now: NOW,
      since: SINCE,
      state,
      secrets: ['p4ssw0rd'],
      readers: {
        brands,
        readQueue: async () => [],
        readMailbox: async (brand) => {
          if (brand.id === 'downtowndry') {
            throw new Error(
              'auth failed postgres://u:p4ssw0rd@db.example.com/main for jane.doe@example.com password=p4ssw0rd',
            );
          }
          return [];
        },
        readClaims: null,
      },
    });
    expect(report.ok).toBe(false);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.source).toBe('downtowndry mailbox');
    expect(exitCodeForReport(report)).toBe(2);
    const next = nextStateAfterScan(state, report, NOW);
    expect(next.lastScan).toBe('2026-12-26T09:00:00.000Z');
    expect(next.handled).toEqual(state.handled);
    const text = formatReportText(report);
    expect(text).toContain('COULD NOT CHECK downtowndry mailbox');
    expect(text).toContain('Last scan time was not updated');
    expect(text).not.toContain('All sources checked');
    expect(text).not.toContain('p4ssw0rd');
    expect(text).not.toContain('postgres://');
    expect(text).not.toContain('jane.doe@example.com');
    // Section 6 names the unchecked mailbox in each folder instead of "(none)".
    expect(text.match(/not checked: downtowndry mailbox/g)?.length).toBe(3);
    expect(text).not.toContain('  Drafts (0):\n    (none)');
    expect(text).not.toContain('  Spam (0):\n    (none)');
    expect(report.notices[0]).toContain('COULD NOT CHECK downtowndry mailbox');
    const json = formatReportJson(report);
    expect(json).toContain('COULD NOT CHECK downtowndry mailbox');
    expect(json).not.toContain('p4ssw0rd');
    expect(json).not.toContain('postgres://');
    expect(json).not.toContain('jane.doe@example.com');
    expect(report.sections.mailbox.checks).toContainEqual({
      brand: 'downtowndry',
      folder: 'INBOX',
      checked: false,
      error: expect.any(String),
    });
    const parsed = JSON.parse(json) as ScanReport;
    expect(parsed.sections.mailbox.checks.filter((c) => c.brand === 'downtowndry' && !c.checked)).toHaveLength(3);
  });

  it('exits 0 and advances lastScan when every source succeeds', async () => {
    const state: InboxScanState = { version: 1, lastScan: '2026-12-26T09:00:00.000Z', handled: {} };
    const report = await collectInboxScan({
      now: NOW,
      since: SINCE,
      state,
      readers: {
        brands,
        readQueue: async () => [],
        readMailbox: async () => [],
        readClaims: null,
      },
    });
    expect(report.ok).toBe(true);
    expect(report.failures).toEqual([]);
    expect(exitCodeForReport(report)).toBe(0);
    expect(nextStateAfterScan(state, report, NOW).lastScan).toBe(NOW.toISOString());
    const text = formatReportText(report);
    expect(text).toContain('All sources checked.');
    expect(text).not.toContain('COULD NOT CHECK');
  });

  it('keeps checking the others when the queue database fails', async () => {
    const state: InboxScanState = { version: 1, lastScan: '2026-12-26T09:00:00.000Z', handled: {} };
    const report = await collectInboxScan({
      now: NOW,
      since: SINCE,
      state,
      readers: {
        brands: brands.filter((b) => b.id === 'roi'),
        readQueue: async () => {
          throw new Error('DATABASE_URL is not set');
        },
        readMailbox: async () => [header({ uid: 1, folder: 'INBOX', messageId: '<new@example.com>' })],
        readClaims: null,
      },
    });
    expect(report.ok).toBe(false);
    expect(report.failures.map((f) => f.source)).toEqual(['queue database']);
    expect(report.sections.mailbox.queueChecked).toBe(false);
    expect(report.sections.mailbox.inboxNotQueued).toHaveLength(0);
    expect(exitCodeForReport(report)).toBe(2);
    expect(nextStateAfterScan(state, report, NOW).lastScan).toBe(state.lastScan);
    const text = formatReportText(report);
    expect(text).toContain('COULD NOT CHECK queue database');
    // Sections 1-5 must say "not checked", never "(0)"/"none".
    expect(text).toContain('1. Directory updates still open (not checked)');
    expect(text).toContain('2. Waiting for a button (not checked)');
    expect(text).toContain('3. Failed (not checked)');
    expect(text).toContain('4. Skipped, worth a look (not checked)');
    expect(text).toContain('5. Bounced replies (not checked)');
    expect(text).not.toContain('1. Directory updates still open (0)');
    expect(text).not.toContain('5. Bounced replies (0)');
    expect(text).toContain('  INBOX not in the queue (not checked):\n    not checked (queue database unavailable)');
    expect(text).not.toContain('INBOX not in the queue (0)');
    // --json carries the same distinction.
    const parsed = JSON.parse(formatReportJson(report)) as ScanReport;
    expect(parsed.sections.directoryUpdates).toEqual({ checked: false, items: [] });
    expect(parsed.sections.waiting.checked).toBe(false);
    expect(parsed.sections.failed.checked).toBe(false);
    expect(parsed.sections.skipped.checked).toBe(false);
    expect(parsed.sections.bounces.checked).toBe(false);
    expect(parsed.sections.mailbox.queueChecked).toBe(false);
  });

  it('reports a missing Drafts/Spam folder as COULD NOT CHECK and names it in section 6', async () => {
    const report = await collectInboxScan({
      now: NOW,
      since: SINCE,
      state: emptyState(),
      readers: {
        brands: brands.filter((b) => b.id === 'roi'),
        readQueue: async () => [],
        readMailbox: async () => ({
          headers: [header({ uid: 1, folder: 'INBOX', messageId: '<new@example.com>', subject: 'Still checked' })],
          missingFolders: ['Drafts'],
        }),
        readClaims: null,
      },
    });
    expect(report.ok).toBe(false);
    expect(exitCodeForReport(report)).toBe(2);
    expect(report.failures).toEqual([
      { source: 'roi Drafts folder', error: 'folder not found in mailbox' },
    ]);
    expect(report.sections.mailbox.checks).toEqual([
      { brand: 'roi', folder: 'INBOX', checked: true, error: null },
      { brand: 'roi', folder: 'Drafts', checked: false, error: 'folder not found in mailbox' },
      { brand: 'roi', folder: 'Spam', checked: true, error: null },
    ]);
    expect(report.sections.mailbox.inboxNotQueued.map((i) => i.subject)).toEqual(['Still checked']);
    const text = formatReportText(report);
    expect(text).toContain('COULD NOT CHECK roi Drafts folder: folder not found in mailbox');
    expect(text).toContain('not checked: roi Drafts folder (folder not found in mailbox)');
    expect(text).toContain('  Spam (0):\n    (none)');
    const parsed = JSON.parse(formatReportJson(report)) as ScanReport;
    expect(parsed.sections.mailbox.checks.find((c) => c.folder === 'Drafts')).toEqual({
      brand: 'roi',
      folder: 'Drafts',
      checked: false,
      error: 'folder not found in mailbox',
    });
  });

  it('appends IMAP responseText to Command failed and sanitizes it', async () => {
    const err = Object.assign(new Error('Command failed'), {
      responseText: 'NO [AUTHENTICATIONFAILED] Invalid credentials for user@example.com password=p4ssw0rd',
    });
    expect(errorMessage(err)).toContain('Command failed: NO [AUTHENTICATIONFAILED]');
    const report = await collectInboxScan({
      now: NOW,
      since: SINCE,
      state: emptyState(),
      secrets: ['p4ssw0rd'],
      readers: {
        brands: brands.filter((b) => b.id === 'roi'),
        readQueue: async () => [],
        readMailbox: async () => {
          throw err;
        },
        readClaims: null,
      },
    });
    const failure = report.failures[0];
    expect(failure?.error).toContain('NO [AUTHENTICATIONFAILED]');
    expect(failure?.error).toContain('us***@example.com');
    expect(failure?.error).not.toContain('user@example.com');
    expect(failure?.error).not.toContain('p4ssw0rd');
    const text = formatReportText(report);
    expect(text).toContain('NO [AUTHENTICATIONFAILED]');
    expect(text).not.toContain('user@example.com');
    expect(text).not.toContain('p4ssw0rd');
  });

  it('reports an eBikeLocal claims failure without stopping other sources', async () => {
    const report = await collectInboxScan({
      now: NOW,
      since: SINCE,
      state: emptyState(),
      readers: {
        brands: brands.filter((b) => b.id === 'roi'),
        readQueue: async () => [],
        readMailbox: async () => [],
        readClaims: async () => {
          throw new Error('permission denied for table shop_claims');
        },
      },
    });
    expect(report.failures.map((f) => f.source)).toEqual(['eBikeLocal claims']);
    expect(report.ok).toBe(false);
    expect(exitCodeForReport(report)).toBe(2);
    expect(report.sections.ebikeLocalClaims).toEqual({ checked: false, configured: true });
    const text = formatReportText(report);
    expect(text).toContain('COULD NOT CHECK eBikeLocal claims');
    expect(text).toContain('not checked (query failed');
    expect(text).not.toContain('EBL_DATABASE_URL is not set');
  });
});

// ---- State file, --handled, keys, since -----------------------------------

describe('state file and --handled', () => {
  it('writes atomically and keeps only keys, dates and notes', () => {
    const dir = tempDir();
    const path = join(dir, 'state.json');
    const missing = loadStateFile(path);
    expect(missing).toEqual(emptyState());

    const marked = markHandled(
      emptyState(),
      'a1b2c3d4',
      'replied to jane.doe@example.com, phone (941) 555-0123; body text not stored',
      NOW,
    );
    expect(marked.lastScan).toBeNull();
    const next = { ...marked, lastScan: NOW.toISOString() };
    writeStateAtomic(path, next);

    expect(readdirSync(dir)).toEqual(['state.json']);
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual(['handled', 'lastScan', 'version']);
    const handled = raw.handled as Record<string, { date: string; note?: string }>;
    expect(handled.a1b2c3d4?.date).toBe('2026-12-27');
    expect(handled.a1b2c3d4?.note).toContain('ja***@example.com');
    expect(handled.a1b2c3d4?.note).not.toContain('jane.doe@example.com');
    expect(readFileSync(path, 'utf8')).not.toContain('subject');
    expect(loadStateFile(path)).toEqual(next);
  });

  it('refuses to overwrite a damaged state file', () => {
    const dir = tempDir();
    const path = join(dir, 'state.json');
    writeFileSync(path, '{ not json', 'utf8');
    expect(() => loadStateFile(path)).toThrow(StateFileError);
    expect(() => loadStateFile(path)).toThrow(/damaged.*refusing to overwrite/);
    expect(readFileSync(path, 'utf8')).toBe('{ not json');
    expect(() => markHandledInFile(path, 'a1b2c3d4', 'note', NOW)).toThrow(/damaged/);
    expect(readFileSync(path, 'utf8')).toBe('{ not json');

    writeFileSync(path, JSON.stringify({ version: 1, lastScan: 'nope', handled: {} }), 'utf8');
    expect(() => loadStateFile(path)).toThrow(/damaged/);
    expect(readFileSync(path, 'utf8')).toContain('nope');
  });

  it('--handled marks one key, preserves other entries and lastScan, and creates a missing file', () => {
    const dir = tempDir();
    const path = join(dir, 'state.json');
    const first = markHandledInFile(path, 'a1b2c3d4', 'updated hours', new Date('2026-12-26T10:00:00.000Z'));
    expect(first.entry).toEqual({ date: '2026-12-26', note: 'updated hours' });
    expect(first.state.lastScan).toBeNull();

    // A clean scan advances lastScan without touching handled entries.
    const scanned: InboxScanState = { ...first.state, lastScan: '2026-12-27T08:00:00.000Z' };
    writeStateAtomic(path, scanned);

    // Marking another key keeps the existing handled entry and lastScan.
    const second = markHandledInFile(path, 'e5f6a7b8', 'phoned owner', NOW);
    expect(second.state.lastScan).toBe('2026-12-27T08:00:00.000Z');
    expect(second.state.handled.a1b2c3d4).toEqual({ date: '2026-12-26', note: 'updated hours' });
    expect(second.state.handled.e5f6a7b8).toEqual({ date: '2026-12-27', note: 'phoned owner' });

    // Re-marking without a note preserves the note.
    const third = markHandled(second.state, 'e5f6a7b8', undefined, NOW);
    expect(third.handled.e5f6a7b8?.note).toBe('phoned owner');

    expect(() => markHandled(emptyState(), 'bad key!', 'x', NOW)).toThrow();
  });
});

describe('keys and since', () => {
  it('uses short stable row-id prefixes and lengthens clashing keys', () => {
    expect(assignKeys(['a1b2c3d4ffff00000000000000000001', 'bbbbbbbbffff00000000000000000002'])).toEqual([
      'a1b2c3d4',
      'bbbbbbbb',
    ]);
    const clashing = assignKeys(['abcdef12345678900000000000000001', 'abcdef12999999900000000000000002']);
    expect(clashing[0]).toHaveLength(12);
    expect(clashing[1]).toHaveLength(12);
    expect(clashing[0]).not.toBe(clashing[1]);
    expect(clashing[0]?.startsWith('abcdef12')).toBe(true);
    // Identical bases (same Message-ID in two folders) keep the same key.
    expect(assignKeys(['abcd1234', 'abcd1234'])).toEqual(['abcd1234', 'abcd1234']);

    const report = reportWith({
      queueRows: [row({ id: 'a1b2c3d4-0000-4000-8000-000000000001', receivedAt: '2026-12-26T10:00:00.000Z' })],
    });
    expect(report.sections.waiting.items).toHaveLength(0);
    const waitingReport = reportWith({
      queueRows: [row({ id: 'a1b2c3d4-0000-4000-8000-000000000001', receivedAt: '2026-12-20T10:00:00.000Z' })],
    });
    expect(waitingReport.sections.waiting.items[0]?.key).toBe('a1b2c3d4');
  });

  it('pads the IMAP search date by one day', () => {
    expect(imapSearchSince(new Date('2026-12-20T00:00:00.000Z')).toISOString()).toBe(
      '2026-12-19T00:00:00.000Z',
    );
    expect(imapSearchSince(new Date('2026-12-27T09:30:00.000Z')).toISOString()).toBe(
      '2026-12-26T09:30:00.000Z',
    );
  });

  it('adds raw and decoded URL passwords to the secret list, ignoring bad URLs', () => {
    const secrets = appendUrlPasswords(['existing'], [
      'postgres://user:p%40ss%20word@db.example.com/main',
      'not a url',
      undefined,
      'postgres://user@host/db',
    ]);
    expect(secrets).toContain('existing');
    expect(secrets).toContain('p%40ss%20word');
    expect(secrets).toContain('p@ss word');
    expect(secrets).toHaveLength(3);
    expect(appendUrlPasswords([], ['not a url'])).toEqual([]);
  });

  it('counts a stored prefix key as handled only when it is at least as long as the current key', () => {
    const base = 'abcdef12345678900000000000000001';
    const longHandled = markHandled(emptyState(), 'abcdef123456', 'handled', NOW);
    expect(isHandledKey(longHandled, 'abcdef12', base)).toBe(true);
    const shortHandled = markHandled(emptyState(), 'abcdef12', 'handled', NOW);
    // Current key lengthened to 12 after a clash: the 8-char stored key must not match.
    expect(isHandledKey(shortHandled, 'abcdef123456', base)).toBe(false);
    expect(isHandledKey(markHandled(emptyState(), 'abcdef129999', 'x', NOW), 'abcdef12', base)).toBe(
      false,
    );

    // BuildReport: a long stored key survives key shrinkage.
    const shrunk = reportWith({
      queueRows: [
        row({
          id: 'aaaaaaaa1111-0000-4000-8000-000000000001',
          status: 'pending',
          receivedAt: '2026-12-20T10:00:00.000Z',
        }),
      ],
      state: markHandled(emptyState(), 'aaaaaaaa1111', 'done', NOW),
    });
    expect(shrunk.sections.waiting.items).toHaveLength(0);

    // BuildReport: a shorter stored key must not hide a lengthened item.
    const clashRows = [
      row({
        id: 'abcdef12aaaa-0000-4000-8000-000000000001',
        status: 'pending',
        receivedAt: '2026-12-20T10:00:00.000Z',
      }),
      row({
        id: 'abcdef12bbbb-0000-4000-8000-000000000002',
        status: 'pending',
        receivedAt: '2026-12-20T10:00:00.000Z',
      }),
    ];
    const shorter = reportWith({ queueRows: clashRows, state: shortHandled });
    expect(shorter.sections.waiting.items.map((i) => i.key)).toEqual([
      'abcdef12aaaa',
      'abcdef12bbbb',
    ]);
    const exactLong = reportWith({
      queueRows: clashRows,
      state: markHandled(emptyState(), 'abcdef12aaaa', 'done', NOW),
    });
    expect(exactLong.sections.waiting.items.map((i) => i.key)).toEqual(['abcdef12bbbb']);
  });

  it('resolves --since, then lastScan, then 7 days', () => {
    expect(parseSinceArg('2026-12-20').toISOString()).toBe('2026-12-20T00:00:00.000Z');
    expect(() => parseSinceArg('2026-02-31')).toThrow();
    expect(() => parseSinceArg('12/20/2026')).toThrow();
    const state: InboxScanState = { version: 1, lastScan: '2026-12-26T09:30:00.000Z', handled: {} };
    expect(resolveSince('2026-12-21', state, NOW).toISOString()).toBe('2026-12-21T00:00:00.000Z');
    expect(resolveSince(undefined, state, NOW).toISOString()).toBe('2026-12-26T09:30:00.000Z');
    expect(resolveSince(undefined, emptyState(), NOW).toISOString()).toBe('2026-12-20T12:00:00.000Z');
    expect(toDate('not a date')).toBeNull();
  });
});

// ---- REA-5 rows and REA-8 setup -------------------------------------------

describe('requests with no Discord card yet', () => {
  const stuck = (id: string, receivedAt: string, extra: Partial<QueueRow> = {}) =>
    row({
      id,
      status: 'awaiting_draft',
      category: 'recycling_request',
      receivedAt,
      createdAt: receivedAt,
      updatedAt: NOW.toISOString(), // a failing post keeps touching the row
      ...extra,
    });

  it('go under Failed 2 hours after they arrived, however old, with no --since cutoff', () => {
    const report = reportWith({
      queueRows: [
        stuck('a0000001-0000-4000-8000-000000000001', '2026-12-27T09:00:00.000Z'), // 3h
        stuck('a0000002-0000-4000-8000-000000000002', '2026-11-01T09:00:00.000Z'), // before --since
        stuck('a0000003-0000-4000-8000-000000000003', '2026-12-27T10:30:00.000Z'), // 90 min
      ],
    });
    expect(report.sections.failed.items.map((i) => i.key)).toEqual(['a0000001', 'a0000002']);
    expect(report.sections.failed.items[0]?.reason).toBe('no Discord card yet, 3h after it arrived');
    expect(report.sections.failed.items[0]?.status).toBe('awaiting_draft');
    expect(report.sections.skipped.items).toEqual([]);
    expect(report.sections.waiting.items).toEqual([]);
  });
});

describe('recycling form spam', () => {
  const skippedRow = (id: string, skipReason: string) =>
    row({ id, status: 'skipped', category: 'recycling_request', skipReason });

  it('shows under Skipped, while other recycling skips stay hidden', () => {
    const report = reportWith({
      queueRows: [
        skippedRow('b0000001-0000-4000-8000-000000000001', 'recycling_form_spam'),
        skippedRow('b0000002-0000-4000-8000-000000000002', 'recycling_form_answered'),
        skippedRow('b0000003-0000-4000-8000-000000000003', 'recycling_form_make_handled'),
      ],
    });
    expect(report.sections.skipped.items.map((i) => i.key)).toEqual(['b0000001']);
    expect(formatReportText(report)).toContain('skipped (recycling_form_spam)');
  });
});

describe('a brand that is not set up yet', () => {
  const state: InboxScanState = { version: 1, lastScan: '2026-12-26T09:00:00.000Z', handled: {} };
  /** The mailboxes read through the real credential check, with these logins. */
  const scan = (env: Record<string, string>, queueRows: QueueRow[] = []) =>
    collectInboxScan({
      now: NOW,
      since: SINCE,
      state,
      readers: {
        brands: listBrands(),
        readQueue: async () => queueRows,
        readMailbox: async (brand) => {
          mailboxCredentials(brand, env);
          return [header({ uid: 7, brand: brand.id, messageId: `<${brand.id}@example.com>` })];
        },
        readClaims: null,
      },
    });
  const others = {
    EMAIL_USER: 'a', EMAIL_PASS: 'b',
    DD_EMAIL_USER: 'c', DD_EMAIL_PASS: 'd',
    EBL_EMAIL_USER: 'e', EBL_EMAIL_PASS: 'f',
  };

  it('is named as not configured, never as an all clear, and the other three are scanned', async () => {
    const report = await scan(others);
    const text = formatReportText(report);
    expect(report.notConfigured).toEqual(['yieldtofreedom']);
    expect(text).toContain('NOT CONFIGURED yieldtofreedom mailbox: not checked.');
    expect(text.match(/not checked: yieldtofreedom mailbox \(not configured\)/g)).toHaveLength(3);
    expect(text).not.toContain('All sources checked.');
    expect(text).not.toContain('COULD NOT CHECK');
    expect(report.sections.mailbox.inboxNotQueued.map((i) => i.brand).sort()).toEqual(
      ['downtowndry', 'ebikelocal', 'roi'],
    );
    expect(exitCodeForReport(report)).toBe(0);
    expect(nextStateAfterScan(state, report, NOW).lastScan).toBe(NOW.toISOString());
  });

  it('is a failure once the brand has queue rows: the login was lost', async () => {
    const report = await scan(others, [
      row({ id: 'c0000001-0000-4000-8000-000000000001', brand: 'yieldtofreedom' }),
    ]);
    expect(report.failures.map((f) => f.source)).toEqual(['yieldtofreedom mailbox']);
    expect(report.notConfigured).toEqual([]);
    expect(exitCodeForReport(report)).toBe(2);
  });

  it('is a failure when only half the login is set', async () => {
    const report = await scan({ ...others, YTF_EMAIL_USER: 'g' });
    expect(report.failures[0]?.error).toContain('set both YTF_EMAIL_USER and YTF_EMAIL_PASS');
    expect(exitCodeForReport(report)).toBe(2);
  });

  it('reads every brand login, so each password is scrubbed', () => {
    expect(mailboxCredentials(listBrands().find((b) => b.id === 'yieldtofreedom')!, {
      YTF_EMAIL_USER: 'hello@example.com',
      YTF_EMAIL_PASS: 'ytf-pass',
    })).toEqual({ user: 'hello@example.com', pass: 'ytf-pass' });
    const secrets = scanSecrets(
      { EMAIL_PASS: 'roi-pass', YTF_EMAIL_PASS: 'ytf-pass', DATABASE_URL: 'postgres://u:url-pass@db.example.com/x' },
      listBrands(),
    );
    expect(secrets).toEqual(expect.arrayContaining(['roi-pass', 'ytf-pass', 'url-pass']));
  });
});
