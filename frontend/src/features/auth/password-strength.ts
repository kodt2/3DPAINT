/**
 * Simple password strength gauge for the registration form (step 3c.7b-4a).
 *
 * Purely local — nothing leaves the browser, no heavy dictionary library.
 * Aligned with the Auth service's policy (MinLength = 10, common-password
 * list enforced on the server). Because the client does not ship the server's
 * common-password list, the strongest level is «Сильный» (never «Надёжно»):
 * the indicator must not promise what only the server can confirm.
 * Never blocks form submission.
 */

export type PasswordStrengthLevel = 0 | 1 | 2 | 3 | 4;

export interface PasswordStrength {
  /** 0 = empty, 1..4 = weak..strong. */
  level: PasswordStrengthLevel;
  /** Visible text caption (never conveyed by colour alone). */
  label: string;
}

const LABELS: Record<PasswordStrengthLevel, string> = {
  0: '',
  1: 'Слабый',
  2: 'Средний',
  3: 'Хороший',
  4: 'Сильный',
};

/**
 * Auth service enforces MinLength = 10 (Options/PasswordPolicyOptions.cs).
 * Anything shorter can only reach level 1 regardless of character classes.
 */
export const PASSWORD_MIN_LENGTH = 10;

export function evaluatePasswordStrength(password: string): PasswordStrength {
  if (password.length === 0) return { level: 0, label: LABELS[0] };
  if (password.length < PASSWORD_MIN_LENGTH) {
    return { level: 1, label: 'Короткий (минимум 10 символов)' };
  }

  let classes = 0;
  if (/[a-zа-яё]/.test(password)) classes += 1;
  if (/[A-ZА-ЯЁ]/.test(password)) classes += 1;
  if (/\d/.test(password)) classes += 1;
  if (/[^a-zA-Zа-яА-ЯёЁ0-9\s]/.test(password)) classes += 1;

  // 10+ chars with a single character class stays weak; diversity and extra
  // length step through the remaining levels.
  let level: PasswordStrengthLevel;
  if (classes <= 1) level = 1;
  else if (classes === 2 && password.length < 14) level = 2;
  else if (classes >= 3 && password.length >= 12) level = 4;
  else level = 3;

  return { level, label: LABELS[level] };
}
