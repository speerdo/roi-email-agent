import { describe, it, expect } from 'vitest';
import { buildCardPayload, buildResolvedCardPayload, type CardRow } from './rest.js';

// recipientDisplay reads process.env.EMAIL_USER; set it for these tests so
// the "Reply to" field resolves deterministically.
process.env.EMAIL_USER = 'hello@recycleoldtech.com';

interface CardPayload {
  embeds: Array<{
    title: string;
    description?: string;
    color: number;
    fields: Array<{ name: string; value: string; inline: boolean }>;
  }>;
  components: Array<{
    type: number;
    components: Array<{ type: number; label: string; custom_id: string; style: number }>;
  }>;
}

function payload(p: ReturnType<typeof buildCardPayload>): CardPayload {
  return p as unknown as CardPayload;
}

function sampleRow(overrides: Partial<CardRow> = {}): CardRow {
  return {
    id: '550e8400-e29b-41d4-a716-446655440000',
    fromAddr: 'someone@example.com',
    fromName: 'Someone',
    replyTo: null,
    subject: 'Please list us',
    category: 'listing_request',
    draftReply: 'Hi, head to https://recycleoldtech.com/claims to submit.',
    bodySnippet: "Hi, I'd like to be added to your directory of recyclers.",
    receivedAt: new Date('2026-06-20T12:00:00Z'),
    routing: null,
    ...overrides,
  };
}

describe('buildCardPayload', () => {
  it('produces an embed + one action row with 3 buttons (Approve/Edit/Reject)', () => {
    const p = payload(buildCardPayload(sampleRow()));
    expect(Array.isArray(p.embeds)).toBe(true);
    expect(p.embeds).toHaveLength(1);
    expect(Array.isArray(p.components)).toBe(true);
    expect(p.components).toHaveLength(1);
    const row = p.components[0]!;
    expect(row.type).toBe(1); // ACTION_ROW
    expect(row.components).toHaveLength(3);
    expect(row.components.map((b) => b.label)).toEqual(['Approve', 'Edit', 'Reject']);
    row.components.forEach((b) => expect(b.type).toBe(2)); // BUTTON
    row.components.forEach((b) => {
      expect(b.custom_id).toMatch(/^(approve|edit|reject):550e8400-e29b-41d4-a716-446655440000$/);
    });
  });

  it('embed includes Reply to, Category, Received, Original email fields, draft in the description code block', () => {
    const p = payload(buildCardPayload(sampleRow()));
    const embed = p.embeds[0]!;
    expect(embed.title).toBe('Please list us');
    expect(embed.description).toContain('```');
    expect(embed.description).toContain('recycleoldtech.com/claims');
    const byName = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
    // From display name is kept when the reply goes to From — it belongs
    // to the actual recipient there.
    expect(byName['Reply to']).toBe('Someone <someone@example.com>');
    expect(byName['Category']).toBe('listing_request');
    expect(byName['Received']).toContain('2026-06-20');
    expect(byName['Original email']).toContain('```');
    expect(byName['Original email']).toContain('added to your directory');
  });

  it('handles missing name (Reply to shows bare address)', () => {
    const p = payload(buildCardPayload(sampleRow({ fromName: null })));
    const embed = p.embeds[0]!;
    const byName = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
    expect(byName['Reply to']).toBe('someone@example.com');
  });

  it('renders "via" annotation when Reply-To reroutes the reply (Web3Forms)', () => {
    const p = payload(
      buildCardPayload(
        sampleRow({ fromName: 'Notifications', fromAddr: 'notify@web3forms.com', replyTo: 'fcrman@aol.com' }),
      ),
    );
    const byName = Object.fromEntries(p.embeds[0]!.fields.map((f) => [f.name, f.value]));
    expect(byName['Reply to']).toBe('fcrman@aol.com (via notify@web3forms.com)');
  });

  it('renders a no-reply-target marker when From is a noreply address', () => {
    const p = payload(buildCardPayload(sampleRow({ fromAddr: 'noreply@example.com' })));
    const byName = Object.fromEntries(p.embeds[0]!.fields.map((f) => [f.name, f.value]));
    expect(byName['Reply to']).toContain('no reply target');
  });

  it('includes a Routing field for recycling_help when routing is set', () => {
    const p = payload(
      buildCardPayload(
        sampleRow({
          fromName: 'Kevin',
          fromAddr: 'troskoskiki83@gmail.com',
          category: 'recycling_help',
          routing: 'Greencastle, PA -> /states/pennsylvania/greencastle',
        }),
      ),
    );
    const byName = Object.fromEntries(p.embeds[0]!.fields.map((f) => [f.name, f.value]));
    expect(byName['Routing']).toBe('Greencastle, PA -> /states/pennsylvania/greencastle');
  });

  it('omits the Routing field when routing is null (non-recycling_help categories)', () => {
    const p = payload(buildCardPayload(sampleRow()));
    const names = p.embeds[0]!.fields.map((f) => f.name);
    expect(names).not.toContain('Routing');
  });

  it('handles empty draft and empty snippet (renders placeholders)', () => {
    const p = payload(buildCardPayload(sampleRow({ draftReply: null, bodySnippet: null })));
    const embed = p.embeds[0]!;
    expect(embed.description).toBe('*(no draft)*');
    const byName = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
    expect(byName['Original email']).toBe('*(no content)*');
  });

  it('does not truncate drafts well under the 4096-char description limit', () => {
    const draft = 'x'.repeat(2000); // exceeds the old 1024 field cap, well under 4096
    const p = payload(buildCardPayload(sampleRow({ draftReply: draft })));
    const embed = p.embeds[0]!;
    expect(embed.description).not.toContain('…');
    expect(embed.description).toContain(draft);
  });

  it('truncates a draft that exceeds the 4096-char description limit', () => {
    const long = 'x'.repeat(5000);
    const p = payload(buildCardPayload(sampleRow({ draftReply: long })));
    const embed = p.embeds[0]!;
    expect(embed.description!.length).toBeLessThanOrEqual(4096);
    expect(embed.description).toContain('…\n```');
  });

  it('truncates an original-email snippet that exceeds the 1024-char field limit', () => {
    const long = 'x'.repeat(2000);
    const p = payload(buildCardPayload(sampleRow({ bodySnippet: long })));
    const embed = p.embeds[0]!;
    const byName = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
    const snippet = byName['Original email'] ?? '';
    expect(snippet.length).toBeLessThanOrEqual(1024);
    expect(snippet).toContain('…\n```');
  });
});

describe('buildResolvedCardPayload', () => {
  it('strips the action-row components (empty array) after action', () => {
    const p = payload(buildResolvedCardPayload(sampleRow(), 'sent') as ReturnType<typeof buildCardPayload>);
    expect(p.components).toEqual([]);
    expect(p.embeds[0]!.description).toContain('Sent');
  });

  it('marks send_failed in red with a warning', () => {
    const p = payload(buildResolvedCardPayload(sampleRow(), 'send_failed') as ReturnType<typeof buildCardPayload>);
    const embed = p.embeds[0]!;
    expect(embed.description).toContain('Send failed');
    expect(embed.color).toBe(0xb91c1c); // red
  });

  it('sent_edited distinguishes from plain sent', () => {
    const p = payload(buildResolvedCardPayload(sampleRow(), 'sent_edited') as ReturnType<typeof buildCardPayload>);
    expect(p.embeds[0]!.description).toContain('edited');
  });

  it('keeps the draft and original email visible after resolution', () => {
    const p = payload(buildResolvedCardPayload(sampleRow(), 'sent') as ReturnType<typeof buildCardPayload>);
    const embed = p.embeds[0]!;
    expect(embed.description).toContain('recycleoldtech.com/claims');
    const byName = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
    expect(byName['Original email']).toContain('added to your directory');
  });
});
describe('recycling request cards (REA-5)', () => {
  const info = {
    kind: 'recycling_form' as const, name: 'Pat', city: 'Kyle', state: 'Texas', zip: '78640',
    helpType: 'Schedule pickup', devices: ['TVs/Monitors'], message: '', formElapsedMs: '5', readable: true,
  };
  const row = (over: Partial<CardRow> = {}) => sampleRow({
    fromAddr: 'notify@web3forms.com', replyTo: 'pat@example.com', category: 'recycling_request',
    subject: 'Recycling request from Kyle, Texas', recycling: { ...info, draft: 'matched' }, ...over,
  });
  const field = (p: CardPayload, name: string) => p.embeds[0]?.fields.find((f) => f.name.startsWith(name))?.value;
  const approve = (p: CardPayload) => p.components[0]?.components[0] as { disabled?: boolean; label: string };

  it('shows the request, the state fees and the buttons, addressed to the visitor', () => {
    const p = payload(buildCardPayload(row()));
    expect(field(p, 'Reply to')).toBe('pat@example.com (via notify@web3forms.com)');
    expect(field(p, 'Store fees in Texas')).toContain('Staples: $29.99 each');
    expect(p.components[0]?.components.map((c) => c.label)).toEqual(['Approve', 'Edit', 'Reject']);
    expect(approve(p).disabled).toBeUndefined();
  });

  it('disables Approve and says why when there is no draft', () => {
    const p = payload(buildCardPayload(row({ draftReply: null, recycling: { ...info, draft: 'missing' } })));
    expect(approve(p).disabled).toBe(true);
    expect(field(p, '⚠️')).toContain('Make may have answered on its own');
  });

  it('keeps untrusted text from pinging or hiding links', () => {
    const p = buildCardPayload(row({
      draftReply: 'x ``` [click](http://evil.example) <@1> ```',
      bodySnippet: '````[a](http://b.example)',
      subject: 'Recycling request from [x](http://evil.example), Texas',
    }));
    const embed = payload(p).embeds[0]!;
    for (const block of [embed.description!, field(payload(p), 'Request')!]) {
      expect(block.slice(3, -3)).not.toContain('```');
    }
    expect(embed.title).not.toContain('](');
    expect((p as { allowed_mentions?: unknown }).allowed_mentions).toEqual({ parse: [] });
  });

  it('stays within Discord’s 6000-character embed limit', () => {
    const long = 'y '.repeat(4000);
    const p = payload(buildCardPayload(row({ draftReply: long, bodySnippet: long })));
    const e = p.embeds[0]!;
    const total = e.title.length + e.description!.length + e.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
    expect(total).toBeLessThanOrEqual(6000);
  });
});
