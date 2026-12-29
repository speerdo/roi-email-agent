import { describe, it, expect } from 'vitest';
import { draftFits, htmlToPlain, matchDraft, type DraftFacts, type RequestFacts } from './match.js';

const T0 = Date.parse('2026-12-27T13:00:00Z');
const at = (s: number) => new Date(T0 + s * 1000);

const req = (id: string, name: string, city: string, state: string, s = 0): RequestFacts =>
  ({ messageId: id, receivedAt: at(s), name, city, state });

const draft = (uid: number, first: string, town: string, st: string, s: number): DraftFacts => ({
  uid,
  date: at(s),
  text: `Hi ${first},\n\nHere are the best options near ${town}:\n\nBest Buy\n1 Main St, ${town}, ${st} 27896\n\nBest,\nAdam`,
});

const nina = req('a', 'Nina S Example', 'Wilson', 'North Carolina');
const ninaDraft = draft(1, 'Nina', 'Wilson', 'NC', 14);

describe('draftFits', () => {
  it('accepts the draft written for the request', () => {
    expect(draftFits(nina, ninaDraft)).toBe(true);
  });

  it('accepts a town that only appears as "City of X", across a line break', () => {
    const d = { uid: 2, date: at(15), text: 'Hi Bev,\n\n1. City of\nKyle / Local Program' };
    expect(draftFits(req('k', 'Bev Example', 'Kyle', 'Texas'), d)).toBe(true);
  });

  it.each([
    ['another name', draft(2, 'Nora', 'Wilson', 'NC', 14)],
    ['another town', draft(2, 'Nina', 'Raleigh', 'NC', 14)],
    ['the same town in another state', draft(2, 'Nina', 'Wilson', 'OK', 14)],
    ['written before the request', draft(2, 'Nina', 'Wilson', 'NC', -600)],
    ['written too long after', draft(2, 'Nina', 'Wilson', 'NC', 3600)],
  ])('rejects a draft with %s', (_, d) => {
    expect(draftFits(nina, d)).toBe(false);
  });

  it('time alone is never enough', () => {
    expect(draftFits(nina, { uid: 3, date: at(10), text: 'Hello,\n\nThanks for your request.' })).toBe(false);
  });

  it('does not take the greeting as the town', () => {
    const d = { uid: 4, date: at(10), text: 'Hi Austin,\n\nHere are some options.' };
    expect(draftFits(req('x', 'Austin Example', 'Austin', 'Texas'), d)).toBe(false);
  });

  it('allows the 29 minutes one real draft took', () => {
    expect(draftFits(nina, draft(5, 'Nina', 'Wilson', 'NC', 29 * 60))).toBe(true);
  });
});

describe('matchDraft: two requests close together never swap answers', () => {
  const bev = req('b', 'Bev Example', 'Kyle', 'Texas', 5);
  const bevDraft = draft(2, 'Bev', 'Kyle', 'TX', 20);
  const uidFor = (r: RequestFacts, all: RequestFacts[], drafts: DraftFacts[]) => {
    const m = matchDraft(r, all, drafts);
    return m.status === 'matched' ? m.draft.uid : m.status;
  };

  it('gives each its own, whatever order they are listed in', () => {
    for (const requests of [[nina, bev], [bev, nina]]) {
      for (const drafts of [[ninaDraft, bevDraft], [bevDraft, ninaDraft]]) {
        expect(uidFor(nina, requests, drafts)).toBe(1);
        expect(uidFor(bev, requests, drafts)).toBe(2);
      }
    }
  });

  it('gives neither the other one when its own draft is missing', () => {
    expect(uidFor(nina, [nina, bev], [bevDraft])).toBe('none');
    expect(uidFor(bev, [nina, bev], [ninaDraft])).toBe('none');
  });

  it('is uncertain when two drafts fit one request', () => {
    expect(uidFor(nina, [nina], [ninaDraft, draft(4, 'Nina', 'Wilson', 'NC', 40)])).toBe('uncertain');
  });

  const twin = req('c', 'Nina Other', 'Wilson', 'North Carolina', 60);

  it('is uncertain for two same-name, same-town requests with one draft', () => {
    expect(uidFor(nina, [nina, twin], [draft(3, 'Nina', 'Wilson', 'NC', 75)])).toBe('uncertain');
    expect(uidFor(twin, [nina, twin], [draft(3, 'Nina', 'Wilson', 'NC', 75)])).toBe('uncertain');
  });

  it('stays uncertain for both when each has a draft', () => {
    const drafts = [ninaDraft, draft(3, 'Nina', 'Wilson', 'NC', 75)];
    expect(uidFor(nina, [nina, twin], drafts)).toBe('uncertain');
    expect(uidFor(twin, [nina, twin], drafts)).toBe('uncertain');
  });
});

describe('matchDraft: a draft that fits no request', () => {
  const stray = (text: string, s = 20): DraftFacts => ({ uid: 9, date: at(s), text });
  const mountAiry = req('m', 'Nina Example', 'Mount Airy', 'North Carolina');

  it.each([
    ['greets "Hi there"', nina, stray('Hi there,\n\nOptions near Wilson, NC 27896.')],
    ['shortens the town', mountAiry, stray('Hi Nina,\n\nOptions near Mt. Airy, NC 27030.')],
  ])('is reported as unclaimed when it %s', (_, target, d) => {
    expect(matchDraft(target, [target], [d])).toEqual({ status: 'none', unclaimed: true });
  });

  it('is not unclaimed when it fits another request', () => {
    const bev = req('b', 'Bev Example', 'Kyle', 'Texas', 5);
    expect(matchDraft(nina, [nina, bev], [draft(2, 'Bev', 'Kyle', 'TX', 20)]))
      .toEqual({ status: 'none', unclaimed: false });
  });

  it('is not unclaimed when written outside the window', () => {
    expect(matchDraft(nina, [nina], [stray('Hi there,', 3600)])).toEqual({ status: 'none', unclaimed: false });
  });
});

describe('htmlToPlain', () => {
  it('keeps paragraphs and lists without hard-wrapping', () => {
    const long = 'word '.repeat(40).trim();
    const html = `<p>Hi Nina,</p>\n<p>${long}</p>\n<ul>\n<li><p>Best Buy<br>1 Main St</p>\n</li>\n</ul>\n<p>Town&#39;s &amp; county&#x27;s</p>`;
    expect(htmlToPlain(html)).toBe(`Hi Nina,\n\n${long}\n\n- Best Buy\n1 Main St\n\nTown's & county's`);
  });

  it('numbers an ordered list', () => {
    expect(htmlToPlain('<ol><li><p>One</p></li><li><p>Two</p></li></ol>')).toBe('1. One\n\n2. Two');
  });

  it('writes out where a link goes', () => {
    expect(htmlToPlain('<p><a href="https://evil.example/x">recycleoldtech.com</a></p>'))
      .toBe('recycleoldtech.com (https://evil.example/x)');
  });
});
