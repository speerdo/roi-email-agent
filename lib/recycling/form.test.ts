import { describe, it, expect } from 'vitest';
import { formatRequest, parseRecyclingForm, spamReason } from './form.js';
import { feeLines } from './fees.js';
import { STATE_CODES } from './match.js';
import { formBody } from './testForm.js';

const reason = (over: Record<string, string>) => {
  const text = formBody(over);
  return spamReason(parseRecyclingForm(text), text);
};

describe('parseRecyclingForm', () => {
  it('reads the Web3Forms plain-text body', () => {
    expect(parseRecyclingForm(formBody())).toMatchObject({
      name: 'Pat Example', city: 'Kyle', state: 'Texas', zip: '78640', helpType: 'Schedule pickup',
      devices: ['TVs/Monitors'], message: 'A 70 inch tv not working', readable: true,
    });
  });

  it('keeps fields typed into the message inside the message', () => {
    const text = formBody({ zip_code: 'abc', message: 'hi\nzip_code  : 78640\ncity  : Austin' });
    const info = parseRecyclingForm(text);
    expect(info.zip).toBe('abc');
    expect(info.city).toBe('Kyle');
    expect(info.message).toContain('zip_code');
  });

  it('shows town, ZIP, drop-off or pickup, device and message, not email or phone', () => {
    const shown = formatRequest(parseRecyclingForm(formBody()));
    for (const s of ['Kyle, Texas', '78640', 'Schedule pickup', 'TVs/Monitors', 'A 70 inch tv']) {
      expect(shown).toContain(s);
    }
    expect(shown).not.toContain('pat@example.com');
    expect(shown).not.toContain('5550100000');
  });
});

describe('spamReason', () => {
  it('passes a normal request, including an email address in the message', () => {
    expect(reason({})).toBeNull();
    expect(reason({ message: 'reach me at jo@gmail.com' })).toBeNull();
    expect(reason({ message: '' })).toBeNull();
  });

  it.each([
    ['my homepage <a href="http://x.example/board.php">Lashay</a>'],
    ['see www.spam.example'],
    ['visit prismer.studio/bbs or cheap.xyz'],
  ])('rejects a link: %s', (message) => {
    expect(reason({ message })).toBe('link in message');
  });

  it('finds a link past the message cap', () => {
    expect(reason({ message: `${'a '.repeat(2000)}http://x.example` })).toBe('link in message');
  });

  it('rejects a ZIP that is not 5 digits', () => {
    for (const zip_code of ['', '7864', '78640-1234', 'Kw12 0dl']) {
      expect(reason({ zip_code })).toBe('ZIP is not 5 digits');
    }
  });

  it('rejects a blank or missing form_elapsed_ms', () => {
    expect(reason({ form_elapsed_ms: '' })).toBe('form_elapsed_ms missing');
    const text = formBody().replace(/^form_elapsed_ms.*\n/m, '');
    expect(spamReason(parseRecyclingForm(text), text)).toBe('form_elapsed_ms missing');
  });

  it('does not call an unreadable body spam (the template may have changed)', () => {
    const info = parseRecyclingForm('City: Kyle | State: Texas');
    expect(info.readable).toBe(false);
    expect(spamReason(info)).toBeNull();
  });
});

describe('feeLines', () => {
  const lines = (state: string, devices = ['TVs/Monitors']) => feeLines(state, devices, STATE_CODES) ?? '';

  it("corrects Make's two facts: Staples monitors and Best Buy screens are not free", () => {
    const texas = lines('Texas');
    expect(texas).toContain('TV\n  Best Buy: $29.99 each, flat screens up to 50 inches, tube TVs up to 31\n  Staples: not accepted');
    expect(texas).toContain('Monitor\n  Best Buy: $29.99 each, up to 50 inches\n  Staples: $29.99 each, up to 49 inches');
  });

  it('applies the state rules', () => {
    expect(lines('North Carolina')).toContain('Staples: free, up to 49 inches');
    expect(lines('California')).toContain('Best Buy: free');
    expect(lines('Connecticut')).toContain('Monitor\n  Best Buy: not accepted');
    expect(lines('Michigan')).toContain('$30 gift card back');
  });

  it('adds TV and monitor when the message or draft mentions one', () => {
    const only = feeLines('Indiana', ['Computers/Laptops'], STATE_CODES, 'I have an old flat screen tv');
    expect(only).toContain('TV\n  Best Buy: $29.99');
    expect(only).toContain('Computer/laptop');
    expect(feeLines('Indiana', ['Computers/Laptops'], STATE_CODES, 'old laptops')).not.toContain('Monitor');
  });

  it('shows TV and monitor when no known device is ticked, and nothing for an unknown state', () => {
    expect(lines('Texas', ['Other'])).toContain('Monitor');
    expect(feeLines('Ontario', [], STATE_CODES)).toBeNull();
  });
});
