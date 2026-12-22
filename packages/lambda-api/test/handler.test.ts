import { InMemoryBudgetRepository, capMapKey } from "@meterhold/core";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createHandler } from "../src/handler.js";
import type { HttpEvent } from "../src/router.js";

const rateCard = {
  flagship: {
    inputMicroUsdPer1M: 1_000_000,
    outputMicroUsdPer1M: 0,
    cacheReadMicroUsdPer1M: 0,
    cacheWriteMicroUsdPer1M: 0,
    reasoningMicroUsdPer1M: 0,
  },
};

function event(partial: HttpEvent): HttpEvent {
  return {
    routeKey: "$default",
    isBase64Encoded: false,
    headers: {},
    ...partial,
  };
}

function gate(options?: {
  sharedKey?: string;
  hard?: number;
  now?: Date;
  trustBaggageHeaders?: boolean;
}) {
  const clock = { current: options?.now ?? new Date("2026-12-17T00:00:00.000Z") };
  let seq = 0;
  const repo = new InMemoryBudgetRepository({
    defaultHardCapMicroUsd: options?.hard ?? 1_000_000,
    rateCard,
    clock: { now: () => clock.current },
    ids: {
      newReservationId: () => {
        seq += 1;
        return seq === 1 ? "res_handler" : `res_handler_${seq}`;
      },
    },
  });
  const published: string[] = [];
  const handler = createHandler({
    repo,
    bus: {
      async publish(evt) {
        published.push(evt.detailType);
      },
    },
    ...(options?.sharedKey ? { sharedKey: options.sharedKey } : {}),
    ...(options?.trustBaggageHeaders === undefined
      ? {}
      : { trustBaggageHeaders: options.trustBaggageHeaders }),
    now: () => clock.current,
  });
  return { handler, repo, clock, published };
}

describe("lambda handler", () => {
  it("routes by method and rawPath when routeKey is $default", async () => {
    const { handler } = gate();
    const health = await handler(
      event({
        routeKey: "POST /v1/reserve",
        requestContext: { http: { method: "GET" } },
        rawPath: "/health",
      }),
    );
    expect(health.statusCode).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({ ok: true, service: "meterhold", version: "0.5.0" });
    expect(health.headers["server-timing"]).toMatch(/^meterhold;dur=\d+\.\d$/);
  });

  it("rejects oversized decoded bodies, including multi-byte utf-8", async () => {
    const { handler } = gate();
    const huge = "x".repeat(16_385);
    const plain = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { "content-length": String(huge.length) },
        body: huge,
      }),
    );
    expect(plain.statusCode).toBe(413);

    const emoji = "😀".repeat(4097);
    expect(Buffer.byteLength(emoji, "utf8")).toBeGreaterThan(16_384);
    expect(emoji.length).toBeLessThan(16_384);
    const wide = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        body: emoji,
      }),
    );
    expect(wide.statusCode).toBe(413);

    const payload = JSON.stringify({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 1,
    });
    const encoded = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        isBase64Encoded: true,
        body: Buffer.from(payload, "utf8").toString("base64"),
      }),
    );
    expect(encoded.statusCode).toBe(200);

    const fat = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        isBase64Encoded: true,
        body: Buffer.from("y".repeat(16_385), "utf8").toString("base64"),
      }),
    );
    expect(fat.statusCode).toBe(413);
  });

  it("compares shared keys in constant time and rejects a missing key", async () => {
    const { handler } = gate({ sharedKey: "top-secret" });
    const missing = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        body: "{}",
      }),
    );
    expect(missing.statusCode).toBe(401);
    const oversized = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { "content-length": "99999" },
        body: "x".repeat(16_385),
      }),
    );
    expect(oversized.statusCode).toBe(401);
    const wrong = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { "x-meterhold-key": "nope" },
        body: "{}",
      }),
    );
    expect(wrong.statusCode).toBe(401);
    const ok = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { "X-MeterHold-Key": "top-secret" },
        body: JSON.stringify({ tenantId: "acme", model: "flagship", estMicroUsd: 1, maxOutputTokens: 1 }),
      }),
    );
    expect(ok.statusCode).toBe(200);
  });

  it("returns 400 for an unknown model and 429 for a frozen tenant", async () => {
    const { handler, repo } = gate();
    const unknown = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        body: JSON.stringify({ tenantId: "acme", model: "missing-model", maxOutputTokens: 8 }),
      }),
    );
    expect(unknown.statusCode).toBe(400);
    expect(JSON.parse(unknown.body).error).toBe("UNKNOWN_MODEL");

    repo.debugState().caps.set(capMapKey("acme", "2026-12"), {
      tenantId: "acme",
      period: "2026-12",
      hardCapMicroUsd: 100,
      spentMicroUsd: 0,
      reservedMicroUsd: 0,
      headroomMicroUsd: 100,
      status: "FROZEN",
      softWarnPct: 80,
      updatedAt: "2026-12-17T00:00:00.000Z",
    });
    const frozen = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        body: JSON.stringify({ tenantId: "acme", model: "flagship", maxOutputTokens: 1, estMicroUsd: 1 }),
      }),
    );
    expect(frozen.statusCode).toBe(429);
    expect(JSON.parse(frozen.body).error).toBe("TENANT_FROZEN");
  });

  it("emits one BudgetBreached per 300s and one BudgetThresholdReached at 80%", async () => {
    const { handler, clock, published } = gate({ hard: 100 });
    const reserve = (est: number) =>
      handler(
        event({
          requestContext: { http: { method: "POST" } },
          rawPath: "/v1/reserve",
          body: JSON.stringify({
            tenantId: "acme",
            model: "flagship",
            maxOutputTokens: 1,
            estMicroUsd: est,
            idempotencyKey: `k-${est}-${clock.current.getTime()}`,
          }),
        }),
      );
    expect((await reserve(80)).statusCode).toBe(200);
    expect((await reserve(10)).statusCode).toBe(200);
    expect(published.filter((name) => name === "BudgetThresholdReached")).toHaveLength(1);
    expect((await reserve(20)).statusCode).toBe(429);
    expect((await reserve(20)).statusCode).toBe(429);
    expect(published.filter((name) => name === "BudgetBreached")).toHaveLength(1);
    clock.current = new Date(clock.current.getTime() + 301_000);
    expect((await reserve(20)).statusCode).toBe(429);
    expect(published.filter((name) => name === "BudgetBreached")).toHaveLength(2);
  });

  it("rejects a status tenant id or period that could inject a key", async () => {
    const { handler } = gate();
    const badTenant = await handler(
      event({
        requestContext: { http: { method: "GET" } },
        rawPath: "/v1/tenants/acme%23other/status",
      }),
    );
    expect(badTenant.statusCode).toBe(400);
    const badPeriod = await handler(
      event({
        requestContext: { http: { method: "GET" } },
        rawPath: "/v1/tenants/acme/status",
        queryStringParameters: { period: "2026/12" },
      }),
    );
    expect(badPeriod.statusCode).toBe(400);
    const encoded = await handler(
      event({
        requestContext: { http: { method: "GET" } },
        rawPath: "/v1/tenants/acme%2Dcorp/status",
      }),
    );
    expect(encoded.statusCode).toBe(404);
    expect(JSON.parse(encoded.body)).toMatchObject({ error: "TENANT_CAP_NOT_FOUND", tenantId: "acme-corp" });
  });

  it("rejects a base64 body before decoding when the raw text exceeds 21848 characters", async () => {
    const { handler } = gate();
    const fat = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        isBase64Encoded: true,
        body: "A".repeat(21_849),
      }),
    );
    expect(fat.statusCode).toBe(413);
  });

  it("enforces authentication strictly before W3C baggage parsing on POST /v1/reserve", async () => {
    const { handler } = gate({ sharedKey: "top-secret", trustBaggageHeaders: true });
    const missingKey = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { baggage: "meterhold-root-cap=not-an-integer,meterhold-broken" },
        body: JSON.stringify({ tenantId: "acme", model: "flagship", maxOutputTokens: 1, estMicroUsd: 10 }),
      }),
    );
    expect(missingKey.statusCode).toBe(401);
    expect(JSON.parse(missingKey.body)).toEqual({ error: "UNAUTHORIZED" });

    const wrongKey = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: {
          "x-meterhold-key": "wrong-secret",
          Baggage: "meterhold-tenant=other,meterhold-root-cap=bad",
        },
        body: JSON.stringify({ tenantId: "acme", model: "flagship", maxOutputTokens: 1, estMicroUsd: 10 }),
      }),
    );
    expect(wrongKey.statusCode).toBe(401);
    expect(JSON.parse(wrongKey.body)).toEqual({ error: "UNAUTHORIZED" });
  });

  it("rejects conflicting or malformed baggage by default without hydrating root run fields", async () => {
    const { handler } = gate();
    const conflict = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { baggage: "meterhold-tenant=other" },
        body: JSON.stringify({ tenantId: "acme", model: "flagship", maxOutputTokens: 1, estMicroUsd: 10 }),
      }),
    );
    expect(conflict.statusCode).toBe(400);
    expect(JSON.parse(conflict.body)).toEqual({
      error: "VALIDATION_ERROR",
      message: "baggage meterhold-tenant conflicts with body.tenantId",
    });

    const malformed = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { Baggage: "meterhold-root-cap=NaN" },
        body: JSON.stringify({ tenantId: "acme", model: "flagship", maxOutputTokens: 1, estMicroUsd: 10 }),
      }),
    );
    expect(malformed.statusCode).toBe(400);
    expect(JSON.parse(malformed.body)).toMatchObject({ error: "VALIDATION_ERROR" });

    const first = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { baggage: "meterhold-root-run=r1,meterhold-root-cap=50000" },
        body: JSON.stringify({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 1,
          estMicroUsd: 30_000,
        }),
      }),
    );
    expect(first.statusCode).toBe(200);
    expect(JSON.parse(first.body)).toMatchObject({ tenantId: "acme", tenantStatus: "ACTIVE" });

    const second = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { baggage: "meterhold-root-run=r1,meterhold-root-cap=50000" },
        body: JSON.stringify({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 1,
          estMicroUsd: 30_000,
        }),
      }),
    );
    expect(second.statusCode).toBe(200);
  });

  it("hydrates omitted root run fields when trustBaggageHeaders is true and returns tenantStatus on 200", async () => {
    const { handler, repo } = gate({ trustBaggageHeaders: true });

    const childOne = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { Baggage: "meterhold-root-run=r1,meterhold-root-cap=50000" },
        body: JSON.stringify({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 1,
          estMicroUsd: 30_000,
          runId: "child-1",
          runHardCapMicroUsd: 100_000,
        }),
      }),
    );
    expect(childOne.statusCode).toBe(200);
    expect(JSON.parse(childOne.body)).toMatchObject({
      tenantId: "acme",
      estMicroUsd: 30_000,
      tenantStatus: "ACTIVE",
    });

    const childTwo = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { baggage: "meterhold-root-run=r1,meterhold-root-cap=50000" },
        body: JSON.stringify({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 1,
          estMicroUsd: 30_000,
          runId: "child-2",
          runHardCapMicroUsd: 100_000,
        }),
      }),
    );
    expect(childTwo.statusCode).toBe(429);
    expect(JSON.parse(childTwo.body)).toMatchObject({
      error: "RUN_BUDGET_EXCEEDED",
      scope: "root_run",
      rootRunId: "r1",
      hardCapMicroUsd: 50_000,
    });

    const existingCap = repo.debugState().caps.get(capMapKey("acme", "2026-12"));
    if (!existingCap) throw new Error("expected acme cap record");
    repo.debugState().caps.set(capMapKey("acme", "2026-12"), {
      ...existingCap,
      status: "THROTTLED",
    });

    const throttled = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        body: JSON.stringify({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 1,
          estMicroUsd: 1_000,
        }),
      }),
    );
    expect(throttled.statusCode).toBe(200);
    expect(JSON.parse(throttled.body)).toMatchObject({
      tenantId: "acme",
      tenantStatus: "THROTTLED",
    });
  });
});

describe("esbuild script", () => {
  it("does not pass an arch option", () => {
    const source = readFileSync(new URL("../src/build.mjs", import.meta.url), "utf8");
    expect(source).not.toMatch(/\barch\s*:/);
    expect(source).toContain('platform: "node"');
    expect(source).toContain('target: "node22"');
    expect(source).toContain("sourcemap: true");
    expect(source).toContain("createRequire");
    expect(source).toContain("node:https");
  });
});
