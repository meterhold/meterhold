import { InMemoryBudgetRepository, capMapKey, type BudgetRepositoryPort } from "@meterhold/core";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import * as lambdaApiIndex from "../src/index.js";
import { createHandler, type HandlerLogEntry } from "../src/index.js";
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
    expect(JSON.parse(health.body)).toMatchObject({ ok: true, service: "meterhold", version: "0.6.0" });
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

  it("emits structured JSON log entries for 401, 429 denials, late settlements, and EventBridge publish errors without leaking secrets", async () => {
    const clock = { current: new Date("2026-12-17T00:00:00.000Z") };
    let seq = 0;
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 100,
      rateCard,
      clock: { now: () => clock.current },
      ids: {
        newReservationId: () => {
          seq += 1;
          return `res_log_${seq}`;
        },
      },
    });
    const entries: HandlerLogEntry[] = [];
    let failNextPublish = false;
    const handler = createHandler({
      repo,
      sharedKey: "expected-top-secret-key",
      bus: {
        async publish() {
          if (failNextPublish) {
            failNextPublish = false;
            throw new Error("EventBridge PutEvents failed for 1 entry (ThrottlingException)");
          }
        },
      },
      now: () => clock.current,
      logger: (entry) => {
        entries.push(entry);
      },
    });

    // 1. 401 auth_denied must NOT leak presented x-meterhold-key, Authorization, baggage, or body
    const leakedKey = "presented-secret-key-999";
    const leakedBearer = "Bearer ultra-secret-jwt";
    const leakedBaggage = "meterhold-tenant=secret-baggage-val";
    const leakedPrompt = "sensitive prompt content never log";
    const deniedAuth = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: {
          "x-meterhold-key": leakedKey,
          Authorization: leakedBearer,
          baggage: leakedBaggage,
        },
        body: JSON.stringify({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 1,
          estMicroUsd: 10,
          prompt: leakedPrompt,
        }),
      }),
    );
    expect(deniedAuth.statusCode).toBe(401);
    const authEntry = entries.find((e) => e.event === "auth_denied");
    expect(authEntry).toMatchObject({
      level: "warn",
      event: "auth_denied",
      statusCode: 401,
      error: "UNAUTHORIZED",
    });

    // 2. EventBridge publish failure logs event_publish_failed while still returning 200 OK
    failNextPublish = true;
    const firstReserve = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { "x-meterhold-key": "expected-top-secret-key" },
        body: JSON.stringify({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 1,
          estMicroUsd: 80,
        }),
      }),
    );
    expect(firstReserve.statusCode).toBe(200);
    expect(entries.find((e) => e.event === "event_publish_failed")).toMatchObject({
      level: "error",
      event: "event_publish_failed",
      detailType: "BudgetThresholdReached",
    });

    // 3. Advance clock past lease expiry (default 900s) so next reserve reclaims res_log_1 into EXPIRED
    clock.current = new Date(clock.current.getTime() + 1_200_000);
    const secondReserve = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { "x-meterhold-key": "expected-top-secret-key" },
        body: JSON.stringify({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 1,
          estMicroUsd: 60,
        }),
      }),
    );
    expect(secondReserve.statusCode).toBe(200);

    // 4. 429 budget_denied logs structured entry with error and tenantId
    const overBudget = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { "x-meterhold-key": "expected-top-secret-key" },
        body: JSON.stringify({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 1,
          estMicroUsd: 50,
        }),
      }),
    );
    expect(overBudget.statusCode).toBe(429);
    expect(entries.find((e) => e.event === "budget_denied")).toMatchObject({
      level: "warn",
      event: "budget_denied",
      statusCode: 429,
      error: "BUDGET_EXCEEDED",
      tenantId: "acme",
    });

    // 5. Late settlement of expired reservation logs late_settlement without receiptSummary/body leaks
    const lateSettle = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/settle",
        headers: { "x-meterhold-key": "expected-top-secret-key" },
        body: JSON.stringify({
          reservationId: "res_log_1",
          actualMicroUsd: 30,
          outcome: "COMPLETED",
          receiptSummary: "do-not-log-receipt-summary-text",
        }),
      }),
    );
    expect(lateSettle.statusCode).toBe(200);
    expect(entries.find((e) => e.event === "late_settlement")).toMatchObject({
      level: "warn",
      event: "late_settlement",
      settledAfterExpiry: true,
    });

    const serializedLogs = JSON.stringify(entries);
    expect(serializedLogs).not.toContain(leakedKey);
    expect(serializedLogs).not.toContain("expected-top-secret-key");
    expect(serializedLogs).not.toContain(leakedBearer);
    expect(serializedLogs).not.toContain(leakedBaggage);
    expect(serializedLogs).not.toContain(leakedPrompt);
    expect(serializedLogs).not.toContain("do-not-log-receipt-summary-text");

    // 6. Default logger (when deps.logger is omitted) emits single-line structured JSON via console.log
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const defaultHandler = createHandler({ repo, sharedKey: "expected-top-secret-key" });
      const res401 = await defaultHandler(
        event({
          requestContext: { http: { method: "POST" } },
          rawPath: "/v1/reserve",
          headers: { "x-meterhold-key": leakedKey },
          body: JSON.stringify({ prompt: leakedPrompt }),
        }),
      );
      expect(res401.statusCode).toBe(401);
      expect(logSpy).toHaveBeenCalledTimes(1);
      const rawLine = String(logSpy.mock.calls[0]?.[0] ?? "");
      expect(rawLine).not.toContain("\n");
      expect(rawLine).not.toContain(leakedKey);
      expect(rawLine).not.toContain(leakedPrompt);
      expect(JSON.parse(rawLine)).toMatchObject({
        service: "meterhold",
        version: "0.6.0",
        level: "warn",
        event: "auth_denied",
        statusCode: 401,
        error: "UNAUTHORIZED",
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  it("emits request_rejected on 400/404/413 and internal_error on 500 or thrown exceptions without leaking secrets", async () => {
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 1_000_000,
      rateCard,
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
    });
    const entries: HandlerLogEntry[] = [];
    const sharedKey = "top-secret-handler-key";
    const leakedAuth = "Bearer top-secret-bearer-token";
    const leakedBaggage = "meterhold-tenant=leaked-baggage-tenant-value";
    const leakedPrompt = "ultra-sensitive-prompt-payload";
    const leakedMalformed = "{bad-json-secret-payload";
    const leakedHugeMarker = "oversized-secret-marker-";
    const leakedReceipt = "sensitive-receipt-summary-never-log";

    const handler = createHandler({
      repo,
      sharedKey,
      logger: (entry) => {
        entries.push(entry);
      },
    });

    const authHeaders = {
      "x-meterhold-key": sharedKey,
      Authorization: leakedAuth,
    };

    // 1. 413 PAYLOAD_TOO_LARGE
    const res413 = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { ...authHeaders, baggage: leakedBaggage },
        body: leakedHugeMarker.repeat(800),
      }),
    );
    expect(res413.statusCode).toBe(413);
    expect(entries).toContainEqual({
      level: "warn",
      event: "request_rejected",
      statusCode: 413,
      error: "PAYLOAD_TOO_LARGE",
      method: "POST",
      path: "/v1/reserve",
    });

    // 2. 400 malformed JSON
    const resMalformedJson = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { ...authHeaders, baggage: leakedBaggage },
        body: leakedMalformed,
      }),
    );
    expect(resMalformedJson.statusCode).toBe(400);
    expect(entries).toContainEqual({
      level: "warn",
      event: "request_rejected",
      statusCode: 400,
      error: "VALIDATION_ERROR",
      method: "POST",
      path: "/v1/reserve",
    });

    // 3. 400 invalid status params & 404 unknown route
    const resBadStatusParam = await handler(
      event({
        requestContext: { http: { method: "GET" } },
        rawPath: "/v1/tenants/acme/status",
        queryStringParameters: { period: "2026/12" },
        headers: authHeaders,
      }),
    );
    expect(resBadStatusParam.statusCode).toBe(400);
    expect(entries).toContainEqual({
      level: "warn",
      event: "request_rejected",
      statusCode: 400,
      error: "VALIDATION_ERROR",
      method: "GET",
      path: "/v1/tenants/acme/status",
    });

    const res404Route = await handler(
      event({
        requestContext: { http: { method: "GET" } },
        rawPath: "/v1/does-not-exist",
        headers: authHeaders,
      }),
    );
    expect(res404Route.statusCode).toBe(404);
    expect(entries).toContainEqual({
      level: "warn",
      event: "request_rejected",
      statusCode: 404,
      error: "NOT_FOUND",
      method: "GET",
      path: "/v1/does-not-exist",
    });

    // 4. 400 baggage mismatch (logs safe body tenantId, never baggage header value)
    const resBaggageConflict = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { ...authHeaders, baggage: leakedBaggage },
        body: JSON.stringify({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 1,
          estMicroUsd: 10,
          prompt: leakedPrompt,
        }),
      }),
    );
    expect(resBaggageConflict.statusCode).toBe(400);
    expect(entries).toContainEqual({
      level: "warn",
      event: "request_rejected",
      statusCode: 400,
      error: "VALIDATION_ERROR",
      method: "POST",
      path: "/v1/reserve",
      tenantId: "acme",
    });

    // 5. 400 UNKNOWN_MODEL from repo.reserve
    const resUnknownModel = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: authHeaders,
        body: JSON.stringify({
          tenantId: "acme",
          model: "unlisted-model",
          maxOutputTokens: 8,
          prompt: leakedPrompt,
        }),
      }),
    );
    expect(resUnknownModel.statusCode).toBe(400);
    expect(entries).toContainEqual({
      level: "warn",
      event: "request_rejected",
      statusCode: 400,
      error: "UNKNOWN_MODEL",
      method: "POST",
      path: "/v1/reserve",
      tenantId: "acme",
    });

    // 6. 400 VALIDATION_ERROR from repo.reserve (with unsafe tenantId excluded) & repo.settle
    const unsafeTenant = "unsafe tenant#secret";
    const resInvalidReserve = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: authHeaders,
        body: JSON.stringify({ tenantId: unsafeTenant, prompt: leakedPrompt }),
      }),
    );
    expect(resInvalidReserve.statusCode).toBe(400);

    const resInvalidSettle = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/settle",
        headers: authHeaders,
        body: JSON.stringify({
          reservationId: "res_bad_settle",
          outcome: "NOT_AN_OUTCOME",
          receiptSummary: leakedReceipt,
        }),
      }),
    );
    expect(resInvalidSettle.statusCode).toBe(400);
    expect(entries).toContainEqual({
      level: "warn",
      event: "request_rejected",
      statusCode: 400,
      error: "VALIDATION_ERROR",
      method: "POST",
      path: "/v1/settle",
      reservationId: "res_bad_settle",
    });

    // 7. 400 from repo.getStatus, 500 returned from repo.reserve/settle, and thrown exception caught in createHandler
    let throwMode = false;
    const faultEntries: HandlerLogEntry[] = [];
    const faultRepo: BudgetRepositoryPort = {
      async getStatus(tenantId) {
        if (throwMode) throw new Error("DDB status socket timeout");
        return {
          ok: false,
          httpStatus: 400,
          error: "VALIDATION_ERROR",
          body: { error: "VALIDATION_ERROR", tenantId },
        };
      },
      async reserve() {
        if (throwMode) throw new Error("DDB reserve unexpected failure");
        return {
          ok: false,
          httpStatus: 500,
          error: "INTERNAL",
          body: { error: "INTERNAL" },
          events: [],
        };
      },
      async settle() {
        return {
          ok: false,
          httpStatus: 500,
          error: "INTERNAL",
          body: { error: "INTERNAL", reservationId: "res_500" },
        };
      },
    };
    const faultHandler = createHandler({
      repo: faultRepo,
      sharedKey,
      logger: (entry) => {
        faultEntries.push(entry);
      },
    });

    const status400 = await faultHandler(
      event({
        requestContext: { http: { method: "GET" } },
        rawPath: "/v1/tenants/acme/status",
        headers: authHeaders,
      }),
    );
    expect(status400.statusCode).toBe(400);
    expect(faultEntries).toContainEqual({
      level: "warn",
      event: "request_rejected",
      statusCode: 400,
      error: "VALIDATION_ERROR",
      method: "GET",
      path: "/v1/tenants/acme/status",
      tenantId: "acme",
    });

    const reserve500 = await faultHandler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: authHeaders,
        body: JSON.stringify({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 1,
          estMicroUsd: 10,
          prompt: leakedPrompt,
        }),
      }),
    );
    expect(reserve500.statusCode).toBe(500);
    expect(faultEntries).toContainEqual({
      level: "error",
      event: "internal_error",
      statusCode: 500,
      error: "INTERNAL",
      method: "POST",
      path: "/v1/reserve",
      tenantId: "acme",
    });

    const settle500 = await faultHandler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/settle",
        headers: authHeaders,
        body: JSON.stringify({
          reservationId: "res_500",
          actualMicroUsd: 10,
          receiptSummary: leakedReceipt,
        }),
      }),
    );
    expect(settle500.statusCode).toBe(500);
    expect(faultEntries).toContainEqual({
      level: "error",
      event: "internal_error",
      statusCode: 500,
      error: "INTERNAL",
      method: "POST",
      path: "/v1/settle",
      reservationId: "res_500",
    });

    throwMode = true;
    const vendorSecretBaggage = "meterhold-tenant=acme,vendor-secret=never-leak-on-500";
    const thrown500 = await faultHandler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        headers: { ...authHeaders, baggage: vendorSecretBaggage },
        body: JSON.stringify({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 1,
          prompt: leakedPrompt,
        }),
      }),
    );
    expect(thrown500.statusCode).toBe(500);
    expect(JSON.parse(thrown500.body)).toEqual({ error: "INTERNAL" });
    expect(thrown500.headers["server-timing"]).toMatch(/^meterhold;dur=\d+\.\d$/);
    expect(faultEntries).toContainEqual({
      level: "error",
      event: "internal_error",
      statusCode: 500,
      error: "INTERNAL",
      method: "POST",
      path: "/v1/reserve",
      message: "DDB reserve unexpected failure",
    });

    const serialized = JSON.stringify([...entries, ...faultEntries]);
    expect(serialized).not.toContain(sharedKey);
    expect(serialized).not.toContain(leakedAuth);
    expect(serialized).not.toContain(leakedBaggage);
    expect(serialized).not.toContain("leaked-baggage-tenant-value");
    expect(serialized).not.toContain("never-leak-on-500");
    expect(serialized).not.toContain(leakedPrompt);
    expect(serialized).not.toContain(leakedMalformed);
    expect(serialized).not.toContain(leakedHugeMarker);
    expect(serialized).not.toContain(leakedReceipt);
    expect(serialized).not.toContain(unsafeTenant);
  });

  it("wires ENFORCEMENT_MODE fail-safely, forwards shadow reserve/status fields, and emits shadow_would_deny and shadow_would_downgrade JSON logs without leaking secrets", async () => {
    const resolveMode = (lambdaApiIndex as Record<string, unknown>).resolveEnforcementMode;
    expect(typeof resolveMode).toBe("function");
    if (typeof resolveMode === "function") {
      const parse = resolveMode as (raw: string | undefined) => string;
      expect(parse("shadow")).toBe("shadow");
      expect(parse("enforce")).toBe("enforce");
      expect(parse(undefined)).toBe("enforce");
      expect(parse("")).toBe("enforce");
      expect(parse("SHADOW")).toBe("enforce");
      expect(parse("unexpected")).toBe("enforce");
    }

    const shadowCard = {
      flagship: {
        inputMicroUsdPer1M: 1_000_000,
        outputMicroUsdPer1M: 0,
        cacheReadMicroUsdPer1M: 0,
        cacheWriteMicroUsdPer1M: 0,
        reasoningMicroUsdPer1M: 0,
        fallbackModel: "cheap",
      },
      cheap: {
        inputMicroUsdPer1M: 100_000,
        outputMicroUsdPer1M: 0,
        cacheReadMicroUsdPer1M: 0,
        cacheWriteMicroUsdPer1M: 0,
        reasoningMicroUsdPer1M: 0,
      },
    };
    let seq = 0;
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 50,
      rateCard: shadowCard,
      enforcementMode: "enforce",
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: {
        newReservationId: () => {
          seq += 1;
          return `res_sh_log_${seq}`;
        },
      },
    });
    repo.debugState().caps.set(capMapKey("pilot", "2026-12"), {
      tenantId: "pilot",
      period: "2026-12",
      hardCapMicroUsd: 50,
      spentMicroUsd: 35,
      reservedMicroUsd: 0,
      headroomMicroUsd: 15,
      status: "SHADOW",
      softWarnPct: 80,
      updatedAt: "2026-12-17T00:00:00.000Z",
    });

    const entries: HandlerLogEntry[] = [];
    const secretPrompt = "confidential-shadow-prompt-do-not-log";
    const handler = createHandler({
      repo,
      now: () => new Date("2026-12-17T00:00:00.000Z"),
      logger: (entry) => {
        entries.push(entry);
      },
    });

    // 1. Cap overflow where cheap (10) fits remaining 15, flagship (100) overflows -> 200 WOULD_DOWNGRADE + shadow_would_downgrade info log
    const downgradeRes = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        body: JSON.stringify({
          tenantId: "pilot",
          model: "flagship",
          maxOutputTokens: 0,
          estimatedInputTokens: 100,
          prompt: secretPrompt,
        }),
      }),
    );
    expect(downgradeRes.statusCode).toBe(200);
    expect(JSON.parse(downgradeRes.body)).toMatchObject({
      reservationId: "res_sh_log_1",
      tenantId: "pilot",
      requestedModel: "flagship",
      approvedModel: "flagship",
      estMicroUsd: 100,
      downgraded: false,
      tenantStatus: "SHADOW",
      shadowMode: true,
      shadowDecision: "WOULD_DOWNGRADE",
      shadowReason: "CAP_OVERFLOW_DOWNGRADE",
      suggestedModel: "cheap",
    });
    expect(entries).toContainEqual({
      level: "info",
      event: "shadow_would_downgrade",
      statusCode: 200,
      tenantId: "pilot",
      reservationId: "res_sh_log_1",
      shadowReason: "CAP_OVERFLOW_DOWNGRADE",
      suggestedModel: "cheap",
    });

    // 2. Over cap where neither flagship (100) nor cheap (10) fits -> 200 WOULD_DENY + shadow_would_deny warn log
    const denyRes = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        body: JSON.stringify({
          tenantId: "pilot",
          model: "flagship",
          maxOutputTokens: 0,
          estimatedInputTokens: 100,
          idempotencyKey: "pilot-deny-1",
          prompt: secretPrompt,
        }),
      }),
    );
    expect(denyRes.statusCode).toBe(200);
    expect(JSON.parse(denyRes.body)).toMatchObject({
      reservationId: expect.any(String),
      tenantId: "pilot",
      approvedModel: "flagship",
      downgraded: false,
      tenantStatus: "SHADOW",
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "BUDGET_EXCEEDED",
      idempotent: false,
    });
    const denyLogsBeforeReplay = entries.filter((e) => e.event === "shadow_would_deny");
    expect(denyLogsBeforeReplay).toHaveLength(1);
    expect(denyLogsBeforeReplay[0]).toEqual({
      level: "warn",
      event: "shadow_would_deny",
      statusCode: 200,
      tenantId: "pilot",
      reservationId: JSON.parse(denyRes.body).reservationId,
      shadowReason: "BUDGET_EXCEEDED",
    });

    // 3. Idempotent retry returns shadow payload with idempotent: true without duplicating shadow_would_deny log
    const denyReplay = await handler(
      event({
        requestContext: { http: { method: "POST" } },
        rawPath: "/v1/reserve",
        body: JSON.stringify({
          tenantId: "pilot",
          model: "flagship",
          maxOutputTokens: 0,
          estimatedInputTokens: 100,
          idempotencyKey: "pilot-deny-1",
        }),
      }),
    );
    expect(denyReplay.statusCode).toBe(200);
    expect(JSON.parse(denyReplay.body)).toMatchObject({
      tenantStatus: "SHADOW",
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "BUDGET_EXCEEDED",
      idempotent: true,
    });
    expect(entries.filter((e) => e.event === "shadow_would_deny")).toHaveLength(1);

    // 4. GET /v1/tenants/pilot/status exposes SHADOW status and counterfactual counters
    const statusRes = await handler(
      event({
        requestContext: { http: { method: "GET" } },
        rawPath: "/v1/tenants/pilot/status",
      }),
    );
    expect(statusRes.statusCode).toBe(200);
    expect(JSON.parse(statusRes.body)).toMatchObject({
      tenantId: "pilot",
      status: "SHADOW",
      wouldBlockMicroUsd: 100,
      shadowDeniedCount: 1,
      shadowDowngradedCount: 1,
    });
    expect(JSON.stringify(entries)).not.toContain(secretPrompt);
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
