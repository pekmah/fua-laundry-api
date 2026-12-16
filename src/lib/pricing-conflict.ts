// Drizzle can wrap SQLite's unique-index error in a nested cause.
export function isPricingConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    if (/UNIQUE constraint failed.*(?:laundry_categories_(?:owner|branch)_name_unique|laundry_categories\.(?:owner_id|branch_id))/i.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}
