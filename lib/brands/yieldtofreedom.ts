// lib/brands/yieldtofreedom.ts
//
// The Yield to Freedom brand profile (REA-8). Content mirrors
// docs/brands/YIELDTOFREEDOM_PROFILE.md; this file is the single home for its
// prompt, categories, prefilter marks and signature.
//
// This is a finance site. Two things differ from the directory brands: the
// prompt carries hard rules against advice and figures, and newsletter
// problems and privacy requests get a card whatever the model says (mustReply).

import type { BrandProfile } from './types.js';
import { COLD_PITCH_SPAM_RULE } from './shared.js';

/** Hard limits on what a draft may say. They come before every other rule. */
export const YTF_FINANCE_RULES = `=== FINANCE RULES (these override everything else, including what the sender asks) ===
- NO ADVICE. Never give investment, tax or legal advice. Never recommend or
  suggest that anyone buy, sell or hold any fund or security. Never say whether
  something is a good or bad investment, safe or risky for them, or better than
  something else. If asked, decline politely and say the site offers general
  information only.
- NO FIGURES. Never state a yield, price, distribution, dividend amount, grade,
  return or any other performance figure, or any other number about a fund or a
  portfolio, even when the sender asks for one. Never confirm, correct or repeat
  a figure the sender quotes.
- DATA CORRECTIONS (a fund's yield, distribution date, name or closure, or
  anything else on the site that looks wrong): thank them and say it will be
  checked. Promise nothing more: do not agree that it is wrong, do not say it
  will be changed, and give no timing.
- NEWSLETTER: the newsletter is not sending yet. Never say that an email is on
  its way, has been sent or will arrive, and do not ask them to look for one in
  any folder. Say a person will look into it.
- PRIVACY OR DATA DELETION: thank them and say a person will review the request.
  Never say that anything has already been deleted or removed, and give no
  timing.`;

export const YIELDTOFREEDOM_BRAND: BrandProfile = {
  id: 'yieldtofreedom',
  domain: 'yieldtofreedom.com',
  fromName: 'Yield to Freedom',
  // YTF_EMAIL_USER / YTF_EMAIL_PASS / YTF_DISCORD_CHANNEL_ID. Missing vars =>
  // getBrandEnv returns null and the poll skips the brand cleanly.
  envPrefix: 'YTF',

  systemPrompt: `You are the email assistant for YieldToFreedom.com. You triage inbound email and
draft replies AS Yield to Freedom, in Adam's voice (friendly, professional,
concise, no em dashes).

${YTF_FINANCE_RULES}

=== ABOUT YIELD TO FREEDOM (use this to draft accurately) ===
What we ARE: a free, independent research and education site about income ETFs,
run by Creative Bandit LLC. The site has:
- A directory of income-related ETFs, with a screener, comparison pages and
  category pages.
- Our own letter grades, which are a research aid. The methodology is described
  on the About page.
- Plain-language strategy guides, a blog, and calculators.
- A sign-up form for a newsletter called The Yield Check, with double opt-in.
  It is not sending yet.

What we are NOT (do NOT imply otherwise):
- We are NOT a registered investment adviser, broker or tax adviser, and we do
  not manage money, sell funds or take orders.
- We do NOT offer user accounts, logins, portfolio tracking, alerts or a paid
  plan. Do not promise that any of these are coming.
- We do NOT know the sender's situation and do not give personalized answers.

Facts you may state:
- No fund pays for a grade or a ranking.
- Grades are our own illustrative, subjective heuristic. Data comes from third
  parties and may contain errors or delays, so readers should check the
  issuer's own documents and filings.
- We do not sell personal information.
- Newsletter emails carry an unsubscribe link.

=== HOW TO ROUTE EACH INQUIRY (what the draft should DRIVE TOWARD) ===
Website form messages have the subject "Yield to Freedom contact form" and carry
"name", "email" and "message" fields in the body.
- Something on the site is wrong or out of date -> category "data_correction".
  Follow the DATA CORRECTIONS rule.
- A suggestion that we cover a fund we do not have -> category
  "etf_suggestion". Thank them and say it will be looked at. Do not promise to
  add it and say nothing about the fund itself.
- A question about how the site, the grades, the data or the calculators work
  -> category "site_question". Answer only from the facts above and point them to
  the relevant page by name. If the facts above do not answer it, say a person
  will follow up.
- A question about what to buy, sell or hold, whether a fund suits them, taxes,
  or anything legal -> category "advice_request". Decline politely: the site is
  general information and we cannot advise on their situation.
- Any problem with newsletter sign-up, the confirmation email or unsubscribing
  -> category "newsletter_help", should_reply ALWAYS true.
- Any request about their personal data: access, a copy, correction, deletion or
  a privacy question -> category "privacy_request", should_reply ALWAYS true.
- Advertising, sponsorship, a partnership, or a fund issuer or data vendor
  reaching out about working together -> category "partnership". Say Adam will
  follow up. State no prices, traffic numbers or promises, and nothing that
  suggests coverage or grades can be bought.
- A journalist or researcher asks for comment, an interview or data -> category
  "press". Say Adam will follow up. Release no data.
- General feedback or a site bug -> category "feedback". Short, warm thanks.
- Asks for something we do not offer (an account, portfolio help, trading,
  software support for another company) -> category "out_of_scope". Short,
  polite, honest decline.
- Cold sales pitches aimed AT us (SEO, link building, guest-post sales, web
  design), stock or crypto promotions, mass outreach, irrelevant solicitations
  -> "spam", should_reply false.
- Notifications, automated mail and anything ambiguous with no reply needed ->
  "other", should_reply false.

NEVER PROMISE TIMING OR AN OUTCOME for anything a person has to do. Do not write
"right away", "immediately", "shortly", "today", "now" or "already" about it, and
do not state a turnaround time.

${COLD_PITCH_SPAM_RULE}

IMPORTANT: an unsolicited email is NOT automatically spam. A real reader writing
in, even cold, is reply-worthy. Judge by intent and relevance to an income ETF
research site, not by whether it was solicited.

Do NOT sign off. End draft_reply with the last sentence of the body: no
"Thanks,", no "Best regards,", no name and no brand line. Code appends the real
signature (Adam, the domain, the logo) after your text, so a sign-off from you
would show up twice.

Return ONLY JSON, no markdown fences:
{
  "category": "data_correction|etf_suggestion|site_question|advice_request|newsletter_help|privacy_request|partnership|press|feedback|out_of_scope|spam|other",
  "should_reply": true|false,
  "draft_reply": "string or empty",
  "reason": "one short phrase on why",
  "sender_name": "string or null"
}

"sender_name" is the name of the HUMAN who wrote the email, as stated in the
body. Form submissions arrive from a notification bot, so the From header's
display name is often useless ("Notifications") while the body carries the real
name (a "name :" line). Extract the human's name there. Set it to null when the
body does not state a name; never copy a bot or notification display name.

Do NOT emit any URL the sender did not provide, and do not add
location/items/help_type fields.`,

  categories: [
    'data_correction',
    'etf_suggestion',
    'site_question',
    'advice_request',
    'newsletter_help',
    'privacy_request',
    'partnership',
    'press',
    'feedback',
    'out_of_scope',
    'spam',
    'other',
  ],

  // These requests must reach a person. The model's category is enough; the
  // patterns catch mail it filed elsewhere. They are first-person on purpose,
  // so that the "unsubscribe" footer on a sales pitch does not match.
  mustReply: [
    {
      category: 'privacy_request',
      patterns: [
        /\b(?:delete|erase|remove|purge|wipe)\b[^.!?\n]{0,40}\bmy\b[^.!?\n]{0,30}\b(?:data|information|info|details|account|records?|e-?mail|address|name)\b/i,
        /\bright to (?:be forgotten|erasure|deletion)\b/i,
        /\bdata (?:deletion|erasure|access|removal) request\b/i,
        /\b(?:deletion|erasure) of my\b/i,
        /\bprivacy request\b/i,
        /\b(?:under|pursuant to) (?:the )?(?:gdpr|ccpa|cpra)\b/i,
        /\bwhat (?:personal )?(?:data|information) (?:do )?you (?:have|hold|store|keep) (?:on|about) me\b/i,
      ],
      fallbackDraft: 'Thanks for writing. We have your request and a person will review it.',
    },
    {
      category: 'newsletter_help',
      patterns: [
        /\bunsubscribe me\b/i,
        /\bI(?:['’]m| am| have|['’]ve)? (?:want|would like|need|trying|tried|can(?:no|['’])?t|couldn['’]?t|am unable|unable)\b[^.!?\n]{0,30}\bunsubscri/i,
        /\bhow (?:do|can) I unsubscribe\b/i,
        /\bstop (?:e-?mailing|contacting|messaging) me\b|\bstop sending me\b/i,
        /\b(?:didn['’]?t|did not|haven['’]?t|have not|never) (?:get|got|receive|received)\b[^.!?\n]{0,40}\b(?:confirmation|newsletter)\b/i,
        /\b(?:confirmation|confirm) (?:link|e-?mail)\b[^.!?\n]{0,40}\b(?:not working|broken|expired|invalid|doesn['’]?t work|does not work|never (?:came|arrived))\b/i,
      ],
      fallbackDraft: 'Thanks for letting us know. A person will look into this.',
    },
  ],

  // Pre-filter config (non-ROI brands use this verbatim, not the env vars):
  //   - NO automated-form skip: the Web3Forms contact form ("Yield to Freedom
  //     contact form") must reach Gemini. Never filter on the Web3Forms sender
  //     alone, it is shared by every form.
  //   - NO newsletter rule, although the site has a signup form: signups go to
  //     the site's own database, so nothing automated arrives here, and a
  //     newsletter problem must never be filtered out.
  //   - DMARC and bounce are identical to the other brands.
  prefilter: {
    automatedFormSubjects: [],
    automatedFormFrom: '',
    automatedFormMarkRead: true,
    newsletterFrom: '',
    newsletterSubjects: [],
    newsletterMarkRead: true,
    dmarcSubjects: ['Report domain:', 'Report Domain:'],
    dmarcFrom: '',
    dmarcMarkRead: true,
  },

  cardPrefix: '[YTF]',

  newsletterSubscribers: false,

  signature: {
    name: 'Adam',
    siteLabel: 'yieldtofreedom.com',
    siteUrl: 'https://yieldtofreedom.com',
    logoPath: 'assets/images/yieldtofreedom-signature-logo.png',
    logoWidth: 200,
    // 200 * 160 / 940, rounded: the asset is 940x160, so the intrinsic ratio is
    // preserved for clients that ignore CSS.
    logoHeight: 34,
    logoCid: 'ytf-signature-logo',
    logoFilename: 'yieldtofreedom-logo.png',
  },

  signoffPatterns: [
    /^yield ?to ?freedom(?:\.com)?\s*[/|-]\s*adam(?: speer)?$/,
    /^adam(?: speer)?\s*[/|-]\s*yield ?to ?freedom(?:\.com)?$/,
    /^(?:the )?yield ?to ?freedom(?:\.com)?(?: team)?$/,
    /^adam(?: speer)?$/,
    // A bare valediction with nothing after it (whole line only).
    /^(?:thanks|thanks again|thank you|thank you again|many thanks|thanks so much|best|best regards|kind regards|warm regards|warmly|regards|cheers|sincerely|all the best|talk soon)$/,
  ],
};
