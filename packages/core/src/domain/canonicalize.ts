import { sha256Hex } from "./sha256.js";

export class CanonicalJsonError extends Error {
  readonly code = "CANONICAL_JSON_ERROR" as const;

  constructor(message: string) {
    super(message);
    this.name = "CanonicalJsonError";
  }
}

function compareKeys(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function canonicalizeCollection(value: object, seen: Set<object>): unknown {
  if (seen.has(value)) throw new CanonicalJsonError("circular reference");
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => canonicalizeEntry(entry, seen));
    return canonicalizeObject(value as Record<string, unknown>, seen);
  } finally {
    seen.delete(value);
  }
}

function canonicalizeEntry(value: unknown, seen: Set<object>): unknown {
  const canonical = canonicalizeJson(value, seen);
  return canonical === undefined ? null : canonical;
}

function canonicalizeObject(value: Record<string, unknown>, seen: Set<object>): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort(compareKeys)) {
    const canonical = canonicalizeJson(value[key], seen);
    if (canonical !== undefined) ordered[key] = canonical;
  }
  return ordered;
}

/** Deterministic JSON value: sorted keys, omitted undefined fields, stable arrays. */
export function canonicalizeJson(value: unknown, seen: Set<object> = new Set()): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new CanonicalJsonError("non-finite number");
    return value;
  }
  if (typeof value !== "object") throw new CanonicalJsonError("unsupported value");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null && !Array.isArray(value)) {
    throw new CanonicalJsonError("unsupported value");
  }
  return canonicalizeCollection(value, seen);
}

export function argsSha256(value: unknown): string {
  return sha256Hex(JSON.stringify(canonicalizeJson(value)));
}
