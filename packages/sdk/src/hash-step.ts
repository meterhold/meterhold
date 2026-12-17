import { sha256Hex } from "./sha256.js";

export interface StepIdentity {
  toolName: string;
  canonicalArgs?: unknown;
  errorCode?: string;
}

/** Hash only the step identity. Extra fields such as prompts are ignored. */
export function hashStep(input: StepIdentity): string {
  const payload = JSON.stringify(
    canonicalize({
      canonicalArgs: input.canonicalArgs ?? null,
      errorCode: input.errorCode ?? null,
      toolName: input.toolName,
    }),
  );
  return sha256Hex(payload);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry));
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
    ordered[key] = canonicalize(record[key]);
  }
  return ordered;
}
