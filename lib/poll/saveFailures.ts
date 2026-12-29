// lib/poll/saveFailures.ts
//
// REA-11: how many polls in a row one email has failed to save. Kept in
// alert_state (one row per failing UID) so the count survives between
// serverless runs without a schema change.

import { loadAlertState, saveAlertState } from '../alerts.js';

export const MAX_SAVE_ATTEMPTS = 3;

/** Count this failed save and return the new total. */
export async function countSaveFailure(cursorKey: string, uid: number, messageId: string): Promise<number> {
  const key = `save-fail:${cursorKey}:${uid}`;
  // Guards against a reused UID inheriting another email's count.
  const fingerprint = messageId.replaceAll('\u0000', '').slice(0, 200);
  const now = new Date();
  try {
    const prior = await loadAlertState(key);
    const same = prior?.fingerprint === fingerprint ? prior : null;
    const attempts = (same?.occurrences ?? 0) + 1;
    await saveAlertState(key, {
      fingerprint,
      occurrences: attempts,
      firstSeenAt: same?.firstSeenAt ?? now,
      now,
      postedNow: false,
    });
    return attempts;
  } catch (err) {
    // Uncounted: the email is simply retried again.
    console.warn('[poll] save-failure count unavailable:', (err as Error).message);
    return 1;
  }
}
