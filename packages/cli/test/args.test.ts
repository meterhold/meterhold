import { describe, expect, it } from "vitest";
import { status } from "../src/commands/status.js";
import { USAGE, main } from "../src/index.js";

describe("meterhold args", () => {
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
    expect(USAGE).not.toContain("audit --mcp");
    expect(USAGE).not.toContain("--owasp");
  });

  it("reads status over HTTP", async () => {
    const result = await status({
      tenant: "acme",
      period: "2026-12",
      endpoint: "https://gate.test",
      apiKey: "secret",
      fetchImpl: async (input, init) => {
        expect(String(input)).toContain("/v1/tenants/acme/status?period=2026-12");
        expect(new Headers(init?.headers).get("x-meterhold-key")).toBe("secret");
        return new Response(
          JSON.stringify({
            tenantId: "acme",
            period: "2026-12",
            hardCapMicroUsd: 5,
            spentMicroUsd: 1,
            reservedMicroUsd: 1,
            remainingMicroUsd: 3,
            status: "ACTIVE",
            extra: "drop-me",
          }),
          { status: 200 },
        );
      },
    });
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("Prevented Overspend: $0.00");
    expect(JSON.parse(result.text.slice(0, result.text.indexOf("\nSettled")))).toEqual({
      tenantId: "acme",
      period: "2026-12",
      hardCapMicroUsd: 5,
      spentMicroUsd: 1,
      reservedMicroUsd: 1,
      remainingMicroUsd: 3,
      status: "ACTIVE",
    });
    expect(USAGE).toContain("--api-key");
  });

  it("accepts --auto-throttle-on-soft-warn in dev CLI arg parsing and documents it in USAGE", async () => {
    expect(USAGE).toContain("--auto-throttle-on-soft-warn");
    let stdout = "";
    let stderr = "";
    const code = await main(["dev", "--auto-throttle-on-soft-warn", "--help"], {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("--auto-throttle-on-soft-warn");
  });
});
