import { describe, expect, it } from "vitest";
import { MeterHoldDeniedError } from "../src/errors.js";
import { salvageReserveBody } from "../src/salvage.js";
import { clientWith, jsonResponse, receipt, reserveOk } from "./support.js";

function scripted(responses: Response[]) {
  let index = 0;
  return clientWith(async () => {
    const next = responses[index];
    index += 1;
    if (!next) throw new Error("no scripted response");
    return next;
  });
}

const request = {
  tenantId: "acme",
  model: "flagship",
  maxOutputTokens: 4096,
  runId: "run-1",
  runHardCapMicroUsd: 1_000,
  onLoopOrRunCap: "salvage-final-answer" as const,
  fallbackModel: "cheap",
};

describe("salvage-final-answer", () => {
  it("drops the flagship estimate, clamps reasoning, and keeps the salvage key inside 128 characters", () => {
    const body = salvageReserveBody(
      {
        tenantId: "acme",
        model: "flagship",
        estMicroUsd: 90_000,
        reasoningTokens: 4000,
        idempotencyKey: "k".repeat(128),
        maxOutputTokens: 4096,
      },
      new MeterHoldDeniedError("LOOP_DETECTED", 429, { suggestedRescueModel: "cheap" }),
    );
    expect(body.model).toBe("cheap");
    expect(body.estMicroUsd).toBeUndefined();
    expect(body.reasoningTokens).toBe(512);
    expect(body.idempotencyKey).toBe(`${"k".repeat(120)}:salvage`);
    expect(body.idempotencyKey?.length).toBeLessThanOrEqual(128);
    expect("costCategory" in body).toBe(false);
    expect("leaseTtlSeconds" in body).toBe(false);

    const withMeta = salvageReserveBody(
      {
        tenantId: "acme",
        model: "flagship",
        maxOutputTokens: 2048,
        costCategory: "COGS",
        leaseTtlSeconds: 120,
      },
      new MeterHoldDeniedError("LOOP_DETECTED", 429, { suggestedRescueModel: "cheap" }),
    );
    expect(withMeta.costCategory).toBe("COGS");
    expect(withMeta.leaseTtlSeconds).toBe(120);

    const withNonce = salvageReserveBody(
      {
        tenantId: "acme",
        model: "flagship",
        idempotencyKey: "caller-key",
        maxOutputTokens: 2048,
      },
      new MeterHoldDeniedError("LOOP_DETECTED", 429, {
        suggestedRescueModel: "cheap",
        salvageIdempotencyKey: "mh_salvage_1_run-1",
      }),
    );
    expect(withNonce.idempotencyKey).toBe("mh_salvage_1_run-1");
  });

  it("issues one tool-free salvage and never a second", async () => {
    const { client, calls } = scripted([
      jsonResponse(429, { error: "LOOP_DETECTED", pattern: "IDENTICAL_RETRY", suggestedRescueModel: "cheap" }),
      jsonResponse(200, { ...reserveOk, approvedModel: "cheap", downgraded: true, estMicroUsd: 3 }),
      jsonResponse(200, { receipt }),
    ]);
    const result = await client.withCap(
      { ...request, costCategory: "EVAL", leaseTtlSeconds: 180 },
      async (view) => {
        expect(view.isSalvageTurn).toBe(true);
        expect(view.disableTools).toBe(true);
        expect(view.approvedModel).toBe("cheap");
        return { output: "partial", outputTokens: 20 };
      },
    );
    expect(result.output).toBe("partial");
    const reserves = calls.filter((call) => call.url.endsWith("/v1/reserve"));
    expect(reserves).toHaveLength(1 + 1);
    expect(reserves[1]?.body.runId).toBeUndefined();
    expect(reserves[1]?.body.stepFingerprint).toBeUndefined();
    expect(reserves[1]?.body.maxOutputTokens).toBe(512);
    expect(reserves[1]?.body.model).toBe("cheap");
    expect(reserves[1]?.body.costCategory).toBe("EVAL");
    expect(reserves[1]?.body.leaseTtlSeconds).toBe(180);
  });

  it("does not salvage again when the salvage reserve is itself denied", async () => {
    for (const error of ["LOOP_DETECTED", "BUDGET_EXCEEDED", "TENANT_FROZEN"]) {
      const { client, calls } = scripted([
        jsonResponse(429, { error: "LOOP_DETECTED", suggestedRescueModel: "cheap" }),
        jsonResponse(429, { error }),
      ]);
      await expect(client.withCap(request, async () => ({ output: "nope" }))).rejects.toMatchObject({
        code: "LOOP_DETECTED",
      });
      expect(calls.filter((call) => call.url.endsWith("/v1/reserve"))).toHaveLength(2);
    }
  });

  it("surfaces a caller error thrown during the salvage turn", async () => {
    const { client } = scripted([
      jsonResponse(429, { error: "LOOP_DETECTED", suggestedRescueModel: "cheap" }),
      jsonResponse(200, { ...reserveOk, approvedModel: "cheap", downgraded: true }),
      jsonResponse(200, { receipt }),
    ]);
    await expect(
      client.withCap(request, async (view) => {
        if (view.isSalvageTurn) throw new Error("salvage callback failed");
        return { output: "nope" };
      }),
    ).rejects.toThrow("salvage callback failed");
  });

  it("does not cancel a completed withCap callback when settle(COMPLETED) fails", async () => {
    const { client, calls } = clientWith(
      async (input) => {
        if (String(input).endsWith("/v1/settle")) {
          return jsonResponse(503, { error: "UNAVAILABLE" });
        }
        return jsonResponse(200, reserveOk);
      },
      { onUnavailable: "fail-open" },
    );
    let fnCalls = 0;
    await expect(
      client.withCap(
        { tenantId: "acme", model: "flagship", maxOutputTokens: 100 },
        async () => {
          fnCalls += 1;
          return { output: "real-output", inputTokens: 10, outputTokens: 20 };
        },
      ),
    ).rejects.toMatchObject({ name: "MeterHoldUnavailableError", status: 503 });

    expect(fnCalls).toBe(1);
    const settles = calls.filter((call) => call.url.endsWith("/v1/settle"));
    expect(settles).toHaveLength(1);
    expect(settles[0]?.body).toMatchObject({
      outcome: "COMPLETED",
      inputTokens: 10,
      outputTokens: 20,
    });
  });
});
