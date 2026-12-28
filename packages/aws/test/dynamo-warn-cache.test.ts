import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { DynamoBudgetRepository } from "../src/dynamo-budget-repo.js";
import { MAX_WARN_CACHE_ENTRIES, WarnProbeCache } from "../src/repo/warn-cache.js";
import { conditional, harness, pair } from "./support.js";

const reserve = {
  tenantId: "acme",
  model: "flagship",
  maxOutputTokens: 0,
  estMicroUsd: 1,
};

function failedWith(item: Record<string, unknown>): Error {
  return Object.assign(conditional(), { Item: item });
}

describe("soft-warn probe cache", () => {
  const now = new Date("2026-12-17T00:00:00.000Z");
  const { mock, repo } = harness(now);

  beforeEach(() => {
    mock.reset();
    mock.on(TransactWriteCommand).resolves({});
    now.setTime(Date.parse("2026-12-17T00:00:00.000Z"));
  });

  it("asks for the old item when the warn condition fails", async () => {
    mock.on(UpdateCommand).rejects(conditional());
    await repo.reserve({ ...reserve, tenantId: "probe", idempotencyKey: "probe" });
    const update = mock.commandCalls(UpdateCommand)[0]?.args[0]?.input;
    expect(update?.ReturnValuesOnConditionCheckFailure).toBe("ALL_OLD");
  });

  it("skips later probes for the rest of the period once the warning has fired", async () => {
    mock.on(UpdateCommand).rejects(failedWith({ lastWarnAlertEpoch: 1_700_000_000 }));
    await repo.reserve({ ...reserve, tenantId: "warned", idempotencyKey: "warned-1" });
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(1);
    now.setUTCMinutes(30);
    await repo.reserve({ ...reserve, tenantId: "warned", idempotencyKey: "warned-2" });
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(1);
  });

  it("skips for 60 seconds while utilization stays under 60 percent", async () => {
    mock.on(UpdateCommand).rejects(
      failedWith({ headroomMicroUsd: 500, softWarnHeadroomMicroUsd: 200, hardCapMicroUsd: 1_000 }),
    );
    await repo.reserve({ ...reserve, tenantId: "low", idempotencyKey: "low-1" });
    now.setUTCSeconds(30);
    await repo.reserve({ ...reserve, tenantId: "low", idempotencyKey: "low-2" });
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(1);
    now.setUTCSeconds(61);
    await repo.reserve({ ...reserve, tenantId: "low", idempotencyKey: "low-3" });
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(2);
  });

  it("refreshes after 10 seconds between 60 and 80 percent", async () => {
    mock.on(UpdateCommand).rejects(
      failedWith({ headroomMicroUsd: 350, softWarnHeadroomMicroUsd: 200, hardCapMicroUsd: 1_000 }),
    );
    await repo.reserve({ ...reserve, tenantId: "mid", idempotencyKey: "mid-1" });
    now.setUTCSeconds(9);
    await repo.reserve({ ...reserve, tenantId: "mid", idempotencyKey: "mid-2" });
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(1);
    now.setUTCSeconds(11);
    await repo.reserve({ ...reserve, tenantId: "mid", idempotencyKey: "mid-3" });
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(2);
  });

  it("decrements cached headroom and probes when later reserves reach the warn line", async () => {
    mock.on(UpdateCommand).rejects(
      failedWith({ headroomMicroUsd: 210, softWarnHeadroomMicroUsd: 200, hardCapMicroUsd: 1_000 }),
    );
    await repo.reserve({ ...reserve, tenantId: "debit", idempotencyKey: "debit-1" });
    for (let index = 2; index <= 10; index += 1) {
      await repo.reserve({ ...reserve, tenantId: "debit", idempotencyKey: `debit-${index}` });
    }
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(1);
    await repo.reserve({ ...reserve, tenantId: "debit", idempotencyKey: "debit-11" });
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(2);
  });

  it("reads a marshalled ALL_OLD item and still skips the next probe", async () => {
    mock.on(UpdateCommand).rejects(
      failedWith({
        headroomMicroUsd: { N: "500" },
        softWarnHeadroomMicroUsd: { N: "200" },
        hardCapMicroUsd: { N: "1000" },
      }),
    );
    await repo.reserve({ ...reserve, tenantId: "json", idempotencyKey: "json-1" });
    now.setUTCSeconds(30);
    await repo.reserve({ ...reserve, tenantId: "json", idempotencyKey: "json-2" });
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(1);
  });

  it("probes immediately when the cached headroom would cross the warn line", async () => {
    mock.on(UpdateCommand).rejects(
      failedWith({ headroomMicroUsd: 210, softWarnHeadroomMicroUsd: 200, hardCapMicroUsd: 1_000 }),
    );
    await repo.reserve({ ...reserve, tenantId: "cross", idempotencyKey: "cross-1" });
    await repo.reserve({ ...reserve, tenantId: "cross", idempotencyKey: "cross-2", estMicroUsd: 20 });
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(2);
  });

  it("emits the threshold event once and then stops probing", async () => {
    mock.on(UpdateCommand).resolves({
      Attributes: { hardCapMicroUsd: 1_000, spentMicroUsd: 800, reservedMicroUsd: 20, softWarnPct: 80 },
    });
    const first = await repo.reserve({ ...reserve, tenantId: "emit", idempotencyKey: "emit-1" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.events.map((event) => event.detailType)).toEqual(["BudgetThresholdReached"]);
    now.setUTCMinutes(20);
    await repo.reserve({ ...reserve, tenantId: "emit", idempotencyKey: "emit-2" });
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(1);
  });

  it("caps WarnProbeCache at 10,000 entries and evicts oldest entry", async () => {
    expect(MAX_WARN_CACHE_ENTRIES).toBe(10_000);

    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
    const boundMock = mockClient(doc);
    let updateProbes = 0;
    boundMock.on(UpdateCommand).callsFake(() => {
      updateProbes += 1;
      throw failedWith({ lastWarnAlertEpoch: 1_700_000_000 });
    });

    const cache = new WarnProbeCache();
    const ctx = {
      now,
      period: "2026-12",
      nowEpoch: Math.floor(now.getTime() / 1000),
      rateCard: pair,
      seedCap: 1_000,
      cooldown: 300,
      softWarnPct: 80,
      autoThrottleOnSoftWarn: false,
      enforcementMode: "enforce" as const,
    };

    for (let i = 0; i < 10_005; i += 1) {
      await cache.maybeSoftWarn(doc, "caps", `tenant-${i}`, ctx, 1);
    }
    expect(updateProbes).toBe(10_005);
    expect(cache.size).toBe(10_000);

    // Recent entry tenant-10004 is still cached and does not probe again
    await cache.maybeSoftWarn(doc, "caps", "tenant-10004", ctx, 1);
    expect(updateProbes).toBe(10_005);

    // Earliest entry tenant-0 was evicted and re-probes on next call
    await cache.maybeSoftWarn(doc, "caps", "tenant-0", ctx, 1);
    expect(updateProbes).toBe(10_006);
    expect(cache.size).toBe(10_000);
  });

  it("autoThrottleOnSoftWarn flips status to THROTTLED with #status <> :frozen guard and returns tenantStatus THROTTLED", async () => {
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
    const throttleMock = mockClient(doc);
    throttleMock.on(TransactWriteCommand).resolves({});
    throttleMock.on(UpdateCommand).resolves({
      Attributes: {
        hardCapMicroUsd: 1_000,
        spentMicroUsd: 800,
        reservedMicroUsd: 20,
        softWarnPct: 80,
        status: "THROTTLED",
      },
    });

    const throttleRepo = new DynamoBudgetRepository({
      doc,
      tableName: "caps",
      clock: { now: () => now },
      ids: { newReservationId: () => "res_throttle" },
      rateCard: pair,
      defaultHardCapMicroUsd: 1_000,
      autoThrottleOnSoftWarn: true,
      sleep: async () => undefined,
    });

    const throttledRes = await throttleRepo.reserve({ ...reserve, tenantId: "auto-on" });
    expect(throttledRes.ok).toBe(true);
    if (!throttledRes.ok) return;
    expect(throttledRes.tenantStatus).toBe("THROTTLED");
    expect(throttledRes.events.map((e) => e.detailType)).toEqual(["BudgetThresholdReached"]);

    const warnUpdate = throttleMock.commandCalls(UpdateCommand)[0]?.args[0]?.input;
    expect(warnUpdate?.ConditionExpression).toContain("#status = :active");
    expect(warnUpdate?.UpdateExpression).toBe("SET lastWarnAlertEpoch = :now, #status = :throttled");
    expect(warnUpdate?.ExpressionAttributeNames).toEqual({ "#status": "status" });
    expect(warnUpdate?.ExpressionAttributeValues).toMatchObject({
      ":throttled": "THROTTLED",
      ":active": "ACTIVE",
    });

    // When autoThrottleOnSoftWarn is false, omits #status completely and keeps tenantStatus ACTIVE
    const offMock = mockClient(doc);
    offMock.on(TransactWriteCommand).resolves({});
    offMock.on(UpdateCommand).resolves({
      Attributes: {
        hardCapMicroUsd: 1_000,
        spentMicroUsd: 800,
        reservedMicroUsd: 20,
        softWarnPct: 80,
      },
    });
    const offRepo = new DynamoBudgetRepository({
      doc,
      tableName: "caps",
      clock: { now: () => now },
      ids: { newReservationId: () => "res_no_throttle" },
      rateCard: pair,
      defaultHardCapMicroUsd: 1_000,
      autoThrottleOnSoftWarn: false,
      sleep: async () => undefined,
    });

    const activeRes = await offRepo.reserve({ ...reserve, tenantId: "auto-off" });
    expect(activeRes.ok).toBe(true);
    if (!activeRes.ok) return;
    expect(activeRes.tenantStatus).toBe("ACTIVE");
    const offUpdate = offMock.commandCalls(UpdateCommand)[0]?.args[0]?.input;
    expect(offUpdate?.UpdateExpression).toBe("SET lastWarnAlertEpoch = :now");
    expect(offUpdate?.ConditionExpression).not.toContain("#status");
    expect(offUpdate?.ExpressionAttributeNames).toBeUndefined();
  });

  it("maybeSoftWarn never mutates CAP.status in global shadow mode or on per-tenant SHADOW caps, while still emitting BudgetThresholdReached", async () => {
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
    const shadowMock = mockClient(doc);
    shadowMock.on(TransactWriteCommand).resolves({});
    shadowMock.on(UpdateCommand).resolves({
      Attributes: {
        hardCapMicroUsd: 1_000,
        spentMicroUsd: 800,
        reservedMicroUsd: 20,
        softWarnPct: 80,
        status: "ACTIVE",
      },
    });

    const globalShadowRepo = new DynamoBudgetRepository({
      doc,
      tableName: "caps",
      clock: { now: () => now },
      ids: { newReservationId: () => "res_global_shadow_warn" },
      rateCard: pair,
      defaultHardCapMicroUsd: 1_000,
      autoThrottleOnSoftWarn: true,
      enforcementMode: "shadow",
      sleep: async () => undefined,
    });

    const globalRes = await globalShadowRepo.reserve({ ...reserve, tenantId: "global-shadow-warn" });
    expect(globalRes.ok).toBe(true);
    if (!globalRes.ok) return;
    expect(globalRes.shadowMode).toBe(true);
    expect(globalRes.tenantStatus).toBe("ACTIVE");
    expect(globalRes.events.map((e) => e.detailType)).toEqual(["BudgetThresholdReached"]);

    const globalWarnInput = shadowMock.commandCalls(UpdateCommand)[0]?.args[0]?.input;
    expect(globalWarnInput?.UpdateExpression).toBe("SET lastWarnAlertEpoch = :now");
    expect(globalWarnInput?.ConditionExpression).not.toContain("#status");
    expect(globalWarnInput?.ExpressionAttributeNames).toBeUndefined();

    // Direct enforce-mode fallback when ALL_OLD reveals Item.status === "SHADOW" lacking lastWarnAlertEpoch
    shadowMock.reset();
    let updateCalls = 0;
    shadowMock.on(UpdateCommand).callsFake((input) => {
      updateCalls += 1;
      if (updateCalls === 1) {
        expect(input.ConditionExpression).toContain("#status = :active");
        throw failedWith({
          status: "SHADOW",
          headroomMicroUsd: 150,
          softWarnHeadroomMicroUsd: 200,
          hardCapMicroUsd: 1_000,
          spentMicroUsd: 800,
          reservedMicroUsd: 50,
          softWarnPct: 80,
        });
      }
      expect(input.UpdateExpression).toBe("SET lastWarnAlertEpoch = :now");
      expect(input.ExpressionAttributeNames).toBeUndefined();
      return {
        Attributes: {
          status: "SHADOW",
          hardCapMicroUsd: 1_000,
          spentMicroUsd: 800,
          reservedMicroUsd: 50,
          softWarnPct: 80,
        },
      };
    });

    const cache = new WarnProbeCache();
    const enforceCtx = {
      now,
      period: "2026-12",
      nowEpoch: Math.floor(now.getTime() / 1000),
      rateCard: pair,
      seedCap: 1_000,
      cooldown: 300,
      softWarnPct: 80,
      autoThrottleOnSoftWarn: true,
      enforcementMode: "enforce" as const,
    };
    const fallbackWarn = await cache.maybeSoftWarn(
      doc,
      "caps",
      "per-tenant-shadow",
      enforceCtx,
      10,
    );
    expect(updateCalls).toBe(2);
    expect(fallbackWarn.throttled).toBe(false);
    expect(fallbackWarn.events.map((e) => e.detailType)).toEqual(["BudgetThresholdReached"]);
  });
});
