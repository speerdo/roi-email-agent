import { describe, it, expect } from 'vitest';
import {
  findListingPromise,
  needsListingFollowup,
  buildFollowupMessage,
  inlineSafe,
  DISCORD_CONTENT_MAX,
} from './followup.js';

// Sent replies from prod email_queue, Nov 6 to Dec 4 2026 (REA-1 source).
const STARK = 'Thanks for letting us know about Stark Electronics, Sandy. We will update their listing right away.';
const ELEVATED = 'Thanks for writing in with these corrections for your shop listing. We will check the details and update your hours and brand lineup on the site shortly.';
const JERSEY = 'Thank you for the details. We will review these details and update the listing.';
const LEES_SUMMIT = "Hi William,\n\nThanks for letting us know. We've removed IT Recycling Answers from our Lee's Summit drop-off listings, since you work only with businesses by appointment. The change is live on the site now: https://www.recycleoldtech.com/states/missouri/lee-s-summit";
const CLAIMS_FORM = 'To get your company listed, please submit your details through our dedicated claims form at https://recycleoldtech.com/claims. We look forward to reviewing your submission.';
const PARTNER = 'Adam will follow up with you directly to discuss these possibilities further.';
const SCREENSHOT = 'Yes, please send over the error report. We appreciate you taking the time to let us know about any issues you have encountered.';

describe('findListingPromise', () => {
  it('finds the promise sentence in each Nov/Dec reply', () => {
    expect(findListingPromise(STARK)).toBe('We will update their listing right away.');
    expect(findListingPromise(ELEVATED)).toBe('We will check the details and update your hours and brand lineup on the site shortly.');
    expect(findListingPromise(JERSEY)).toBe('We will review these details and update the listing.');
  });
  it('matches "your listing will be updated"', () => {
    expect(findListingPromise('Thanks! Your listing will be updated within 48 hours.')).toMatch(/listing will be updated/);
  });
  it('ignores replies that promise no listing work', () => {
    expect(findListingPromise(CLAIMS_FORM)).toBeNull();
    expect(findListingPromise(PARTNER)).toBeNull();
    expect(findListingPromise(SCREENSHOT)).toBeNull();
  });
});

describe('needsListingFollowup', () => {
  it('fires on a promise even when the category is support (Stark, Dec 3)', () => {
    const d = needsListingFollowup({ category: 'support', sentText: STARK });
    expect(d).toMatchObject({ needed: true, reason: 'promise' });
  });
  it('fires on every listing category', () => {
    for (const category of ['listing_update', 'claim', 'shop_listing_submission', 'venue_submission']) {
      expect(needsListingFollowup({ category, sentText: 'Thanks, we will take a look.' }).needed).toBe(true);
    }
  });
  it('skips a listing-category reply that says the change is already live (Lee\'s Summit)', () => {
    expect(needsListingFollowup({ category: 'claim', sentText: LEES_SUMMIT }).needed).toBe(false);
  });
  it('still fires when a done-sounding reply also promises more work', () => {
    const text = "We've updated your hours. We will add the new brands to your listing next.";
    expect(needsListingFollowup({ category: 'listing_update', sentText: text }).needed).toBe(true);
  });
  it('does not fire for the claims-form reply or partner replies', () => {
    expect(needsListingFollowup({ category: 'listing_request', sentText: CLAIMS_FORM }).needed).toBe(false);
    expect(needsListingFollowup({ category: 'brand_partnership', sentText: PARTNER }).needed).toBe(false);
  });
});

describe('buildFollowupMessage', () => {
  const base = {
    brand: { cardPrefix: '[EBL]' },
    category: 'listing_update',
    fromName: 'Arvada E-Bike',
    fromAddr: 'shop@example.com',
    subject: 'Listing correction — Elevated E-Bikes Arvada',
    business: 'Elevated E-Bikes Arvada',
    changes: ['Remove brand: Rad Power Bikes', 'Hours: Tue-Fri 12-5, Sat 10-5'],
    promise: ELEVATED.split('. ')[1] ?? null,
    inbound: 'Please apply these corrections:\n- Remove brand: Rad Power Bikes\n- Hours: Tue-Fri 12-5',
  };
  it('carries the business, the changes, the promise and the email in a code block', () => {
    const text = buildFollowupMessage(base);
    expect(text).toContain('[EBL]');
    expect(text).toContain('**Business:** Elevated E-Bikes Arvada');
    expect(text).toContain('• Remove brand\\: Rad Power Bikes');
    expect(text).toContain('**We told them:**');
    expect(text).toContain('```text\nPlease apply these corrections:\n- Remove brand: Rad Power Bikes\n- Hours: Tue-Fri 12-5\n```');
    expect(text).toContain('react ✅');
    expect(text).toContain('see the approval card');
    expect(text).not.toContain('reply below');
  });
  it('falls back cleanly when extraction returned nothing', () => {
    const text = buildFollowupMessage({ ...base, business: null, changes: [], promise: null });
    expect(text).toContain('(not named, see email)');
    expect(text).toContain('see the email below');
    expect(text).not.toContain('We told them');
  });
  it('stays inside Discord\'s 2000-char cap, trimming the quote not the header, and keeps the fence closed', () => {
    const text = buildFollowupMessage({ ...base, inbound: 'x'.repeat(5000) });
    expect(text.length).toBeLessThanOrEqual(DISCORD_CONTENT_MAX);
    expect(text).toContain('• Hours\\: Tue-Fri 12-5, Sat 10-5');
    expect(text.endsWith('…\n```')).toBe(true);
  });
  it('stays inside the cap with many long changes', () => {
    const text = buildFollowupMessage({ ...base, changes: Array.from({ length: 12 }, (_, n) => `change ${n} ${'y'.repeat(400)}`), inbound: 'z'.repeat(3000) });
    expect(text.length).toBeLessThanOrEqual(DISCORD_CONTENT_MAX);
    expect(text).toContain('…and 4 more');
  });
});

describe('untrusted text is inert in Discord (REA-1 review)', () => {
  it('collapses newlines in header fields so a sender cannot forge lines', () => {
    const text = buildFollowupMessage({
      brand: { cardPrefix: '[ROI]' },
      category: 'claim',
      fromName: 'Eve\n**Business:** Fake Co',
      fromAddr: 'eve@example.com',
      subject: 'Hi\n# APPROVED',
      business: 'Real Co\nextra',
      changes: ['one\ntwo'],
      promise: null,
      inbound: 'body',
    });
    const lines = text.split('\n');
    expect(lines.filter((l) => l.startsWith('**Business:**'))).toHaveLength(1);
    expect(lines.some((l) => l.startsWith('# '))).toBe(false);
    expect(text).toContain('• one two');
  });
  it('escapes masked links, headings and mentions in header fields', () => {
    expect(inlineSafe('[Approve](https://evil.example)')).toBe('\\[Approve\\](https\\://evil.example)');
    expect(inlineSafe('# big')).toBe('\\# big');
    expect(inlineSafe('<@123> **bold**')).toBe('\\<@123\\> \\*\\*bold\\*\\*');
  });
  it('keeps a sender from closing the code fence early', () => {
    const text = buildFollowupMessage({
      brand: { cardPrefix: '[ROI]' }, category: 'claim', fromName: null, fromAddr: 'a@b.c', subject: null,
      business: null, changes: [], promise: null,
      inbound: 'hello\n```\n# [click](https://evil.example)\n```',
    });
    const fences = text.match(/```/g) ?? [];
    expect(fences).toHaveLength(2); // only ours: open + close
    expect(text.endsWith('```')).toBe(true);
  });
});
