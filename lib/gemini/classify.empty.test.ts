// REA-8: an empty answer is flagged, so a mustReply brand can still card it.

import { describe, it, expect, vi } from 'vitest';

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = { generateContent: async () => ({ text: '' }) };
  },
}));
vi.mock('../env.js', () => ({ getEnv: () => ({ GEMINI_API_KEY: 'test', GEMINI_MODEL: 'test' }) }));

import { classifyAndDraft } from './index.js';

describe('classifyAndDraft', () => {
  it('flags an empty reply as unreadable', async () => {
    const out = await classifyAndDraft({ from: 'pat@example.com', subject: 's', snippet: 'b' });
    expect(out).toMatchObject({ category: 'other', should_reply: false, unreadable: true });
  });
});
