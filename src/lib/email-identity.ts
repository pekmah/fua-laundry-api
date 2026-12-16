export const normalizeEmail = (email: string) => email.trim().toLowerCase();

// Drizzle may wrap the SQLite trigger or unique-constraint error in `cause`.
export function isEmailConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (/email_identity_conflict|UNIQUE constraint failed: users\.email/i.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}
