import { describe, expect, it } from 'vitest';
import { PASSWORD_MIN_LENGTH, evaluatePasswordStrength } from './password-strength';

describe('evaluatePasswordStrength', () => {
  it('returns level 0 with an empty label for an empty string', () => {
    expect(evaluatePasswordStrength('')).toEqual({ level: 0, label: '' });
  });

  it('keeps anything shorter than the server minimum (10) at level 1', () => {
    const result = evaluatePasswordStrength('Aa1!56789');
    expect('Aa1!56789'.length).toBe(PASSWORD_MIN_LENGTH - 1);
    expect(result.level).toBe(1);
    expect(result.label).toContain('10');
  });

  it('rates 10+ characters of a single class as level 1 (weak)', () => {
    expect(evaluatePasswordStrength('abcdefghij')).toEqual({ level: 1, label: 'Слабый' });
    expect(evaluatePasswordStrength('1234567890')).toEqual({ level: 1, label: 'Слабый' });
  });

  it('rates 10–13 chars with 2 classes as level 2 (medium)', () => {
    expect(evaluatePasswordStrength('abcdef1234')).toEqual({ level: 2, label: 'Средний' });
  });

  it('rates 14+ chars with 2 classes or 10–11 chars with 3+ classes as level 3 (good)', () => {
    expect(evaluatePasswordStrength('abcdef12345678')).toEqual({ level: 3, label: 'Хороший' });
    expect(evaluatePasswordStrength('Abcdef123!')).toEqual({ level: 3, label: 'Хороший' });
  });

  it('rates 12+ chars with 3+ classes as level 4 (strong, never promises server clearance)', () => {
    const result = evaluatePasswordStrength('Str0ng-Passw0rd!');
    expect(result).toEqual({ level: 4, label: 'Сильный' });
    expect(result.label).not.toMatch(/над[её]ж/i);
  });
});
