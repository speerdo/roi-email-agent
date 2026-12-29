import { describe, it, expect } from 'vitest';
import { listBrands } from './index.js';
import { HUMAN_WORK_RULE, COLD_PITCH_SPAM_RULE } from './shared.js';

describe('shared prompt rules (REA-1)', () => {
  it('every brand prompt carries the cold-pitch rule', () => {
    for (const brand of listBrands()) expect(brand.systemPrompt, brand.id).toContain(COLD_PITCH_SPAM_RULE);
  });
  it('every directory brand carries the listing human-work rule', () => {
    // Yield to Freedom has no listings; its own, stricter rules are tested in
    // yieldtofreedom.test.ts.
    for (const brand of listBrands().filter((b) => b.id !== 'yieldtofreedom')) {
      expect(brand.systemPrompt, brand.id).toContain(HUMAN_WORK_RULE);
    }
  });
  it('the rules name the phrases seen in prod', () => {
    expect(HUMAN_WORK_RULE).toContain('right away');
    expect(COLD_PITCH_SPAM_RULE).toContain('Screenshot');
    expect(COLD_PITCH_SPAM_RULE).toContain('May I send the error report?');
  });
  it('the rules contain no em dashes (house style)', () => {
    expect(HUMAN_WORK_RULE + COLD_PITCH_SPAM_RULE).not.toMatch(/—/);
  });
});
