import { describe, expect, it } from 'vitest';

import { ContactError, MAX_API_FIELDS, normalizeFieldInput } from './contacts';

describe('normalizeFieldInput', () => {
  it('returns null when fields were not sent', () => {
    expect(normalizeFieldInput(undefined)).toBeNull();
    expect(normalizeFieldInput(null)).toBeNull();
  });

  it('trims names and values and drops empties', () => {
    expect(
      normalizeFieldInput({ ' City ': ' Pune ', Stage: '', 'Buy chance': 80, Paid: false, x: null })
    ).toEqual({ City: 'Pune', 'Buy chance': '80', Paid: 'false' });
  });

  it('rejects arrays, nested values and too many fields', () => {
    expect(() => normalizeFieldInput(['a'])).toThrow(ContactError);
    expect(() => normalizeFieldInput({ a: { b: 1 } })).toThrow(ContactError);
    const many = Object.fromEntries(
      Array.from({ length: MAX_API_FIELDS + 1 }, (_, i) => [`f${i}`, 'v'])
    );
    expect(() => normalizeFieldInput(many)).toThrow(ContactError);
  });

  it('caps very long values', () => {
    const out = normalizeFieldInput({ Note: 'x'.repeat(5000) });
    expect(out?.Note.length).toBe(1000);
  });
});
