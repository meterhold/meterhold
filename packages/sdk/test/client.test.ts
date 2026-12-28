import { describe, expect, it } from "vitest";
import { MeterHoldUnavailableError } from "../src/index.js";
import { clientWith, jsonResponse, receipt, reserveOk } from "./support.js";

describe("MeterHoldClient.holdAction settlement exception safety", () => {
  it("retries transient settle UNAVAILABLE once after fn() succeeds and NEVER cancels a completed paid action at $0 if settle still fails", async () => {
    // 1. First settle fails with 503 UNAVAILABLE, immediate retry succeeds => returns HELD without re-running fn() or cancelling
    let settleCalls = 0;
    const { client: retryClient, calls: retryHistory } = clientWith(async (input) => {
      if (String(input).endsWith("/v1/reserve")) {
        return jsonResponse(200, { ...reserveOk, reservationId: "res_paid_1", estMicroUsd: 5_000 });
      }
      settleCalls += 1;
      if (settleCalls === 1) {
        return jsonResponse(503, { error: "UNAVAILABLE", message: "transient blip" });
      }
      return jsonResponse(200, {
        receipt: { ...receipt, reservationId: "res_paid_1", actualMicroUsd: 5_000 },
      });
    });

    let actionExecutions = 0;
    const held = await retryClient.holdAction(
      {
        tenantId: "acme",
        runId: "run-paid-1",
        action: "stripe.charge",
        estMicroUsd: 5_000,
        receiptSummary: "ch_123",
      },
      async () => {
        actionExecutions += 1;
        return { chargeId: "ch_123" };
      },
    );
    expect(actionExecutions).toBe(1);
    expect(held).toMatchObject({
      decision: "HELD",
      value: { chargeId: "ch_123" },
      chargedMicroUsd: 5_000,
    });
    const retrySettles = retryHistory.filter((c) => c.url.endsWith("/v1/settle"));
    expect(retrySettles).toHaveLength(2);
    expect(retrySettles[0]?.body).toMatchObject({
      reservationId: "res_paid_1",
      outcome: "COMPLETED",
      actualMicroUsd: 5_000,
      receiptSummary: "ch_123",
    });
    expect(retrySettles[1]?.body).toMatchObject({
      reservationId: "res_paid_1",
      outcome: "COMPLETED",
      actualMicroUsd: 5_000,
      receiptSummary: "ch_123",
    });

    // 2. Both settle attempts fail with 503 UNAVAILABLE => rethrows MeterHoldUnavailableError and NEVER sends CANCELLED at $0
    const { client: downClient, calls: downHistory } = clientWith(async (input) => {
      if (String(input).endsWith("/v1/reserve")) {
        return jsonResponse(200, { ...reserveOk, reservationId: "res_paid_2", estMicroUsd: 8_000 });
      }
      return jsonResponse(503, { error: "UNAVAILABLE" });
    });

    let persistentExecutions = 0;
    await expect(
      downClient.holdAction(
        {
          tenantId: "acme",
          runId: "run-paid-2",
          action: "firecrawl.scrape",
          estMicroUsd: 8_000,
        },
        async () => {
          persistentExecutions += 1;
          return "scraped-data";
        },
      ),
    ).rejects.toBeInstanceOf(MeterHoldUnavailableError);

    expect(persistentExecutions).toBe(1);
    const downSettles = downHistory.filter((c) => c.url.endsWith("/v1/settle"));
    expect(downSettles).toHaveLength(2);
    for (const call of downSettles) {
      expect(call.body.outcome).toBe("COMPLETED");
      expect(call.body.actualMicroUsd).toBe(8_000);
    }

    // 3. When fn() itself throws, holdAction still cancels (or marks FAILED_RETRYABLE) at $0
    const { client: failFnClient, calls: failFnHistory } = clientWith(async (input) => {
      if (String(input).endsWith("/v1/reserve")) {
        return jsonResponse(200, { ...reserveOk, reservationId: "res_paid_3", estMicroUsd: 3_000 });
      }
      return jsonResponse(200, {
        receipt: { ...receipt, reservationId: "res_paid_3", actualMicroUsd: 0 },
      });
    });

    await expect(
      failFnClient.holdAction(
        {
          tenantId: "acme",
          runId: "run-paid-3",
          action: "exa.search",
          estMicroUsd: 3_000,
          retryableOnThrow: true,
        },
        async () => {
          throw new Error("tool timeout");
        },
      ),
    ).rejects.toThrow("tool timeout");

    const failFnSettles = failFnHistory.filter((c) => c.url.endsWith("/v1/settle"));
    expect(failFnSettles).toHaveLength(1);
    expect(failFnSettles[0]?.body).toEqual({
      reservationId: "res_paid_3",
      outcome: "FAILED_RETRYABLE",
      actualMicroUsd: 0,
    });
  });
});
