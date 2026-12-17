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

  it("canonicalizes nested object keys before hashing", () => {
    const left = hashStep({
      toolName: "crm.upsert",
      canonicalArgs: { b: 1, a: { d: true, c: [2, { z: 1, y: 0 }] } },
      errorCode: "E",
    });
    const right = hashStep({
      toolName: "crm.upsert",
      canonicalArgs: { a: { c: [2, { y: 0, z: 1 }], d: true }, b: 1 },
      errorCode: "E",
    });
    expect(left).toBe(right);
  });
});
