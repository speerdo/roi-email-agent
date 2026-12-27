// Newsletter and privacy mail must reach a person whatever the model says.

import { describe, it, expect } from 'vitest';
import { DEFAULT_BRAND } from './index.js';
import { YIELDTOFREEDOM_BRAND } from './yieldtofreedom.js';
import { applyMustReply, BRIEF_MAX_CHARS, UNREADABLE_DRAFT } from './mustReply.js';
import { parseClassifyResult, type ClassifyResult } from '../gemini/index.js';
import { cleanBody } from '../mail/clean.js';
import { runPrefilters } from '../mail/prefilter.js';

const YTF = YIELDTOFREEDOM_BRAND;

const result = (over: Partial<ClassifyResult> = {}): ClassifyResult => ({
  category: 'other',
  should_reply: false,
  draft_reply: '',
  reason: '',
  ...over,
});

/** The way the poll calls it: the whole body, plus what cleanBody() keeps. */
const apply = (over: Partial<ClassifyResult>, body: string, subject = 'Yield to Freedom contact form') =>
  applyMustReply(YTF, result(over), { subject, body, cleaned: cleanBody(body) });

const form = (message: string) => `name : Pat Reader\nemail : pat@example.com\nmessage : ${message}`;

// Padding that pushes a message well past the "typed by a person" length.
const PADDING =
  'I have been reading the site for a while and I like how the grades are laid out. The comparison pages are the part I come back to, and the strategy guides explained a few things I had not understood about income funds before. My partner reads it too and we often talk about it over coffee at the weekend.';

const PRIVACY = [
  // From Rivet's review.
  'Please delete all the data you hold on me.',
  'I want my data deleted',
  'Send me a copy of my data',
  'I am making a subject access request',
  'CCPA request',
  'Please delete the copy of\nmy data',
  'I am exercising my right to be forgotten.',
  'This is about the deletion of my records.',
  'I have a privacy request.',
  // Others.
  'Could you erase everything you have about me?',
  'Remove my details from your systems please.',
  'What data do you hold on me?',
  'What do you know about me?',
  'I would like my personal information removed.',
  'Please correct the information you have about me.',
  'My email address is wrong in your records, please update it.',
  'Kindly purge any information you keep about me',
  'I wish to invoke my GDPR rights.',
  'Please forget me.',
  'Delete my account.',
  'Can I get a copy of the\r\ninformation you have\r\nstored about me?',
  'I’d like to see what information you collect — send me my records.',
  'Do you sell my details to anyone?',
  'Please stop sharing my information with other companies.',
  'This is a DSAR.',
  'I want to make a data subject request.',
  'Wipe my profile and anything else you have on me.',
  'Please close my account and destroy the data.',
  'You have my e-mail address. I want it erased.',
];

const NEWSLETTER = [
  // From Rivet's review.
  'Please unsubscribe.',
  'Please remove me from your mailing list.',
  'Take me off your list',
  'Please cancel my subscription',
  'The unsubscribe link does not work',
  'I subscribed but no confirmation email arrived',
  // Others.
  'unsubcribe me',
  'STOP',
  'Stop emailing me.',
  'Please stop sending these.',
  'I want to opt out.',
  'Opt me out, thanks',
  'How do I\nunsubscribe from the newsletter?',
  "I've been trying to unsubscribe for a week.",
  "I can't sign up for The Yield Check.",
  'It will not let me subscribe.',
  'The sign up form gives me an error.',
  'When I click confirm the page is broken, I cannot confirm.',
  'My confirmation link expired.',
  'Still waiting for the confirmation email.',
  'Where is the newsletter? I signed up and have not seen one.',
  "I don't want your emails any more.",
  'No longer wish to get the newsletter, please remove.',
  'Kindly take my email address off the newsletter.',
  'I did not receive the verification message.',
  'Please end my membership of the newsletter.',
  "I'd like to stop receiving these.",
  "Don't email me again.",
  'Why am I still getting your emails?',
  'Remove my email from your list please.',
];

describe('a person asking is never dropped', () => {
  it.each([
    ['privacy_request', PRIVACY],
    ['newsletter_help', NEWSLETTER],
  ] as const)('%s wording gets a card when the model says spam or other', (category, phrases) => {
    for (const phrase of phrases) {
      for (const from of ['spam', 'other']) {
        for (const body of [phrase, form(phrase)]) {
          const out = apply({ category: from }, body);
          expect(out, `${from}: ${body}`).toMatchObject({ category, should_reply: true });
          expect(out.draft_reply.length).toBeGreaterThan(0);
        }
      }
    }
  });

  // Footer-proof wording has to work in a long message too.
  it.each([
    ['privacy_request', 'Please delete all the data you hold on me.'],
    ['privacy_request', 'I want my data deleted.'],
    ['privacy_request', 'Send me a copy of my data.'],
    ['privacy_request', 'Please delete the copy of\nmy data.'],
    ['newsletter_help', 'Please unsubscribe me.'],
    ['newsletter_help', 'Could you please take me off your list?'],
    ['newsletter_help', 'The unsubscribe link does not work.'],
    ['newsletter_help', 'I subscribed but no confirmation email arrived.'],
    ['newsletter_help', 'Please cancel my subscription.'],
  ])('%s in a long message: %s', (category, phrase) => {
    const body = form(`${PADDING}\n\n${phrase}`);
    expect(body.length).toBeGreaterThan(BRIEF_MAX_CHARS);
    expect(apply({ category: 'spam' }, body)).toMatchObject({ category, should_reply: true });
  });

  it.each(['Unsubscribe', 'UNSUBSCRIBE', 'Re: unsubscribe', 'Remove', 'Delete my data', 'CCPA request'])(
    'reads the subject line, with an empty body: %s',
    (subject) => {
      expect(apply({ category: 'spam' }, '', subject).should_reply).toBe(true);
    },
  );

  it.each(['Unsubscribe', 'Delete my data', 'Remove me', 'Opt out', 'Stop'])(
    'reads a bare subject on a long message: %s',
    (subject) => {
      expect(apply({ category: 'spam' }, form(PADDING), subject).should_reply).toBe(true);
    },
  );

  it('measures what was typed into the contact form, not its field lines', () => {
    const typed = `${'Nice site, I read it often. '.repeat(10)}Newsletter?`;
    expect(typed.length).toBeLessThanOrEqual(BRIEF_MAX_CHARS);
    expect(form(typed).length).toBeGreaterThan(BRIEF_MAX_CHARS);
    expect(apply({ category: 'spam' }, form(typed))).toMatchObject({ category: 'newsletter_help', should_reply: true });
  });

  it('finds a request below a "Thanks," line, and puts it on the card', () => {
    const body = 'Hello there\n\nThanks,\nPat\n\nPS please delete my data';
    expect(cleanBody(body)).toBe('Hello there');
    const out = apply({ category: 'spam' }, body);
    expect(out).toMatchObject({ category: 'privacy_request', should_reply: true });
    expect(out.mustReplyExcerpt).toContain('please delete my data');
  });

  it('finds a request past the 2000 characters cleanBody() keeps', () => {
    const body = `${`${PADDING}\n`.repeat(10)}Please unsubscribe me.`;
    expect(cleanBody(body)).not.toContain('unsubscribe');
    const out = apply({ category: 'other' }, body);
    expect(out).toMatchObject({ category: 'newsletter_help', should_reply: true });
    expect(out.mustReplyExcerpt).toContain('Please unsubscribe me.');
  });

  it('adds no excerpt when the card already shows the request', () => {
    expect(apply({ category: 'spam' }, form('Please delete my data.')).mustReplyExcerpt).toBeUndefined();
  });

  it('cards spam that the model also marked should_reply', () => {
    const out = apply({ category: 'spam', should_reply: true, draft_reply: 'No thanks.' }, 'Please delete my data.');
    expect(out).toMatchObject({ category: 'privacy_request', should_reply: true, draft_reply: 'No thanks.' });
  });

  it.each(['newsletter_help', 'privacy_request'])('%s gets a card even if the model said no reply', (category) => {
    const out = apply({ category }, 'anything');
    expect(out).toMatchObject({ category, should_reply: true });
    expect(out.draft_reply.length).toBeGreaterThan(0);
  });

  it('does not move mail that already gets a card', () => {
    const out = apply({ category: 'data_correction', should_reply: true, draft_reply: 'Checking.' }, 'Please delete my account');
    expect(out).toMatchObject({ category: 'data_correction', draft_reply: 'Checking.' });
  });

  it('is not swallowed by a pre-filter, from a person or through the contact form', () => {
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
});

const PITCH =
  'Hi team,\n\nI run outreach for a growth agency and we help finance publishers get more readers from search. Our clients usually see steady gains within a quarter, and we would love to show you how that could look for your own pages. We handle the research, the writing and the placement, so your team does not have to.\n\n';

const MARKETING: Array<[string, string]> = [
  ['Grow your traffic this quarter', `${PITCH}Click here to unsubscribe.`],
  ['A quick idea for your blog', `${PITCH}To unsubscribe, click here: https://example.com/unsubscribe?u=1`],
  ['Guest post proposal', `${PITCH}If you no longer wish to receive these emails, unsubscribe here.`],
  ['Weekly market digest', `${PITCH}You are receiving this because you joined our list. You can opt out at any time.`],
  ['New tools for publishers', `${PITCH}Unsubscribe | Manage preferences | View in browser`],
  ['Your site audit is ready', `${PITCH}Update your preferences or unsubscribe from this list.`],
  ['Spring sale on backlinks', `${PITCH}Do Not Sell My Personal Information | Your Privacy Rights | Unsubscribe`],
  ['Webinar invitation', `${PITCH}To stop receiving these emails, please click the unsubscribe link below.`],
  ['Partnership for your site', `${PITCH}Not interested? Reply STOP and we will not follow up.`],
  ['Get your listing featured', `${PITCH}To be removed from future mailings, please click here to unsubscribe.`],
  ['Fresh leads for you', `${PITCH}Don't want these? Unsubscribe.\nWe respect your privacy. Read our privacy policy.`],
  ['The information you have been waiting for', `${PITCH}Get all the information you have been looking for. Please unsubscribe here if this is not for you.`],
  ['Your subscription has expired', `${PITCH}Renew today to keep your protection. This is an automated message.\n\nUnsubscribe`],
];

describe('marketing footers make no card', () => {
  it.each(MARKETING)('%s', (subject, body) => {
    expect(body.length).toBeGreaterThan(BRIEF_MAX_CHARS);
    for (const from of ['spam', 'other']) {
      expect(apply({ category: from }, body, subject), from).toMatchObject({ category: from, should_reply: false });
    }
  });

  it('counts a bare "unsubscribe" in a short message', () => {
    expect(apply({ category: 'spam' }, 'Cheap links for sale. Unsubscribe here.').should_reply).toBe(true);
  });
});

describe('an unreadable model reply', () => {
  it.each(['', 'I cannot help with that.', '{"category": "spam",', '[]', '{"foo": 1}'])('is flagged: %j', (raw) => {
    expect(parseClassifyResult(raw).unreadable).toBe(true);
  });

  it('is not flagged when the model did answer', () => {
    expect(parseClassifyResult('{"category":"spam","should_reply":false}').unreadable).toBeUndefined();
  });

  it('gets a card with a neutral draft', () => {
    const out = apply({ unreadable: true }, form('Hello, a quick note.'));
    expect(out).toMatchObject({ category: 'other', should_reply: true, draft_reply: UNREADABLE_DRAFT });
  });

  it('still takes the category of a request it can recognise', () => {
    const out = apply({ unreadable: true }, form('Please delete my data.'));
    expect(out.category).toBe('privacy_request');
    expect(out.draft_reply).toContain('a person will review it');
  });

  it('changes nothing for a brand without rules', () => {
    const input = result({ unreadable: true });
    expect(applyMustReply(DEFAULT_BRAND, input, { subject: 'delete my data', body: '', cleaned: '' })).toBe(input);
  });
});

it('fallback drafts promise nothing and state no figure', () => {
  for (const draft of [UNREADABLE_DRAFT, ...(YTF.mustReply ?? []).map((r) => r.fallbackDraft)]) {
    expect(draft).not.toMatch(/\d|on its way|shortly|soon|deleted|removed/i);
  }
});
