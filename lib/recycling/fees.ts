// lib/recycling/fees.ts
//
// REA-5: what Best Buy and Staples charge in the visitor's state, shown on the
// card because Make's prompt has Staples monitors and Best Buy TVs/monitors
// wrong. COPIED from ewaste-dir src/lib/dropOffGuide.ts at 5deac0a (ED-5,
// fees checked 2026-12-25). That file is the source: change it there first.

type Store = 'Best Buy' | 'Staples';

interface Terms {
  fee?: number;
  per?: 'visit';
  freeIn?: string[];
  giftCardIn?: string[];
  onlyIn?: string[];
  notIn?: string[];
  scope?: string;
  limit?: string;
}

const BEST_BUY_SCREEN = { fee: 29.99, giftCardIn: ['michigan', 'pennsylvania', 'wisconsin'] };
const STAPLES_FREE_STATES = [
  'california', 'connecticut', 'illinois', 'new-jersey', 'new-york',
  'north-carolina', 'pennsylvania', 'rhode-island',
];

const DEVICES: Record<string, { name: string; takes: Partial<Record<Store, Terms>> }> = {
  tv: {
    name: 'TV',
    takes: {
      'Best Buy': { ...BEST_BUY_SCREEN, freeIn: ['california', 'connecticut', 'hawaii'], limit: 'flat screens up to 50 inches, tube TVs up to 31' },
    },
  },
  monitor: {
    name: 'Monitor',
    takes: {
      'Best Buy': { ...BEST_BUY_SCREEN, freeIn: ['california'], notIn: ['connecticut'], limit: 'up to 50 inches' },
      Staples: { fee: 29.99, freeIn: STAPLES_FREE_STATES, limit: 'up to 49 inches' },
    },
  },
  laptop: { name: 'Computer/laptop', takes: { 'Best Buy': {}, Staples: {} } },
  phone: { name: 'Phone/tablet', takes: { 'Best Buy': {}, Staples: {} } },
  printer: { name: 'Printer', takes: { 'Best Buy': {}, Staples: { fee: 9.99, freeIn: STAPLES_FREE_STATES } } },
  cables: { name: 'Cables', takes: { 'Best Buy': {}, Staples: {} } },
  battery: {
    name: 'Loose batteries',
    takes: {
      Staples: { fee: 2.99, per: 'visit', freeIn: ['california', 'illinois', 'minnesota', 'new-york', 'vermont'] },
      'Best Buy': { onlyIn: ['california', 'new-york'], scope: 'small rechargeables only' },
    },
  },
};

/** The form's device checkboxes -> guide devices. */
const FORM_DEVICES: Record<string, string[]> = {
  'TVs/Monitors': ['tv', 'monitor'],
  'Computers/Laptops': ['laptop'],
  'Phones/Tablets': ['phone'],
  Printers: ['printer'],
  Cables: ['cables'],
  Batteries: ['battery'],
};

function price(terms: Terms | undefined, state: string): string {
  if (!terms || (terms.onlyIn && !terms.onlyIn.includes(state)) || terms.notIn?.includes(state)) {
    return 'not accepted';
  }
  const amount = terms.freeIn?.includes(state) ? 0 : terms.fee ?? 0;
  let out = amount === 0 ? 'free' : `$${amount.toFixed(2)} ${terms.per === 'visit' ? 'a visit' : 'each'}`;
  if (amount > 0 && terms.giftCardIn?.includes(state)) out += ' ($30 gift card back)';
  const notes = [terms.scope, terms.limit].filter(Boolean).join(', ');
  return notes ? `${out}, ${notes}` : out;
}

/** Make's wrong facts are about screens, so any mention of one counts. */
const SCREEN = /\b(tvs?|televisions?|monitors?)\b/i;

/**
 * One line per device and store for the visitor's state. TVs and monitors are
 * added when the message or draft mentions one, and shown when nothing the
 * guide knows was ticked. Null for an unknown state.
 */
export function feeLines(
  stateName: string,
  devices: string[],
  states: Record<string, string>,
  mentioned = '',
): string | null {
  const key = stateName.trim().toLowerCase();
  if (!states[key]) return null;
  const state = key.replace(/ /g, '-');
  const ticked = devices.flatMap((d) => FORM_DEVICES[d] ?? []);
  const screens = ticked.length === 0 || SCREEN.test(mentioned) ? ['tv', 'monitor'] : [];
  const ids = [...new Set([...screens, ...ticked])];
  return ids
    .map((id) => {
      const d = DEVICES[id] as (typeof DEVICES)[string];
      return `${d.name}\n  Best Buy: ${price(d.takes['Best Buy'], state)}\n  Staples: ${price(d.takes.Staples, state)}`;
    })
    .join('\n');
}
