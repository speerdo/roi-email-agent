import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { getBrand, listBrands, syncKeyFor, DEFAULT_BRAND } from './index.js';
import { getBrandEnv, requireBrandEnv } from './env.js';
import { YIELDTOFREEDOM_BRAND, YTF_FINANCE_RULES } from './yieldtofreedom.js';
import { applyMustReply } from './mustReply.js';
import { postCard } from '../discord/rest.js';
import { buildHtmlBody, textSignature, stripDraftSignoff, signatureAttachment } from '../mail/signature.js';
import { runPrefilters } from '../mail/prefilter.js';
import type { ClassifyResult } from '../gemini/index.js';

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

  it('does not promise accounts or other features that are not live', () => {
    expect(prompt).toContain('We do NOT offer user accounts, logins, portfolio tracking');
    expect(prompt).toContain('It is not sending yet.');
    expect(prompt).toContain('Do NOT sign off.');
  });
});

describe('newsletter and privacy mail always reaches a person', () => {
  const result = (over: Partial<ClassifyResult> = {}): ClassifyResult => ({
    category: 'other',
    should_reply: false,
    draft_reply: '',
    reason: '',
    ...over,
  });
  const apply = (over: Partial<ClassifyResult>, text: string) => applyMustReply(YTF, result(over), text);

  it('no pre-filter swallows it, from a person or through the contact form', () => {
    const subjects = [
      'Yield to Freedom contact form',
      'Unsubscribe me',
      'Delete my data',
      'The Yield Check confirmation link is broken',
      'Re: The Yield Check',
    ];
    for (const subject of subjects) {
      for (const address of ['pat@example.com', 'notify@web3forms.com', 'notify+abc123@web3forms.com']) {
        expect(runPrefilters({ subject, from: { address } }, YTF), `${subject} from ${address}`).toEqual({ matched: false });
      }
    }
  });

  it.each(['newsletter_help', 'privacy_request'])('%s gets a card even if the model said no reply', (category) => {
    const out = apply({ category }, 'anything');
    expect(out.should_reply).toBe(true);
    expect(out.category).toBe(category);
    expect(out.draft_reply.length).toBeGreaterThan(0);
  });

  it('keeps the model draft when there is one', () => {
    expect(apply({ category: 'privacy_request', draft_reply: 'Hi Pat.' }, 'x').draft_reply).toBe('Hi Pat.');
  });

  it.each([
    ['privacy_request', 'Please delete my data.'],
    ['privacy_request', 'I want you to remove my email address from your database'],
    ['privacy_request', 'This is a data deletion request.'],
    ['privacy_request', 'Under GDPR I am asking for a copy.'],
    ['privacy_request', 'What information do you have about me?'],
    ['newsletter_help', 'Unsubscribe me please'],
    ['newsletter_help', "I can't unsubscribe from this"],
    ['newsletter_help', 'I’m trying to unsubscribe'],
    ['newsletter_help', 'How do I unsubscribe?'],
    ['newsletter_help', 'I never got the confirmation email'],
    ['newsletter_help', 'The confirmation link is broken'],
    ['newsletter_help', 'stop emailing me'],
  ])('rescues %s that the model filed as spam or other: %s', (category, text) => {
    for (const from of ['spam', 'other', 'feedback']) {
      const out = apply({ category: from }, text);
      expect(out, `${from}: ${text}`).toMatchObject({ category, should_reply: true });
      expect(out.draft_reply.length).toBeGreaterThan(0);
    }
  });

  it.each([
    'We can boost your traffic. Click here to unsubscribe.',
    'If you want to unsubscribe, reply STOP to stop sending.',
    'Our tool is GDPR compliant and will delete your data on request.',
    'Grow your newsletter with our service.',
  ])('leaves sales mail alone: %s', (text) => {
    expect(apply({ category: 'spam' }, text)).toMatchObject({ category: 'spam', should_reply: false });
  });

  it('does not move mail that already gets a card', () => {
    const out = apply({ category: 'data_correction', should_reply: true, draft_reply: 'Checking.' }, 'Please delete my account');
    expect(out.category).toBe('data_correction');
    expect(out.draft_reply).toBe('Checking.');
  });

  it('fallback drafts promise nothing and state no figure', () => {
    for (const rule of YTF.mustReply ?? []) {
      expect(rule.fallbackDraft).not.toMatch(/\d|on its way|shortly|soon|deleted|removed/i);
    }
  });

  it('changes nothing for a brand without rules', () => {
    const input = result({ category: 'spam' });
    expect(applyMustReply(DEFAULT_BRAND, input, 'delete my data')).toBe(input);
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
