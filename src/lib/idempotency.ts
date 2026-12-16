export const idempotencyKeyPattern = /^[A-Za-z0-9_-]{16,80}$/;
export const abandonedRequestHash = "abandoned";

export function scopedOperationId(userId: number, operation: string, key: string) {
  return `${userId}:${operation}:${key}`;
}
