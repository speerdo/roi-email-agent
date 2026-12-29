// lib/poll/spam.ts
//
// REA-11: the form relay's mail sometimes lands in Spam. Read it from there
// through the normal pipeline. Spam UIDs are numbered apart from INBOX ones,
// so the folder has its own cursor. Nothing is marked read or moved.

import type { ImapFlow } from 'imapflow';
import { fetchSinceUid, findSpamFolder, isFormRelaySender, FORM_RELAY_FROM } from '../imap.js';
import type { BrandProfile } from '../brands/index.js';
import { newRunSummary, type RunSummary } from '../logging.js';
import { incrementalPolicy, loadSyncState, saveSyncState, runBatch, type CardPoster } from './runner.js';

/** On top of the INBOX batch, so kept small. */
const SPAM_BATCH_LIMIT = 5;

export const spamSyncKey = (brand: BrandProfile): string => `${brand.id}:Spam`;

function addTo(total: RunSummary, part: RunSummary): void {
  total.processed += part.processed;
  total.classifiedByGemini += part.classifiedByGemini;
  for (const key of ['byCategory', 'bySkipReason', 'byStatus'] as const) {
    for (const [name, n] of Object.entries(part[key])) total[key][name] = (total[key][name] ?? 0) + n;
  }
  total.errors.push(...part.errors.map((e) => ({ ...e, message: `(Spam folder) ${e.message}` })));
  total.filterDriftWarnings.push(...part.filterDriftWarnings);
}

/** Returns the Spam cursor after this pass, or null when there is no Spam folder. */
export async function pollSpamFolder(
  client: ImapFlow,
  brand: BrandProfile,
  summary: RunSummary,
  cardPoster: CardPoster,
  since: Date,
): Promise<number | null> {
  const folder = await findSpamFolder(client);
  if (!folder) {
    console.warn(`[poll] ${brand.id} has no Spam folder`);
    return null;
  }
  const key = spamSyncKey(brand);
  const { lastUid } = await loadSyncState(key);
  const spam = newRunSummary(key, 'incremental', lastUid);
  let cursor = lastUid;
  try {
    const messages = fetchSinceUid(client, folder, lastUid, { limit: SPAM_BATCH_LIMIT, since, from: FORM_RELAY_FROM });
    await runBatch(messages, client, folder, incrementalPolicy, spam, cardPoster, brand,
      (msg) => isFormRelaySender(msg.fromAddr));
  } finally {
    // Also on a mid-batch throw: keep what was saved.
    addTo(summary, spam);
    if (spam.highestPersistedUid !== null && spam.highestPersistedUid > lastUid) {
      await saveSyncState(key, spam.highestPersistedUid);
      cursor = spam.highestPersistedUid;
    }
  }
  return cursor;
}
