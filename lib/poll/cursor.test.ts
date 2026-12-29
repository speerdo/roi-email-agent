import { describe, it, expect } from 'vitest';
import { canSkipPoll } from './cursor.js';

const cursor = { lastUid: 100, uidValidity: 7, alertActive: false };
const quiet = { uidNext: 101, uidValidity: 7 };

describe('canSkipPoll', () => {
  it('skips a quiet mailbox', () => {
    expect(canSkipPoll(cursor, quiet)).toBe(true);
    expect(canSkipPoll({ ...cursor, cardsWaiting: false }, quiet)).toBe(true);
  });

  it('does not skip while a recycling card is waiting (REA-5)', () => {
    expect(canSkipPoll({ ...cursor, cardsWaiting: true }, quiet)).toBe(false);
  });
});
