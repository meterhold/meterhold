import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { startDevServer } from "../src/commands/dev.js";
import { buildDevOptions } from "../src/index.js";

const fingerprint = "a".repeat(16);

async function post(port: number, body: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/v1/reserve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("meterhold dev", () => {
  it("does not import the AWS SDK or mutate repo.debugState()", () => {
    const source = readFileSync(new URL("../src/commands/dev.ts", import.meta.url), "utf8");
    expect(source).not.toContain("@aws-sdk");
    expect(source).not.toContain("debugState()");
    expect(source).not.toContain("capMapKey");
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
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports v0.6.0 on /health and hydrates rootRunId / maxRootRunMicroUsd from W3C baggage when trustBaggageHeaders is enabled", async () => {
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
        version: "0.6.0",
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

  it("exposes repo, honors defaultHardCapMicroUsd/softWarnPct/tenantCaps, and transitions to THROTTLED only when autoThrottleOnSoftWarn is enabled", async () => {
    const throttledServer = await startDevServer({
      port: 0,
      defaultHardCapMicroUsd: 1_000,
      softWarnPct: 80,
      tenantCaps: { custom: { hardCapMicroUsd: 500 } },
      autoThrottleOnSoftWarn: true,
    });
    const defaultServer = await startDevServer({
      port: 0,
      defaultHardCapMicroUsd: 1_000,
      softWarnPct: 80,
    });
    try {
      // Crossing 80% without autoThrottleOnSoftWarn keeps tenantStatus ACTIVE
      const warnOnly = await post(defaultServer.port, {
        tenantId: "acme",
        kind: "action",
        actionName: "tool.search",
        maxOutputTokens: 0,
        estMicroUsd: 850,
      });
      expect(warnOnly.status).toBe(200);
      expect(await warnOnly.json()).toMatchObject({ tenantStatus: "ACTIVE" });

      // Crossing 80% with autoThrottleOnSoftWarn transitions cap to THROTTLED and reflects tenantStatus
      const first = await post(throttledServer.port, {
        tenantId: "acme",
        kind: "action",
        actionName: "meterhold.tranche",
        maxOutputTokens: 0,
        estMicroUsd: 800,
      });
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as { reservationId: string; tenantStatus?: string };
      expect(firstBody.tenantStatus).toBe("THROTTLED");

      // Subsequent flagship LLM call automatically downgrades under THROTTLED
      const second = await post(throttledServer.port, {
        tenantId: "acme",
        model: "gpt-5.2",
        maxOutputTokens: 10,
        estimatedInputTokens: 10,
      });
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({
        approvedModel: "gpt-5.2-mini",
        downgraded: true,
        tenantStatus: "THROTTLED",
      });

      // tenantCaps seed applies to custom tenant
      const customOver = await post(throttledServer.port, {
        tenantId: "custom",
        kind: "action",
        actionName: "tool.expensive",
        maxOutputTokens: 0,
        estMicroUsd: 600,
      });
      expect(customOver.status).toBe(429);

      // Settle with receiptSummary and inspect exposed server.repo ledger
      const settled = await fetch(`http://127.0.0.1:${throttledServer.port}/v1/settle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          reservationId: firstBody.reservationId,
          actualMicroUsd: 800,
          outcome: "COMPLETED",
          receiptSummary: '{"kind":"meterhold.tranche.v1","stepsCompleted":1}',
        }),
      });
      expect(settled.status).toBe(200);
      expect(throttledServer.repo.debugState().ledger).toHaveLength(1);
      expect(throttledServer.repo.debugState().ledger[0]?.receiptSummary).toBe(
        '{"kind":"meterhold.tranche.v1","stepsCompleted":1}',
      );
    } finally {
      await throttledServer.close();
      await defaultServer.close();
    }
  });

  it("does not shadow autoThrottleOnSoftWarn: true in meterhold.config.json when --auto-throttle-on-soft-warn CLI flag is omitted", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-dev-cfg-"));
    await writeFile(
      path.join(dir, "meterhold.config.json"),
      JSON.stringify({
        defaultHardCapMicroUsd: 1_000,
        softWarnPct: 80,
        autoThrottleOnSoftWarn: true,
      }),
      "utf8",
    );
    const cliOpts = buildDevOptions({
      port: "0",
      "trust-baggage": false,
      "auto-throttle-on-soft-warn": false,
    });
    expect("autoThrottleOnSoftWarn" in cliOpts).toBe(false);
    const server = await startDevServer({ ...cliOpts, dir });
    try {
      const res = await post(server.port, {
        tenantId: "acme",
        kind: "action",
        actionName: "tool.search",
        maxOutputTokens: 0,
        estMicroUsd: 850,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ tenantStatus: "THROTTLED" });
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports enforcementMode shadow via CLI buildDevOptions and meterhold.config.json and forwards shadowMode, shadowDecision, shadowReason, and suggestedModel", async () => {
    const cliShadowOpts = buildDevOptions({
      port: "0",
      "enforcement-mode": "shadow",
    });
    const cliShadowServer = await startDevServer({
      ...cliShadowOpts,
      defaultHardCapMicroUsd: 10,
    });

    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-dev-shadow-"));
    await writeFile(
      path.join(dir, "meterhold.config.json"),
      JSON.stringify({
        defaultHardCapMicroUsd: 500,
        enforcementMode: "shadow",
      }),
      "utf8",
    );
    const omittedCliOpts = buildDevOptions({ port: "0" });
    const cfgShadowServer = await startDevServer({ ...omittedCliOpts, dir });
    const tenantShadowServer = await startDevServer({
      port: 0,
      defaultHardCapMicroUsd: 10,
    });

    try {
      // Over-cap call with no rescue fit -> 200 OK with WOULD_DENY / BUDGET_EXCEEDED
      const wouldDenyRes = await post(cliShadowServer.port, {
        tenantId: "acme",
        model: "gpt-5.2-mini",
        maxOutputTokens: 0,
        estMicroUsd: 100,
      });
      expect(wouldDenyRes.status).toBe(200);
      expect(await wouldDenyRes.json()).toMatchObject({
        requestedModel: "gpt-5.2-mini",
        approvedModel: "gpt-5.2-mini",
        downgraded: false,
        shadowMode: true,
        shadowDecision: "WOULD_DENY",
        shadowReason: "BUDGET_EXCEEDED",
      });

      // Seed cap then transition tenant status to "SHADOW" under default "enforce" server -> forwards tenantStatus: "SHADOW"
      await post(tenantShadowServer.port, {
        tenantId: "shadowed",
        model: "gpt-5.2-mini",
        maxOutputTokens: 0,
        estMicroUsd: 1,
      });
      const seededCap = [...tenantShadowServer.repo.debugState().caps.values()][0];
      expect(seededCap).toBeDefined();
      if (seededCap) seededCap.status = "SHADOW";

      const perTenantRes = await post(tenantShadowServer.port, {
        tenantId: "shadowed",
        model: "gpt-5.2-mini",
        maxOutputTokens: 0,
        estMicroUsd: 100,
      });
      expect(perTenantRes.status).toBe(200);
      expect(await perTenantRes.json()).toMatchObject({
        tenantStatus: "SHADOW",
        shadowMode: true,
        shadowDecision: "WOULD_DENY",
        shadowReason: "BUDGET_EXCEEDED",
      });

      // Primary overflows 500 micro-USD cap in config-driven shadow mode while gpt-5.2-mini rescue fits -> WOULD_DOWNGRADE
      const wouldDowngradeRes = await post(cfgShadowServer.port, {
        tenantId: "acme",
        model: "gpt-5.2",
        maxOutputTokens: 0,
        estimatedInputTokens: 1000,
      });
      expect(wouldDowngradeRes.status).toBe(200);
      expect(await wouldDowngradeRes.json()).toMatchObject({
        requestedModel: "gpt-5.2",
        approvedModel: "gpt-5.2",
        downgraded: false,
        shadowMode: true,
        shadowDecision: "WOULD_DOWNGRADE",
        shadowReason: "CAP_OVERFLOW_DOWNGRADE",
        suggestedModel: "gpt-5.2-mini",
      });
    } finally {
      await cliShadowServer.close();
      await cfgShadowServer.close();
      await tenantShadowServer.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
