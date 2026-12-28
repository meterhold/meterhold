import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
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

  it("supports set-state SHADOW and set-cap --state SHADOW while rejecting invalid --state and --enforcement-mode with exit 1 without calling DynamoDB", async () => {
    expect(USAGE).toContain("export-ledger");
    expect(USAGE).toContain("set-state");
    expect(USAGE).toContain("--enforcement-mode");
    expect(USAGE).toContain("SHADOW");

    const ddbMock = mockClient(DynamoDBDocumentClient);
    try {
      ddbMock.reset();

      for (const badArgv of [
        ["set-cap", "--tenant", "acme", "--usd", "10", "--state", "INVALID", "--table", "t"],
        ["set-state", "--tenant", "acme", "--state", "INVALID", "--table", "t"],
        ["set-state", "--tenant", "acme", "--table", "t"],
        ["dev", "--enforcement-mode", "INVALID"],
      ]) {
        let stderr = "";
        const code = await main(badArgv, {
          stdout: () => undefined,
          stderr: (text) => {
            stderr += text;
          },
        });
        expect(code).toBe(1);
        expect(stderr.length).toBeGreaterThan(0);
      }
      expect(ddbMock.calls()).toHaveLength(0);

      ddbMock.on(GetCommand).resolves({});
      ddbMock.on(UpdateCommand).resolves({});

      let setStateOut = "";
      const setStateCode = await main(
        ["set-state", "--tenant", "acme", "--state", "SHADOW", "--period", "2026-12", "--table", "t"],
        {
          stdout: (text) => {
            setStateOut += text;
          },
          stderr: () => undefined,
        },
      );
      expect(setStateCode).toBe(0);
      expect(JSON.parse(setStateOut)).toEqual({
        tenantId: "acme",
        period: "2026-12",
        state: "SHADOW",
      });

      ddbMock.reset();
      ddbMock.on(GetCommand).resolves({});
      ddbMock.on(UpdateCommand).resolves({});

      const setCapShadowCode = await main(
        ["set-cap", "--tenant", "acme", "--usd", "25", "--state", "SHADOW", "--period", "2026-12", "--table", "t"],
        {
          stdout: () => undefined,
          stderr: () => undefined,
        },
      );
      expect(setCapShadowCode).toBe(0);
      const updateValues = ddbMock
        .commandCalls(UpdateCommand)
        .map((c) => c.args[0]?.input.ExpressionAttributeValues);
      expect(updateValues.some((v) => v?.[":state"] === "SHADOW")).toBe(true);
    } finally {
      ddbMock.restore();
    }
  });

  it("validates replay --sample, <file>, --markdown, --json, and --html flag combinations", async () => {
    expect(USAGE).toContain("--sample");
    expect(USAGE).toContain("--markdown");
    expect(USAGE).toContain("--html");

    for (const badArgv of [
      ["replay"],
      ["replay", "logs.jsonl", "--sample"],
      ["replay", "--sample", "--json", "--markdown"],
    ]) {
      let stderr = "";
      const code = await main(badArgv, {
        stdout: () => undefined,
        stderr: (text) => {
          stderr += text;
        },
      });
      expect(code).toBe(1);
      expect(stderr.length).toBeGreaterThan(0);
    }

    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-args-replay-"));
    const outHtml = path.join(dir, "out.html");
    let stdout = "";
    let stderr = "";
    const okCode = await main(["replay", "--sample", "--html", outHtml, "--markdown"], {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    expect(okCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("# MeterHold AI Gross-Margin & Blast-Radius Replay");
    const html = await readFile(outHtml, "utf8");
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("<svg");
  });
});
