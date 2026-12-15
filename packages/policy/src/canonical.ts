/**
 * Canonical JSON and payload hashes (04 §7.3 rule 2). Object keys are sorted at every level
 * and `undefined` members are dropped, so one payload always has one canonical form. Hashing
 * is passed in: `@cc/policy` is pure and uses no Node built-ins (D4).
 */

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) {
      Object.defineProperty(sorted, key, {
        value: sortKeys(record[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return sorted;
}

/** JSON with object keys sorted at every level. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? 'null';
}

/** Lower-case hex SHA-256 of the canonical JSON payload (04 §7.3 `payloadHash`). */
export function payloadHashOf(payload: unknown, sha256: (text: string) => string): string {
  return sha256(canonicalJson(payload ?? {}));
}
