// lib/recycling/match.ts
//
// REA-5: which Make draft answers which recycling request. Make's drafts are
// addressed to our own mailbox and carry no reference to the request, so the
// only evidence is when they appeared and what they say. Sending one visitor
// another's answer is the failure to avoid: anything short of a one-to-one fit
// is "uncertain" and no draft is used.

/** How long after a request its draft can appear. Most take seconds; one of
 *  the first five took 29 minutes. */
export const DRAFT_WINDOW_MS = 35 * 60_000;
/** Allowance for the sender's clock running ahead of the mail server's. */
const CLOCK_SKEW_MS = 60_000;

export interface RequestFacts {
  messageId: string;
  receivedAt: Date;
  name: string;
  city: string;
  state: string;
}

export interface DraftFacts {
  uid: number;
  date: Date;
  text: string;
}

export type DraftMatch =
  | { status: 'matched'; draft: DraftFacts }
  | { status: 'uncertain' }
  /** `unclaimed`: a draft appeared in the window that fits no request at all
   *  ("Hi there", "Mt." for "Mount"), so it may well be this one's. */
  | { status: 'none'; unclaimed: boolean };

export const STATE_CODES: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO',
  connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC', florida: 'FL', georgia: 'GA',
  hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY',
  louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN',
  mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV',
  'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY',
  'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR',
  pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD',
  tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA',
  'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
};

/** Lowercase words only: no accents, punctuation or line breaks. */
function words(s: string): string {
  return ` ${s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}

/** The name the draft greets ("Hi Nina," -> "nina"), or null. */
function greeted(text: string): string | null {
  const first = text.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
  const m = /^(?:hi|hello|hey|dear)\s+([^,!:]{1,60})[,!:]/i.exec(first);
  return m ? words(m[1] as string) : null;
}

function inWindow(req: RequestFacts, draft: DraftFacts): boolean {
  const age = draft.date.getTime() - req.receivedAt.getTime();
  return age >= -CLOCK_SKEW_MS && age <= DRAFT_WINDOW_MS;
}

export function draftFits(req: RequestFacts, draft: DraftFacts): boolean {
  if (!inWindow(req, draft)) return false;

  const hello = greeted(draft.text);
  const full = words(req.name);
  const first = words(req.name.trim().split(/\s+/)[0] ?? '');
  if (!hello || full.trim() === '' || (hello !== full && hello !== first)) return false;

  const city = words(req.city);
  // The greeting is left out so a visitor called Austin doesn't "name" Austin.
  const rest = draft.text.trim().split('\n').slice(1).join('\n');
  if (city.trim() === '' || !words(rest).includes(city)) return false;

  // Store addresses carry "ST 12345". If there are any, ours must be one.
  const code = STATE_CODES[req.state.trim().toLowerCase()];
  const codes = [...draft.text.matchAll(/\b([A-Z]{2})\s+\d{5}\b/g)].map((m) => m[1]);
  return !(code && codes.length > 0 && !codes.includes(code));
}

/**
 * The draft for `target`, given every request that could be competing for it
 * (`requests` may include the target) and every Make draft.
 */
export function matchDraft(target: RequestFacts, requests: RequestFacts[], drafts: DraftFacts[]): DraftMatch {
  const fits = drafts.filter((d) => draftFits(target, d));
  const [draft] = fits;
  if (!draft) {
    const unclaimed = drafts.some((d) => inWindow(target, d) && !requests.some((r) => draftFits(r, d)));
    return { status: 'none', unclaimed };
  }
  const rival = requests.some((r) => r.messageId !== target.messageId && draftFits(r, draft));
  return fits.length === 1 && !rival ? { status: 'matched', draft } : { status: 'uncertain' };
}

// ---- Draft text ------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…', middot: '·', bull: '•',
};

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all;
    const n = e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
  });
}

/**
 * Plain text for Make's HTML drafts. mailparser's own conversion hard-wraps at
 * 80 columns, which would go out in the email. Link targets are written out so
 * the reviewer sees where each one goes.
 */
export function htmlToPlain(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/\r?\n/g, ' ')
    .replace(/<a\b[^>]*?href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_a, href: string, label: string) => {
      const shown = label.replace(/<[^>]+>/g, '').trim();
      const target = href.replace(/^(mailto|tel):/i, '');
      return shown === target || shown === href ? shown : `${shown} (${target})`;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_all, items: string) => {
      let n = 0;
      return `${items.replace(/<li\b[^>]*>\s*(<p\b[^>]*>)?/gi, () => `\n${++n}. `)}\n\n`;
    })
    .replace(/<li\b[^>]*>\s*(<p\b[^>]*>)?/gi, '\n- ')
    .replace(/<\/(p|div|h[1-6]|ul|ol)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');
  return decode(text)
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
