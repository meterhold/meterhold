import { describe, expect, it } from "vitest";
import { status } from "../src/commands/status.js";
import { USAGE, main } from "../src/index.js";

describe("spendgate args", () => {
  it("rejects an unknown subcommand and prints usage", async () => {
    let stderr = "";
    const code = await main(["nope"], {
      stdout: () => undefined,
      stderr: (text) => {
        stderr += text;
      },
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain("init");
    expect(stderr).toContain("dev");
    expect(stderr).toContain("demo");
    expect(stderr).toContain("status");
    expect(stderr).toContain("audit");
    expect(USAGE).not.toContain("--mcp");
    expect(USAGE).not.toContain("--owasp");
  });

  it("reads status over HTTP", async () => {
    const result = await status({
      tenant: "acme",
      period: "2026-12",
      endpoint: "https://gate.test",
      fetchImpl: async (input) => {
        expect(String(input)).toContain("/v1/tenants/acme/status?period=2026-12");
        return new Response('{"remainingMicroUsd":1}', { status: 200 });
      },
    });
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("remainingMicroUsd");
  });
});
