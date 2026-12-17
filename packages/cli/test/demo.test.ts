import { describe, expect, it } from "vitest";
import { runDemo } from "../src/commands/demo.js";
import { main } from "../src/index.js";

describe("spendgate demo", () => {
  it("prints a protected rescue near $0.03 and an unguarded snowball", async () => {
    const demo = await runDemo();
    expect(demo.text).toContain("Unguarded");
    expect(demo.text).toContain("Protected");
    expect(demo.unguardedMicroUsd).toBeGreaterThan(18_000_000);
    expect(demo.protectedMicroUsd).toBeGreaterThan(20_000);
    expect(demo.protectedMicroUsd).toBeLessThan(50_000);
    const code = await main(["demo"], { stdout: () => undefined, stderr: () => undefined });
    expect(code).toBe(0);
  });
});
