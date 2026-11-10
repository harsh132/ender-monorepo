/**
 * Password strength for the onboarding meter. Ender's `src/lib/wallet/password.ts`.
 *
 * A heuristic, not a real strength estimator: it has no dictionary or leak corpus, so it cannot
 * see that "Password123!" is weak in practice. It keeps out the obviously bad end of the range. If
 * this wallet is to hold meaningful funds, replace it with zxcvbn.
 */

export const MIN_PASSWORD_LENGTH = 8;

export type PasswordStrength = {
  /** 0 to 4. Below 2 is refused. */
  score: 0 | 1 | 2 | 3 | 4;
  label: 'Too short' | 'Weak' | 'Fair' | 'Good' | 'Strong';
  /** The next step to make it stronger, or null. */
  hint: string | null;
};

export const scorePassword = (password: string): PasswordStrength => {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return { score: 0, label: 'Too short', hint: `Use at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;

  // Length counts most: a long passphrase beats a short scrambled string.
  let raw = 0;
  if (password.length >= 12) raw += 1;
  if (password.length >= 16) raw += 1;
  if (classes >= 2) raw += 1;
  if (classes >= 3) raw += 1;
  // Obvious low-entropy shapes: one class only, or a short run repeated.
  if (classes === 1 || /^(.{1,3})\1+$/.test(password)) raw = Math.max(0, raw - 1);

  const score = Math.min(4, Math.max(1, raw)) as 1 | 2 | 3 | 4;
  const label = (['Weak', 'Weak', 'Fair', 'Good', 'Strong'] as const)[score];
  const hint = password.length < 12 ? 'Longer is stronger: aim for 12 or more characters.' : classes < 3 ? 'Mix in uppercase, numbers or symbols.' : null;
  return { score, label, hint };
};

/** The vault refuses a password below this. */
export const isAcceptablePassword = (password: string): boolean => password.length >= MIN_PASSWORD_LENGTH && scorePassword(password).score >= 2;
