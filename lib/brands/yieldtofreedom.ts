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
  other information on the site that looks wrong): thank them and say it will be
  checked. Promise nothing more: do not agree that it is wrong, do not say it
  will be changed, and give no timing.
- NEWSLETTER: the newsletter is not sending yet. Never say that an email is on
  its way, has been sent or will arrive, and do not ask them to look for one in
  any folder. Say a person will look into it.
- PRIVACY OR DATA DELETION: thank them and say a person will review the request.
  Never say that anything has already been deleted or removed, and give no
  timing.`;

// ---- Must-reply wording ----------------------------------------------------
//
// These look for who is asking and what they want, not for set sentences. The
// text they see is one line with straight apostrophes and no links. Words that
// marketing footers use ("click here to unsubscribe") only count in the
// "brief" lists, which are tried on the subject and on short messages.

const rx = (...parts: string[]): RegExp => new RegExp(parts.join(''), 'i');
/** Up to 60 characters of the same sentence (a dot inside an address is fine),
 *  not crossing the separators of a footer's row of links. */
const GAP = String.raw`(?:(?![.!?] |[|·•]).){0,60}?`;
/** Up to `n` words, none of them "click" (which is how footers are worded). */
const words = (n: number): string => String.raw`(?:(?!click)[\w'-]+ ){0,${n}}?`;
/** unsubscribe, unsubcribe, unsuscribe, un-subscribing, unsub ... */
const UNSUB = String.raw`un-?(?:sub?s?c?rib\w*|sub(?:bed|bing)?\b)`;

// Privacy: something done to data that is "mine" or that "you hold".
const CHANGE_VERB = String.raw`\b(?:(?:delet|eras|remov|purg|wip|forg[eo]t|correct|rectif|amend|updat|chang|fix|export|download|access|anonymi[sz]|destr)\w*|cop(?:y|ies|ying)\b)`;
/** Weaker verbs: only next to words that plainly mean stored data. "The
 *  information you have been waiting for" is not that. */
const ASK_VERB = String.raw`\b(?:send|give|show|provide|see|get|obtain|request|receive)\w*`;
const DATA = String.raw`(?:data|information|info|details|records?)`;
/** "Do Not Sell My Personal Information" is a footer link, not a request. */
const NOT_A_LINK = String.raw`(?<!\b(?:sell|share) )`;
/** Taking an address off a list is a newsletter matter, not a privacy one. */
const NOT_A_LIST = String.raw`(?!(?: address)? (?:from|off) [^.!?]{0,30}\b(?:list|mailing|newsletter))`;
const MY_DATA = String.raw`${NOT_A_LINK}\bmy (?:(?!click)[\w'-]+ ){0,2}?(?:data|information|info|details|accounts?|records?|e-?mail|address|name|profile|phone(?: number)?)\b${NOT_A_LIST}`;
const MY_STORED = String.raw`${NOT_A_LINK}\bmy (?:[\w'-]+ )?(?:data|information|records?)\b`;
const STORED = String.raw`(?:\b${DATA}(?: (?:that|which))? you(?: [\w']+)? (?:(?:hold|stor|keep|kept|collect|gather|process)\w*|have (?:on (?:file|record)\b|(?=[.?!]|$)))|\b(?:${DATA}|everything|anything)(?: [\w']+){0,4}? (?:about|on) me\b)`;
const HELD = String.raw`(?:\b${DATA}(?: (?:that|which))? you(?: [\w']+)? (?:hold|have|stor|keep|kept|collect|gather|process)\w*|\b(?:${DATA}|everything|anything)(?: [\w']+){0,4}? (?:about|on) me\b|\b(?:everything|anything|what(?:ever)?) (?:that )?you(?: [\w']+){0,2}? (?:about|on) me\b)`;

const PRIVACY_PATTERNS: readonly RegExp[] = [
  rx(CHANGE_VERB, GAP, '(?:', MY_DATA, '|', HELD, ')'),
  rx('(?:', MY_DATA, '|', HELD, ')', GAP, CHANGE_VERB),
  rx(ASK_VERB, GAP, '(?:', MY_STORED, '|', STORED, ')'),
  rx(String.raw`\b(?:delete|erase|purge|wipe|forget) me\b`),
  // "You have my address. I want it erased."
  rx(String.raw`\bi (?:want|need|would like|'d like) (?:it|that|this|them|these) (?:all )?(?:to be )?(?:deleted|erased|wiped|purged|removed)\b`),
  rx(String.raw`\bremove me\b`, GAP, String.raw`\b(?:database|records?|systems?|servers?|files)\b`),
  rx(String.raw`\b(?:close|deactivate|cancel|terminate) (?:[\w']+ )?my account\b`),
  rx(String.raw`\baccount (?:deletion|removal|closure)\b`),
  rx(String.raw`\b(?:gdpr|ccpa|cpra|dsar)\b`),
  rx(String.raw`\bdata (?:deletion|erasure)\b`),
  rx(String.raw`\b(?:withdraw\w*|revok\w*) (?:my )?consent\b`),
  rx(String.raw`\bi (?:no longer|do not|don't) consent\b`),
  rx(String.raw`\bwhere did you (?:get|find) my\b`),
  rx(String.raw`\bsubject access\b`),
  rx(String.raw`\bright (?:to|of) (?:be(?:ing)? forgotten|erasure|deletion|access|rectification|know)\b`),
  rx(String.raw`(?<!\b(?:not|never|won't)(?: to)? )\bbe forgotten\b`),
  // Not a bare "privacy rights", which is a common footer link.
  rx(String.raw`\b(?:data|privacy)(?: (?:subject|deletion|erasure|access|removal|protection))? request\b`),
  rx(String.raw`\b(?:deletion|erasure) (?:of (?:my|all)|request)\b`),
  rx(String.raw`\bprivacy (?:concern|question|complaint)\b`),
  rx(String.raw`\bmy (?:data|privacy|data protection) rights\b`),
  rx(String.raw`\bwhat(?: [\w']+)? ${DATA} (?:do|have) you\b`, GAP, String.raw`\b(?:hold|have|stor|keep|kept|collect)\w*`),
  rx(String.raw`\bwhat (?:[\w']+ ){0,2}?you (?:[\w']+ )?(?:know|have|got|hold|stor\w*|keep|collect\w*) (?:[\w']+ )?(?:about|on) me\b`),
  rx(String.raw`\bdo you (?:[\w']+ )?(?:sell|share) my\b`),
  rx(String.raw`\b(?:stop|don't|do not|(?:don't|do not) want you to) (?:keeping|keep|storing|store|holding|hold|sharing|share|processing|process|using|use) my (?:${DATA}|e-?mail|address|name)\b`),
];

/** The verb has to open the subject: "Your mailbox will be deleted" is phishing. */
const PRIVACY_SUBJECT_PATTERNS: readonly RegExp[] = [/^(?:re: *)?(?:please )?(?:delete|erase)\b/i, rx(MY_STORED)];

/** A short message can't be a marketing footer, so naming the subject is
 *  enough. It only matters for mail the model would otherwise drop. */
const PRIVACY_BRIEF_PATTERNS: readonly RegExp[] = [
  /\bdo not sell\b/i,
  /\b(?:delet\w*|eras(?:e|ed|ing|ure)|forget me|gdpr)\b/i,
  /\bdata\b/i,
  /\bpersonal (?:info\w*|details)\b/i,
  rx(String.raw`\bmy (?:info\w*|details|records?|account)\b`),
  /\b(?:on|about) me\b/i,
  /\bprivacy\b(?! (?:policy|notice))/i,
];

// Newsletter: leaving it, or failing to join, confirm or leave it.
/** Sign-up, confirmation or unsubscribe, as the thing that is failing. */
const FLOW = String.raw`(?:sign(?:ing)?[- ]?(?:me )?up|signup|subscri\w*|confirm\w*|verif\w*|${UNSUB})`;
const PART = String.raw`(?:link|e-?mail|button|form|page|message|code)`;
/** "Your subscription has expired" is a phishing staple, so that word and
 *  "confirm" need the part that is broken. */
const FLOW_NOUN = String.raw`\b(?:(?:confirmation|verification|sign[- ]?up|signup|subscribe|opt[- ]?out|newsletter|${UNSUB})(?: ${PART})?|(?:confirm|subscription) ${PART})\b`;
const FAILING = String.raw`(?:not work\w*|doesn't (?:seem to )?work|does not work|isn't working|is not working|won't (?:work|load|open)|broken|expired|invalid|error|fail\w*|404|nothing happens|does nothing|never (?:came|arrive[ds]?|showed|received)|(?:not|hasn't) (?:yet )?(?:arrived|been received|come|shown up)|didn't (?:arrive|come|work|show)|did not (?:arrive|come|work)|(?:didn't|did not) go through|(?:not|isn't) (?:arriving|coming)|(?:is|seems) dead|missing)`;

/** The thing being stopped: "the newsletter", "all emails". */
const LISTWARE = String.raw`(?:(?:the|this|your|my|all|any|these|those|further|future|sending) ){0,2}(?:e-?mails?|newsletters?|mailings?|messages|communications?|correspondence|contact)\b`;

const NEWSLETTER_PATTERNS: readonly RegExp[] = [
  // Asking to be unsubscribed.
  rx(String.raw`\b${UNSUB} (?:me|us|my)\b`),
  rx(String.raw`\bi(?:'m|'d|'ve)? ${words(4)}(?:to|from) (?:be )?${UNSUB}`),
  rx(String.raw`\bi(?:'m|'ve)? ${words(2)}(?:can't|cant|cannot|can not|couldn't|could not|unable to|tried|trying)\b`, GAP, UNSUB),
  rx(String.raw`\b(?:how|where) (?:do|can|would) i\b`, GAP, UNSUB),
  rx(String.raw`\bi(?:'ve| have)? ${words(2)}unsubscribed\b`),
  rx(String.raw`\b(?:please|pls|plz|kindly) ${words(2)}${UNSUB}\b(?! (?:here|below|by|using|via|at|with|through|link|if)\b)`),
  rx(String.raw`\b${UNSUB},? (?:please|pls|plz)\b`),
  rx(String.raw`\b(?:can|could|would|will) (?:you|someone|somebody) ${words(2)}${UNSUB}\b`),
  rx(String.raw`^(?:(?:hi|hello|hey|dear)\b[^.!,]{0,30}[.!,]? )?(?:please |pls |kindly )?${UNSUB}(?=$|[.!](?: |$)|,? (?:me|us|my|from|please|thanks|thank)\b)`),
  // The same wish in other words.
  rx(String.raw`\bremove me\b`),
  rx(String.raw`\btake me off\b`),
  rx(String.raw`\bopt me out\b`),
  rx(String.raw`\b(?:remove|take) (?:us|me|(?:my|this|our) (?:e-?mail(?: address)?|address|name))\b[^.!?]{0,30}? (?:from|off)\b`),
  rx(String.raw`\b(?:i|please) ${words(3)}opt(?:ed|ing)?[- ]out\b`),
  rx(String.raw`\bhow (?:do|can) i\b`, GAP, String.raw`\bopt[- ]out\b`),
  rx(String.raw`\bstop (?:e-?mailing|contacting|messaging|mailing|spamming) (?:me|us|this)\b`),
  rx(String.raw`\b(?:please|i want you to|can you|could you) ${words(1)}stop (?:sending|the|these|your)\b`),
  rx(String.raw`\bi(?:'d)? ${words(3)}to stop (?:receiving|getting)\b`),
  rx(String.raw`\b(?:don't|do not) (?:e-?mail|contact|send|message) me\b`),
  rx(String.raw`\bi (?:don't|do not|no longer) (?:want|wish)\b`, GAP, String.raw`\b(?:e-?mails?|newsletters?|messages?|mail)\b`),
  rx(String.raw`\b(?:cancel|end|stop|delete|remove|terminate) (?:my|our) (?:[\w']+ ){0,2}?(?:subscription|newsletter|sign[- ]?up|registration|membership)\b`),
  rx(String.raw`\b(?:please|i want to|i'd like to|i would like to) ${words(1)}cancel (?:the|this) (?:subscription|newsletter)\b`),
  rx(String.raw`\bmy subscription\b`, GAP, String.raw`\b(?:cancel|stop|end)\w*`),
  rx(String.raw`\b(?:get|sign) me (?:off|out of)\b`),
  rx(String.raw`\bi want out\b`),
  rx(String.raw`\bi (?:want|need|would like|'d like) to cancel\b`),
  rx(String.raw`\bplease stop(?=[.!]|$)`),
  rx(String.raw`\b(?:won't|will not|doesn't|does not|can't get [\w' ]{0,30}?to) (?:accept|take) my e-?mail\b`),
  rx(String.raw`\bi (?:[\w']+ ){0,2}?(?:want|wish|would like|'d like|need|asked|request) (?:to be |to get )?(?:removed|taken off)\b`),
  rx(String.raw`\bi (?:no longer|don't|do not) (?:want|wish) to (?:be|remain|stay) (?:on|in|part of|subscribed)\b`),
  rx(String.raw`\b(?:leave|quit|exit|come off|get off) (?:your|the|this) (?:[\w']+ )?(?:newsletter|mailing|list|distribution)\b`),
  // "To stop these emails, click here" is a footer.
  rx(String.raw`(?<!\bto )\b(?:cancel|stop|end|discontinue|quit|halt|cease) ${LISTWARE}`),
  rx(String.raw`\b(?:i (?:want|need|would like|'d like) to|(?:is there a way|how (?:do|can) i) to|how (?:do|can) i) (?:cancel|stop|end|discontinue) ${LISTWARE}`),
  rx(String.raw`\b(?:stop|quit|cease) sending (?:me|us)\b`),
  rx(String.raw`\b(?:lose|drop|scrub) my e-?mail\b`),
  rx(String.raw`\bi (?:never|did not|didn't) (?:sign(?:ed)? up|subscribed?|opt(?:ed)? in|ask(?:ed)? (?:for|to get|to receive))\b`),
  // Trouble joining, confirming or leaving.
  rx(String.raw`\b(?:entered|submitted|typed|put in|added) my e-?mail\b`, GAP, String.raw`\b(?:nothing|never|error|no (?:e-?mail|confirmation))\b`),
  rx(String.raw`\blink (?:in|on) (?:your|the) (?:e-?mail|newsletter)\b`, GAP, FAILING),
  rx(String.raw`\bi(?:'m|'ve)? ${words(3)}(?:can't|cant|cannot|couldn't|could not|unable to|not able to|tried|trying|failed to)\b(?! wait)`, GAP, FLOW),
  rx(String.raw`\bi(?:'m|'ve)? ${words(3)}(?:trouble|problems?|issues?|errors?)\b`, GAP, FLOW),
  rx(String.raw`\b(?:won't|will not|doesn't|does not|isn't|is not) (?:let|letting|allow\w*) (?:me|us) (?:to )?`, GAP, FLOW),
  rx(String.raw`\b(?:error|problem|trouble|issue)s? (?:when|while|whenever|every time|after) (?:i|we)\b`, GAP, FLOW),
  rx(FLOW_NOUN, GAP, FAILING),
  rx(String.raw`\b(?:never (?:got|received|saw)|not (?:got|gotten|received)|haven't (?:got|gotten|had|received|seen)|have not (?:got|had|received)|didn't (?:get|receive|see)|did not (?:get|receive)|where(?:'s| is)(?: the| my)?|waiting (?:for|on)(?: the| my| a)?|still no|resend(?: me)?(?: the| my| a)?)(?: [\w']+){0,2}? (?:confirmation|verification|confirm (?:e-?mail|link)|newsletter)\b`),
  rx(String.raw`\bno (?:[\w']+ )?(?:confirmation|verification)\b`),
  rx(String.raw`\bi(?:'ve| have)? ${words(2)}(?:signed up|subscribed|registered)\b`, GAP, String.raw`\b(?:never|nothing|haven't|have not|didn't|did not|no (?:e-?mail|confirmation)|not (?:received|got|gotten|arrived|a single))\b`),
  rx(String.raw`\b(?:i|we)(?:'m|'re| am| are)? ${words(2)}still (?:get|getting|receive|receiving)\b`, GAP, String.raw`\b(?:e-?mails?|newsletters?)\b`),
];

const NEWSLETTER_SUBJECT_PATTERNS: readonly RegExp[] = [
  rx(UNSUB),
  /\bopt[- ]?(?:me )?out\b/i,
  /\bremove\b/i,
  /^(?:re: *)?(?:please )?(?:stop|cancel)(?: please)?\W*$/i,
];

const NEWSLETTER_BRIEF_PATTERNS: readonly RegExp[] = [
  rx(UNSUB),
  /\b(?:newsletters?|mailing|subscri\w*|sign(?:ed|ing)?[- ]?(?:me )?(?:up|off)|signup)\b/i,
  /\b(?:confirmation|verification)\b/i,
  /\bopt(?:ed|ing)?[- ]?(?:me )?out\b/i,
  /\b(?:remove|cancel|cease|discontinue)\b/i,
  /\bstop (?:e-?mail\w*|sending|contact\w*|messag\w*|these|this|it|all)\b/i,
  /^(?:please |pls )?stop(?: please| pls)?\W*$/i,
  /\b(?:no more|your) (?:e-?mails?|messages|list)\b/i,
  rx(String.raw`\b(?:trouble|problem|error|issue)\w*\b`, GAP, FLOW),
];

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
- A Stack builder: pick a few funds from our list, enter an amount and weights,
  and see an estimated monthly dividend income and the balance across our
  pillars. The estimates are illustrative, use past yields and are not a
  forecast. It saves and tracks nothing.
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
- Information on the site (fund data or text) is wrong or out of date ->
  category "data_correction". Follow the DATA CORRECTIONS rule.
- A suggestion that we cover a fund we do not have -> category
  "etf_suggestion". Thank them and say it will be looked at. Do not promise to
  add it and say nothing about the fund itself.
- A question about how the site, the grades, the data, the Stack builder or the
  calculators work -> category "site_question". Answer only from the facts above
  and point them to the relevant page by name. If the facts above do not answer
  it, say a person will follow up.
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
- General feedback, or a site bug (a page or tool that is broken or not
  working) -> category "feedback". Short, warm thanks.
- Asks for something we do not offer (an account, tracking or managing their
  portfolio, trading, software support for another company) -> category
  "out_of_scope". Short, polite, honest decline. A question about one of our own
  tools is a "site_question", not this.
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

  contactFormSubject: 'Yield to Freedom contact form',

  // These requests must reach a person. The model's category is enough; the
  // patterns catch mail it filed elsewhere (lib/brands/mustReply.ts).
  mustReply: [
    {
      category: 'privacy_request',
      patterns: PRIVACY_PATTERNS,
      subjectPatterns: PRIVACY_SUBJECT_PATTERNS,
      briefPatterns: PRIVACY_BRIEF_PATTERNS,
      fallbackDraft: 'Thanks for writing. We have your request and a person will review it.',
    },
    {
      category: 'newsletter_help',
      patterns: NEWSLETTER_PATTERNS,
      subjectPatterns: NEWSLETTER_SUBJECT_PATTERNS,
      briefPatterns: NEWSLETTER_BRIEF_PATTERNS,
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
