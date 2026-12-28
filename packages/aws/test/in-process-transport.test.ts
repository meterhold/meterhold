import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { capMapKey, EVENT_SOURCE, InMemoryBudgetRepository, type DomainEvent, type EventBusPort } from "@meterhold/core";
import { mockClient } from "aws-sdk-client-mock";
import { describe, expect, it } from "vitest";
import { MeterHoldClient, type MeterHoldTransport } from "../../sdk/src/index.js";
import { EventBridgeBus } from "../src/eventbridge-bus.js";
import { inProcessTransport } from "../src/in-process-transport.js";
import { pair } from "./support.js";

function sdkTransport(transport: ReturnType<typeof inProcessTransport>): MeterHoldTransport {
  return {
    async reserve(body) {
      const res = await transport.reserve(body);
      if (!res.ok) return res;
      const { tenantStatus, ...rest } = res.value;
      return {
        ok: true,
        value: {
          ...rest,
          ...(tenantStatus === "ACTIVE" || tenantStatus === "THROTTLED" ? { tenantStatus } : {}),
        },
      };
    },
    settle: (body) => transport.settle(body),
  };
}

describe("inProcessTransport", () => {
  it("reserves and settles through the repository without HTTP", async () => {
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 1_000_000,
      rateCard: pair,
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: { newReservationId: () => "res_local" },
    });
    const transport = inProcessTransport(repo);
    const reserved = await transport.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estMicroUsd: 10,
    });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    expect(reserved.value.reservationId).toBe("res_local");
    expect(reserved.value.downgraded).toBe(false);
    const settled = await transport.settle({
      reservationId: reserved.value.reservationId,
      actualMicroUsd: 4,
      outcome: "COMPLETED",
    });
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.value.actualMicroUsd).toBe(4);
  });

  it("returns the repository deny without throwing", async () => {
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 1,
      rateCard: pair,
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: { newReservationId: () => "res_local" },
    });
    const denied = await inProcessTransport(repo).reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 1_000_000,
    });
    expect(denied.ok).toBe(false);
    if (denied.ok) return;
    expect(denied.status).toBe(429);
    expect(denied.code).toBe("BUDGET_EXCEEDED");
  });

  it("forwards THROTTLED tenantStatus and v0.4.0 SettlementReceipt fields through MeterHoldClient", async () => {
    let seq = 0;
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 1_000_000,
      rateCard: pair,
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: {
        newReservationId: () => {
          seq += 1;
          return `res_local_${seq}`;
        },
      },
    });
    const client = new MeterHoldClient({ transport: sdkTransport(inProcessTransport(repo)) });

    // Seed the monthly cap record, then mark it THROTTLED
    const initial = await client.reserve({
      tenantId: "acme",
      model: "cheap",
      maxOutputTokens: 0,
      estimatedInputTokens: 100_000,
      costCategory: "COGS",
    });
    expect(initial.tenantStatus).toBe("ACTIVE");
    await client.openLease(initial).settle({ inputTokens: 100_000, outputTokens: 0 });

    const cap = repo.debugState().caps.get(capMapKey("acme", "2026-12"));
    expect(cap).toBeDefined();
    if (cap) cap.status = "THROTTLED";

    const throttled = await client.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 100_000,
      costCategory: "COGS",
    });
    expect(throttled.downgraded).toBe(true);
    expect(throttled.approvedModel).toBe("cheap");
    expect(throttled.tenantStatus).toBe("THROTTLED");

    const lease = client.openLease(throttled);
    expect(lease.tenantStatus).toBe("THROTTLED");
    const receipt = await lease.settle({ inputTokens: 100_000, outputTokens: 0 });
    expect(receipt.costCategory).toBe("COGS");
    expect(receipt.fallbackSavingsMicroUsd).toBe(90_000);
    expect(receipt.preventedMicroUsd).toBe(90_000);
    expect(receipt.schema).toBe("compositelogic.meterhold.receipt.v1");
  });

  it("forwards DEDUPED_REPLAY fields end-to-end through MeterHoldClient.holdAction", async () => {
    let seq = 0;
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 1_000_000,
      rateCard: pair,
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: {
        newReservationId: () => {
          seq += 1;
          return `res_act_${seq}`;
        },
      },
    });
    const client = new MeterHoldClient({ transport: sdkTransport(inProcessTransport(repo)) });
    let executions = 0;
    const actionInput = {
      tenantId: "acme",
      runId: "run-1",
      rootRunId: "root-1",
      maxRootRunMicroUsd: 100_000,
      maxRunMicroUsd: 100_000,
      action: "firecrawl.scrape",
      toolVendor: "firecrawl",
      actionId: "scrape-1",
      args: { url: "https://example.com" },
      estMicroUsd: 5_000,
      idempotency: { mode: "run" as const },
      receiptSummary: "scraped-ok",
    };

    const first = await client.holdAction(actionInput, async () => {
      executions += 1;
      return "html-body";
    });
    expect(first.decision).toBe("HELD");
    expect(executions).toBe(1);

    const replay = await client.holdAction(actionInput, async () => {
      executions += 1;
      return "should-not-run";
    });
    expect(executions).toBe(1);
    expect(replay).toEqual({
      decision: "DEDUPED_REPLAY",
      chargedMicroUsd: 0,
      preventedMicroUsd: 5_000,
      cachedReceipt: expect.objectContaining({ receiptSummary: "scraped-ok" }),
    });
  });

  it("publishes BudgetThresholdReached and BudgetBreached events to optional bus without failing reserve on bus error", async () => {
    let seq = 0;
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 100,
      softWarnPct: 80,
      rateCard: pair,
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: {
        newReservationId: () => {
          seq += 1;
          return `res_bus_${seq}`;
        },
      },
    });
    const published: DomainEvent[] = [];
    let shouldFailBus = false;
    const busErrors: { error: unknown; detailType: string }[] = [];
    const bus: EventBusPort = {
      async publish(event) {
        if (shouldFailBus) throw new Error("eventbridge outage");
        published.push(event);
      },
    };
    const transport = inProcessTransport(repo, bus, {
      onEventError: (error, event) => {
        busErrors.push({ error, detailType: event.detailType });
      },
    });

    const thresholdOk = await transport.reserve({
      tenantId: "acme",
      model: "cheap",
      maxOutputTokens: 0,
      estMicroUsd: 85,
    });
    expect(thresholdOk.ok).toBe(true);
    expect(published.map((e) => e.detailType)).toEqual(["BudgetThresholdReached"]);

    const breachedDenied = await transport.reserve({
      tenantId: "acme",
      model: "cheap",
      maxOutputTokens: 0,
      estMicroUsd: 50,
    });
    expect(breachedDenied.ok).toBe(false);
    expect(published.map((e) => e.detailType)).toEqual(["BudgetThresholdReached", "BudgetBreached"]);

    // When bus throws on both ok and denied events, reserve still succeeds/denies cleanly and reports to onEventError
    shouldFailBus = true;
    const failOk = await transport.reserve({
      tenantId: "beta",
      model: "cheap",
      maxOutputTokens: 0,
      estMicroUsd: 90,
    });
    expect(failOk.ok).toBe(true);

    const failDenied = await transport.reserve({
      tenantId: "beta",
      model: "cheap",
      maxOutputTokens: 0,
      estMicroUsd: 50,
    });
    expect(failDenied.ok).toBe(false);
    expect(busErrors.map((e) => e.detailType)).toEqual(["BudgetThresholdReached", "BudgetBreached"]);
  });

  it("EventBridgeBus throws when PutEvents returns FailedEntryCount > 0", async () => {
    const client = new EventBridgeClient({ region: "us-east-1" });
    const ebMock = mockClient(client);
    const bus = new EventBridgeBus(client, "meterhold-events", "control-plane-events");
    const sampleEvent: DomainEvent = {
      source: EVENT_SOURCE,
      detailType: "BudgetBreached",
      detail: {
        tenantId: "acme",
        period: "2026-12",
        hardCapMicroUsd: 100,
        spentMicroUsd: 90,
        reservedMicroUsd: 10,
        requestedMicroUsd: 25,
      },
    };

    ebMock.on(PutEventsCommand).resolves({
      FailedEntryCount: 1,
      Entries: [
        { EventId: "evt-ok" },
        { ErrorCode: "InternalFailure", ErrorMessage: "Control plane bus unavailable" },
      ],
    });
    await expect(bus.publish(sampleEvent)).rejects.toThrow(
      /InternalFailure.*Control plane bus unavailable/,
    );

    ebMock.on(PutEventsCommand).resolves({
      FailedEntryCount: 0,
      Entries: [{ EventId: "evt-1" }, { EventId: "evt-2" }],
    });
    await expect(bus.publish(sampleEvent)).resolves.toBeUndefined();
  });

  it("forwards shadowMode, shadowDecision, shadowReason, suggestedModel, and SHADOW tenantStatus", async () => {
    let seq = 0;
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 50,
      rateCard: pair,
      enforcementMode: "enforce",
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: {
        newReservationId: () => {
          seq += 1;
          return `res_inproc_sh_${seq}`;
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

    const transport = inProcessTransport(repo);

    // 1. Cap overflow where cheap (10) fits remaining 15 -> WOULD_DOWNGRADE + suggestedModel
    const wouldDowngrade = await transport.reserve({
      tenantId: "pilot",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 100,
    });
    expect(wouldDowngrade.ok).toBe(true);
    if (!wouldDowngrade.ok) return;
    expect(wouldDowngrade.value).toMatchObject({
      reservationId: "res_inproc_sh_1",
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

    // 2. Over cap where neither flagship nor cheap fits -> WOULD_DENY / BUDGET_EXCEEDED
    const wouldDeny = await transport.reserve({
      tenantId: "pilot",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 100,
    });
    expect(wouldDeny.ok).toBe(true);
    if (!wouldDeny.ok) return;
    expect(wouldDeny.value).toMatchObject({
      reservationId: "res_inproc_sh_2",
      tenantStatus: "SHADOW",
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "BUDGET_EXCEEDED",
    });
  });
});
