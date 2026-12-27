// lib/mail/links.ts
//
// Does a message link somewhere other than the brand's own site? Used to tell a
// note a person typed from marketing and automated mail (lib/brands/mustReply.ts).
// Anything doubtful is "not a link", because that answer leads to a card.

/** Links written with a scheme or "www.". */
const URL_PATTERN = /(?:https?:\/\/|www\.)[^\s<>"']+/gi;
/** Addresses are not links: every form message has an "email :" line. */
// Anchored to the start of a word, or a long unbroken string takes seconds.
const EMAIL_PATTERN = /(?<![^\s<>()[\]"',;:])[^\s<>()[\]"',;:]+@[a-z0-9.-]+/gi;
/** A domain typed without either, with its path if it has one. */
const BARE_PATTERN = /(?<![\w@.-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?![\w-]|\.[a-z0-9])(\/[^\s<>"']*)?/gi;

/** Endings that are not also words, so "cheapseo.com" counts without a path.
 *  The rest ("fine.it", "click the.link") need one. */
const PLAIN_ENDINGS = new Set(
  'com net org io biz xyz example uk ca au de fr nl ru cn ai gg ly pw tk cc ws eu nz ie za se ch pl br jp kr'.split(' '),
);

function isElsewhere(host: string, ownDomain: string): boolean {
  const name = host.toLowerCase().replace(/\.+$/, '');
  return name.includes('.') && name !== ownDomain && !name.endsWith(`.${ownDomain}`);
}

/** True when the URL can be read and points off our site. */
function urlLeadsElsewhere(url: string, ownDomain: string): boolean {
  const trimmed = url.replace(/[)\]}.,;:!?]+$/, '');
  try {
    const { hostname } = new URL(/^https?:/i.test(trimmed) ? trimmed : `http://${trimmed}`);
    // A missing space leaves punctuation in the host: "site.com,please".
    return isElsewhere(hostname.split(/[^a-z0-9.-]/i)[0] ?? '', ownDomain);
  } catch {
    return false;
  }
}

export function linksElsewhere(text: string, ownDomain: string): boolean {
  const own = ownDomain.toLowerCase();
  if ((text.match(URL_PATTERN) ?? []).some((url) => urlLeadsElsewhere(url, own))) return true;

  const rest = text.replace(URL_PATTERN, ' ').replace(EMAIL_PATTERN, ' ');
  for (const [found, path] of rest.matchAll(BARE_PATTERN)) {
    const host = path ? found.slice(0, -path.length) : found;
    const ending = host.slice(host.lastIndexOf('.') + 1);
    // "Thanks.Please" and "it.Com" are a missed space before a new sentence.
    if (ending !== ending.toLowerCase() && ending !== ending.toUpperCase()) continue;
    const hasPath = path !== undefined && path.length > 1;
    if ((hasPath || PLAIN_ENDINGS.has(ending.toLowerCase())) && isElsewhere(host, own)) return true;
  }
  return false;
}
