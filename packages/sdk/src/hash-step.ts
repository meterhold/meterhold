import { createHash } from "node:crypto";

/** Node's crypto. Edge runtimes should hash the same canonical JSON with Web Crypto. */

export interface StepIdentity {
  toolName: string;
  canonicalArgs?: unknown;
  errorCode?: string;
}

/** Hash only the step identity. Extra fields such as prompts are ignored. */
export function hashStep(input: StepIdentity): string {
  const payload = JSON.stringify({
    canonicalArgs: input.canonicalArgs ?? null,
    errorCode: input.errorCode ?? null,
    toolName: input.toolName,
  });
  return createHash("sha256").update(payload).digest("hex");
}
