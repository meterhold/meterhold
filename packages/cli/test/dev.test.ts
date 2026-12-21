import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { startDevServer } from "../src/commands/dev.js";

const fingerprint = "a".repeat(16);

async function post(port: number, body: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/v1/reserve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("meterhold dev", () => {
  it("does not import the AWS SDK", () => {
    const source = readFileSync(new URL("../src/commands/dev.ts", import.meta.url), "utf8");
    expect(source).not.toContain("@aws-sdk");
  });

  it("reserves, downgrades, denies, and detects loops without AWS credentials", async () => {
    const open = await startDevServer({ port: 0, hardCapMicroUsd: 1_000_000 });
    const tight = await startDevServer({ port: 0, hardCapMicroUsd: 1 });
    const mid = await startDevServer({ port: 0, hardCapMicroUsd: 500 });
    const loop = await startDevServer({ port: 0, hardCapMicroUsd: 1_000_000 });
    try {
      const ok = await post(open.port, {
        tenantId: "acme",
        model: "gpt-5.2-mini",
        maxOutputTokens: 1,
        estimatedInputTokens: 1,
      });
      expect(ok.status).toBe(200);

      const over = await post(tight.port, {
        tenantId: "acme",
        model: "gpt-5.2",
        maxOutputTokens: 0,
        estimatedInputTokens: 1000,
      });
      expect(over.status).toBe(429);
      expect(((await over.json()) as { error: string }).error).toBe("BUDGET_EXCEEDED");

      const downgraded = await post(mid.port, {
        tenantId: "acme",
        model: "gpt-5.2",
        maxOutputTokens: 0,
        estimatedInputTokens: 1000,
      });
      expect(downgraded.status).toBe(200);
      const body = (await downgraded.json()) as { downgraded: boolean; approvedModel: string };
      expect(body.downgraded).toBe(true);
      expect(body.approvedModel).toBe("gpt-5.2-mini");

      const step = {
        tenantId: "acme",
        model: "gpt-5.2-mini",
        maxOutputTokens: 1,
        estMicroUsd: 1,
        runId: "run-1",
        runHardCapMicroUsd: 100,
        stepFingerprint: fingerprint,
      };
      expect((await post(loop.port, { ...step, idempotencyKey: "t1" })).status).toBe(200);
      expect((await post(loop.port, { ...step, idempotencyKey: "t2" })).status).toBe(200);
      const denied = await post(loop.port, { ...step, idempotencyKey: "t3" });
      expect(denied.status).toBe(429);
      expect(((await denied.json()) as { error: string }).error).toBe("LOOP_DETECTED");
    } finally {
      await open.close();
      await tight.close();
      await mid.close();
      await loop.close();
    }
  });

  it("loads meterhold.config.json and decodes the status tenant id", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-dev-"));
    await writeFile(
      path.join(dir, "meterhold.config.json"),
      JSON.stringify({ defaultHardCapMicroUsd: 1 }),
      "utf8",
    );
    const server = await startDevServer({ port: 0, dir });
    try {
      const over = await post(server.port, {
        tenantId: "acme",
        model: "gpt-5.2",
        maxOutputTokens: 0,
        estimatedInputTokens: 1000,
      });
      expect(over.status).toBe(429);
      const status = await fetch(`http://127.0.0.1:${server.port}/v1/tenants/acme%2Dcorp/status`);
      expect(status.status).toBe(404);
      expect(await status.json()).toMatchObject({ tenantId: "acme-corp" });
    } finally {
      await server.close();
    }
  });

  it("reports v0.4.0 on /health and hydrates rootRunId / maxRootRunMicroUsd from W3C baggage when trustBaggageHeaders is enabled", async () => {
    const trusted = await startDevServer({
      port: 0,
      hardCapMicroUsd: 10_000_000,
      trustBaggageHeaders: true,
    });
    const untrusted = await startDevServer({
      port: 0,
      hardCapMicroUsd: 10_000_000,
    });
    try {
      const health = await fetch(`http://127.0.0.1:${trusted.port}/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({
        ok: true,
        service: "meterhold",
        version: "0.4.0",
      });

      const baggage = "meterhold-tenant=acme, meterhold-root-run=wf-root-1, meterhold-root-cap=500";
      const first = await fetch(`http://127.0.0.1:${trusted.port}/v1/reserve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          baggage,
        },
        body: JSON.stringify({
          tenantId: "acme",
          model: "gpt-5.2-mini",
          maxOutputTokens: 1,
          estMicroUsd: 300,
        }),
      });
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({
        tenantId: "acme",
        tenantStatus: "ACTIVE",
      });

      // Second call under the same hydrated rootRunId exceeds maxRootRunMicroUsd=500 -> 429 RUN_BUDGET_EXCEEDED
      const second = await fetch(`http://127.0.0.1:${trusted.port}/v1/reserve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          baggage,
        },
        body: JSON.stringify({
          tenantId: "acme",
          model: "gpt-5.2-mini",
          maxOutputTokens: 1,
          estMicroUsd: 300,
        }),
      });
      expect(second.status).toBe(429);
      expect(await second.json()).toMatchObject({
        error: "RUN_BUDGET_EXCEEDED",
        scope: "root_run",
        rootRunId: "wf-root-1",
      });

      // Conflicting baggage tenant always fails closed with 400 VALIDATION_ERROR even when trustBaggageHeaders is false
      const conflict = await fetch(`http://127.0.0.1:${untrusted.port}/v1/reserve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          baggage,
        },
        body: JSON.stringify({
          tenantId: "other-tenant",
          model: "gpt-5.2-mini",
          maxOutputTokens: 1,
          estMicroUsd: 100,
        }),
      });
      expect(conflict.status).toBe(400);
      expect(await conflict.json()).toMatchObject({
        error: "VALIDATION_ERROR",
      });
    } finally {
      await trusted.close();
      await untrusted.close();
    }
  });
});
