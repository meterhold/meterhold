import { describe, expect, it } from "vitest";
import { hashStep } from "../src/hash-step.js";

describe("hashStep", () => {
  it("is a stable hex digest and ignores prompt fields", () => {
    const first = hashStep({ toolName: "crm.upsert", canonicalArgs: { id: 1 }, errorCode: "E" });
    const withPrompt = {
      toolName: "crm.upsert",
      canonicalArgs: { id: 1 },
      errorCode: "E",
      prompt: "secret prompt",
    };
    expect(hashStep(withPrompt)).toBe(first);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(first).not.toContain("secret");
    expect(first).not.toContain("upsert");
    expect(hashStep({ toolName: "crm.upsert", canonicalArgs: { id: 2 }, errorCode: "E" })).not.toBe(first);
  });
});
