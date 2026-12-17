import { createHash } from "node:crypto";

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
