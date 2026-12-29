import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { getBrand, listBrands, syncKeyFor, DEFAULT_BRAND } from './index.js';
import { getBrandEnv, requireBrandEnv } from './env.js';
import { YIELDTOFREEDOM_BRAND, YTF_FINANCE_RULES } from './yieldtofreedom.js';
import { postCard } from '../discord/rest.js';
import { buildHtmlBody, textSignature, stripDraftSignoff, signatureAttachment } from '../mail/signature.js';

const YTF = YIELDTOFREEDOM_BRAND;
const ORIGINAL = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL };
  vi.unstubAllGlobals();
});

describe('Yield to Freedom brand registry', () => {
  it('resolves by id with the expected identity', () => {
    const brand = getBrand('yieldtofreedom');
    expect(brand.domain).toBe('yieldtofreedom.com');
    expect(brand.fromName).toBe('Yield to Freedom');
    expect(brand.envPrefix).toBe('YTF');
    expect(brand.cardPrefix).toBe('[YTF]');
    expect(syncKeyFor(brand)).toBe('yieldtofreedom:INBOX');
  });

  it('is listed alongside the other brands, without changing the default', () => {
    expect(listBrands().map((b) => b.id).sort()).toEqual(['downtowndry', 'ebikelocal', 'roi', 'yieldtofreedom']);
    expect(DEFAULT_BRAND.id).toBe('roi');
  });

  it('names every category in the prompt contract', () => {
    expect(YTF.systemPrompt).toContain(`"category": "${YTF.categories.join('|')}"`);
    for (const rule of YTF.mustReply ?? []) expect(YTF.categories).toContain(rule.category);
  });

  it('has its own cron', () => {
    const { crons } = JSON.parse(readFileSync('vercel.json', 'utf8')) as { crons: Array<{ path: string }> };
    expect(crons.map((c) => c.path)).toContain('/api/poll/yieldtofreedom');
  });
});

describe('finance rules in the prompt', () => {
  const prompt = YTF.systemPrompt;
  const rules = YTF_FINANCE_RULES.replace(/\s+/g, ' ');

  it('come before everything about the site and override it', () => {
    expect(prompt).toContain(YTF_FINANCE_RULES);
    expect(prompt.indexOf(YTF_FINANCE_RULES)).toBeLessThan(prompt.indexOf('=== ABOUT YIELD TO FREEDOM'));
    expect(rules).toContain('these override everything else');
  });

  it('forbid advice and buy, sell or hold', () => {
    expect(rules).toContain('Never give investment, tax or legal advice.');
    expect(rules).toContain('buy, sell or hold any fund or security');
    expect(rules).toContain('decline politely and say the site offers general information only');
  });

  it('forbid figures of any kind, even when asked', () => {
    expect(rules).toContain('Never state a yield, price, distribution, dividend amount, grade, return');
    expect(rules).toContain('even when the sender asks for one');
    expect(rules).toContain('Never confirm, correct or repeat a figure the sender quotes.');
  });

  it('hold data corrections, the newsletter and privacy requests to no promises', () => {
    expect(rules).toContain('say it will be checked. Promise nothing more');
    expect(rules).toContain('Never say that an email is on its way');
    expect(rules).toContain('Never say that anything has already been deleted or removed');
  });

  it('gives the model no figure to repeat, and no URL', () => {
    expect(prompt).not.toMatch(/\d/);
    expect(prompt).not.toMatch(/https?:\/\//);
    expect(prompt).not.toContain('—');
  });

  it('rules out promises of timing or an outcome', () => {
    const flat = prompt.replace(/\s+/g, ' ');
    expect(flat).toContain('NEVER PROMISE TIMING OR AN OUTCOME for anything a person has to do.');
    expect(flat).toContain('"right away", "immediately", "shortly", "today", "now" or "already"');
    expect(flat).toContain('do not state a turnaround time.');
    expect(rules).toContain('do not agree that it is wrong, do not say it will be changed, and give no timing.');
  });

  it.each(['newsletter_help', 'privacy_request'])('always answers %s', (category) => {
    const flat = prompt.replace(/\s+/g, ' ');
    expect(flat).toContain(`-> category "${category}", should_reply ALWAYS true.`);
  });

  it('knows the Stack builder, and never declines a question about it', () => {
    const flat = prompt.replace(/\s+/g, ' ');
    const are = flat.slice(flat.indexOf('What we ARE'), flat.indexOf('What we are NOT'));
    expect(are).toContain('A Stack builder:');
    expect(flat).toContain('the Stack builder or the calculators work -> category "site_question"');
    expect(flat).toContain('A question about one of our own tools is a "site_question", not this.');
    expect(flat).not.toContain('portfolio help');
  });

  it('sends site bugs to one category', () => {
    const flat = prompt.replace(/\s+/g, ' ');
    expect(flat).toContain('or a site bug (a page or tool that is broken or not working) -> category "feedback"');
    expect(flat).toContain('Information on the site (fund data or text) is wrong or out of date -> category "data_correction"');
    expect(flat).not.toContain('Something on the site is wrong');
  });

  it('does not promise accounts or other features that are not live', () => {
    expect(prompt).toContain('We do NOT offer user accounts, logins, portfolio tracking');
    expect(prompt).toContain('It is not sending yet.');
    expect(prompt).toContain('Do NOT sign off.');
  });
});

describe('Discord routing', () => {
  const login = () => {
    process.env.YTF_EMAIL_USER = 'hello@yieldtofreedom.com';
    process.env.YTF_EMAIL_PASS = 'secret';
    process.env.DISCORD_CHANNEL_ID = 'the-roi-channel';
    delete process.env.YTF_DISCORD_CHANNEL_ID;
  };

  it('skips the brand without its own channel, and never borrows the RecycleOldTech one', async () => {
    login();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(getBrandEnv(YTF)).toBeNull();
    expect(() => requireBrandEnv(YTF)).toThrow(/YTF_DISCORD_CHANNEL_ID/);
    await expect(postCard({
      id: 'row-1', fromAddr: 'pat@example.com', fromName: null, replyTo: null, subject: 's',
      category: 'feedback', draftReply: 'd', bodySnippet: 'b', receivedAt: new Date(), routing: null,
    }, YTF)).rejects.toThrow(/not configured/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses its own channel once set', () => {
    login();
    process.env.YTF_DISCORD_CHANNEL_ID = 'the-ytf-channel';
    expect(getBrandEnv(YTF)?.discordChannelId).toBe('the-ytf-channel');
  });
});

describe('Yield to Freedom signature', () => {
  it('plain text is Adam over the bare domain', () => {
    expect(textSignature(YTF)).toBe('\n--\nAdam\nyieldtofreedom.com');
  });

  it('HTML carries the name, linked domain and its own cid logo', () => {
    const html = buildHtmlBody('Body.', YTF);
    expect(html).toContain('href="https://yieldtofreedom.com"');
    expect(html).toContain('cid:ytf-signature-logo');
    expect(html).not.toContain('recycleoldtech');
  });

  it('embeds the logo asset at the declared aspect ratio', () => {
    const att = signatureAttachment(YTF);
    const w = att.content.readUInt32BE(16);
    const h = att.content.readUInt32BE(20);
    expect([w, h]).toEqual([940, 160]);
    expect(Math.round((YTF.signature.logoWidth * h) / w)).toBe(YTF.signature.logoHeight);
  });

  it('drops the house sign-off', () => {
    expect(stripDraftSignoff('Body.\n\nYield to Freedom / Adam', YTF.signoffPatterns)).toBe('Body.');
    expect(stripDraftSignoff('Body.\n\nThe Yield to Freedom Team', YTF.signoffPatterns)).toBe('Body.');
    expect(stripDraftSignoff('Body.\n\nBest regards,', YTF.signoffPatterns)).toBe('Body.');
  });
});
