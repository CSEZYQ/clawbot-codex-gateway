import type { ContextTokenRecord } from "./types.js";

export const contextTokenMaxAgeMs = 23 * 60 * 60 * 1000;

export function latestContextToken(records: Record<string, ContextTokenRecord>, accountId: string): ContextTokenRecord | undefined {
  return Object.values(records)
    .filter((record) => record.accountId === accountId)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
}

export function latestUsableContextToken(
  records: Record<string, ContextTokenRecord>,
  accountId: string,
  nowMs = Date.now(),
  maxAgeMs = contextTokenMaxAgeMs,
): ContextTokenRecord | undefined {
  return Object.values(records)
    .filter((record) => record.accountId === accountId)
    .filter((record) => isUsableContextToken(record, nowMs, maxAgeMs))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
}

export function isUsableContextToken(record: ContextTokenRecord, nowMs = Date.now(), maxAgeMs = contextTokenMaxAgeMs): boolean {
  const updatedAt = Date.parse(record.updatedAt);
  return Number.isFinite(updatedAt) && nowMs - updatedAt < maxAgeMs;
}
