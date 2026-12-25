// lib/mail/address.ts
//
// Read the From / Reply-To address out of a parsed message.
//
// mailparser 3.15 (REA-3) returns NO address for a header it considers
// ambiguous, where older versions guessed one. That is right for security,
// but two cases need handling on our side:
//
//   1. `Jane @ Shop <jane@example.com>` - an unquoted "@" in the display name.
//      Common enough in real mail, and every mail client replies to the angle
//      address, so we read it too (only for that exact, unambiguous shape).
//   2. A Reply-To we still cannot read (`jane@gmail..com` typed into a web
//      form). It must NOT fall back to From: for Web3Forms that is the form
//      bot, and the customer would never get the reply.

import type { ParsedMail } from 'mailparser';

/** Stored in reply_to when a Reply-To names an address we cannot read.
 *  replyRecipient() refuses to send for it. */
export const UNREADABLE_REPLY_TO = '(unreadable Reply-To)';

export interface HeaderAddress {
  address: string | undefined;
  name: string | undefined;
  /** The header names an address, but not one we can safely use. */
  unreadable: boolean;
}

const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';

/** Plain display text followed by exactly one well-formed <address>. No
 *  quotes, comments, lists or groups: any of those stays unreadable. */
const DISPLAY_THEN_ANGLE_ADDR = new RegExp(
  `^[^<>"\\\\(),;:]*<(${ATOM}(?:\\.${ATOM})*@${LABEL}(?:\\.${LABEL})+)>$`,
);

export function readHeaderAddress(parsed: ParsedMail, header: 'from' | 'reply-to'): HeaderAddress {
  const first = (header === 'from' ? parsed.from : parsed.replyTo)?.value?.[0];
  const found: HeaderAddress = { address: first?.address, name: first?.name, unreadable: false };
  // A `:` makes the parser read a group with no address of its own (`mailto:x@y`,
  // `Jane: Owner <x@y>`). Those are unreadable too, not a reason to use From.
  if (first?.address) return found;

  // The first occurrence, which is the one mailparser reads.
  const line = parsed.headerLines.find((h) => h.key === header)?.line ?? '';
  const value = line.replace(/\r?\n(?=[ \t])/g, '').replace(/^[^:]*:/, '').trim();
  if (!value.includes('@') && !first?.name.includes('@')) return found;

  const angle = DISPLAY_THEN_ANGLE_ADDR.exec(value)?.[1];
  if (!angle) return { ...found, unreadable: true };
  // mailparser hands the whole header back as the name; keep the display part.
  return { address: angle, name: first?.name.replace(/\s*<[^<>]*>$/, ''), unreadable: false };
}
