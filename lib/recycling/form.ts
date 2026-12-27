// lib/recycling/form.ts
//
// REA-5: the RecycleOldTech city-page recycling form, as it arrives from
// Web3Forms: one `key  : value` line per field, in form order, with the
// visitor's free-text `message` last. Everything here is untrusted input.

/** What a recycling row keeps in email_queue.location_hint. */
export interface RecyclingInfo {
  kind: 'recycling_form';
  name: string;
  city: string;
  state: string;
  zip: string;
  helpType: string;
  devices: string[];
  message: string;
  /** null = the form_elapsed_ms field is absent. */
  formElapsedMs: string | null;
  /** False when the body doesn't look like the form at all. */
  readable: boolean;
  /** How the Make draft lookup ended, once the card goes out. */
  draft?: 'matched' | 'uncertain' | 'missing' | 'unavailable';
  /** The Sent folder already has mail to this visitor since the request. */
  answered?: boolean;
}

const MAX_FIELD = 200;
const MAX_MESSAGE = 1500;

export function parseRecyclingForm(text: string): RecyclingInfo {
  const body = text.replace(/\r/g, '');
  // Cut at the first `message :` so nothing typed into the message box can
  // pose as another field.
  const at = /^message[ \t]*:/m.exec(body);
  const head = at ? body.slice(0, at.index) : body;
  const message = at ? body.slice(at.index + at[0].length).trim() : '';

  const fields = new Map<string, string>();
  for (const m of head.matchAll(/^([a-z_]+)[ \t]*:[ \t]*(.*)$/gm)) {
    const key = m[1] as string;
    if (!fields.has(key)) fields.set(key, (m[2] as string).trim().slice(0, MAX_FIELD));
  }
  const get = (k: string) => fields.get(k) ?? '';

  return {
    kind: 'recycling_form',
    name: get('name').replace(/\s+/g, ' '),
    city: get('city'),
    state: get('state'),
    zip: get('zip_code'),
    helpType: get('help_type'),
    devices: get('devices').split(',').map((d) => d.trim()).filter(Boolean),
    message: message.slice(0, MAX_MESSAGE),
    formElapsedMs: fields.get('form_elapsed_ms') ?? null,
    readable: fields.has('zip_code') || fields.has('city') || fields.has('form_elapsed_ms'),
  };
}

export function isRecyclingInfo(v: unknown): v is RecyclingInfo {
  return typeof v === 'object' && v !== null && (v as { kind?: unknown }).kind === 'recycling_form';
}

// ---- Spam ------------------------------------------------------------------
// containsLink and isValidUsZip are copied from ewaste-dir src/lib/formSpam.ts
// (ED-11). The form runs them in the browser; a bot that POSTs straight to
// Web3Forms skips them, so they run here too.

const EMAIL_ADDRESS = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi;
const LINK =
  /(?:[a-z][a-z0-9+.-]*:\/\/|\bwww\.|<\/?a(?:\s+[a-z-]+\s*=|\s*>)|\bhref\s*=|\[\s*(?:url|link)\b|\b[a-z0-9][a-z0-9-]*\.(?:com|net|org|biz|xyz|ru|cn|io|uk|dev|cc|ws|vip|icu|tk|ml|cf|gq)\b)/i;

export function containsLink(text: string): boolean {
  if (!text) return false;
  return LINK.test(text.replace(EMAIL_ADDRESS, ' '));
}

/**
 * Why a submission gets no reply, or null. A body we can't read at all is NOT
 * spam: if the form template changes, real requests must still reach a card.
 * `fullText` is searched too, so a link can't hide past the message cap.
 */
export function spamReason(info: RecyclingInfo, fullText = ''): string | null {
  if (!info.readable) return null;
  const at = /^message[ \t]*:/m.exec(fullText);
  const message = at ? fullText.slice(at.index + at[0].length) : info.message;
  if (containsLink(message)) return 'link in message';
  if (!/^\d{5}$/.test(info.zip)) return 'ZIP is not 5 digits';
  if (!info.formElapsedMs) return 'form_elapsed_ms missing';
  return null;
}

// ---- Display ---------------------------------------------------------------

/** The request as shown on the card (and stored as body_snippet). */
export function formatRequest(info: RecyclingInfo, fallback = ''): string {
  if (!info.readable) return fallback || '(could not read the form)';
  return [
    `Town: ${info.city || '?'}, ${info.state || '?'}`,
    `ZIP: ${info.zip || '?'}`,
    `Wants: ${info.helpType || '?'}`,
    `Devices: ${info.devices.join(', ') || '(none ticked)'}`,
    `Name: ${info.name || '?'}`,
    '',
    `Message: ${info.message || '(none)'}`,
  ].join('\n');
}
