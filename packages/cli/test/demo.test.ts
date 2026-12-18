import { describe, expect, it } from "vitest";
import { runDemo } from "../src/commands/demo.js";
import { main } from "../src/index.js";

describe("meterhold demo", () => {
  it("prints a protected rescue near $0.03 and an unguarded snowball", async () => {
    const demo = await runDemo();
    expect(demo.text).toBe(
      [
        "\u001b[31mUnguarded Agent\u001b[0m          \u001b[32mmeterhold Protected\u001b[0m",
        "25-turn crm.upsert snowball     turns 1-2 pass, turn 3 LOOP_DETECTED",
        "user gets timeout/500            salvage isSalvageTurn tools stripped",
        "Unguarded total: $65.2500",
        "Protected total: $0.0302",
      ].join("\n"),
    );
    expect(demo.unguardedMicroUsd).toBe(65_250_000);
    expect(demo.protectedMicroUsd).toBe(30_152);
    const code = await main(["demo"], { stdout: () => undefined, stderr: () => undefined });
    expect(code).toBe(0);
  });
});
