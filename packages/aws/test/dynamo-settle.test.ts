import {
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DEFAULT_RATE_CARD, epochSeconds } from "@meterhold/core";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { DynamoBudgetRepository } from "../src/dynamo-budget-repo.js";
import { ledgerPk } from "../src/keys.js";
import { dropFailedSettleClauses, settleClauseIndices } from "../src/repo/clauses.js";
import { canceled, conditional, harness, pair } from "./support.js";

const openItem = {
  reservationId: "res_open",
  tenantId: "acme",
  period: "2026-12",
  requestedModel: "flagship",
  approvedModel: "flagship",
  estMicroUsd: 50,
  status: "OPEN",
  runId: "run-1",
  createdAt: "2026-12-17T00:00:00.000Z",
};

describe("DynamoBudgetRepository settle", () => {
  const { mock, repo } = harness(new Date("2027-01-02T00:00:00.000Z"));

  beforeEach(() => mock.reset());

  it("moves OPEN reserved spend onto the cap and the run", async () => {
    mock.on(GetCommand).resolves({ Item: openItem });
    mock.on(TransactWriteCommand).resolves({});
    const result = await repo.settle({ reservationId: "res_open", actualMicroUsd: 12, outcome: "COMPLETED" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.receipt).toEqual({
      reservationId: "res_open",
      tenantId: "acme",
      period: "2026-12",
      requestedModel: "flagship",
      approvedModel: "flagship",
      actualMicroUsd: 12,
      settledAt: "2027-01-02T00:00:00.000Z",
    });
    const items = mock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems;
    expect(items?.[1]?.Update?.UpdateExpression).toContain("reservedMicroUsd = reservedMicroUsd - :est");
    expect(items?.[1]?.Update?.UpdateExpression).toContain("spentMicroUsd = spentMicroUsd + :actual");
    expect(items?.[1]?.Update?.UpdateExpression).toContain("headroomMicroUsd = headroomMicroUsd + :refund");
    expect(items?.[1]?.Update?.Key).toEqual({ PK: "TENANT#acme", SK: "CAP#2026-12" });
    expect(items?.[2]?.Put?.Item?.PK).toBe(ledgerPk("acme", "2026-12"));
    expect(items?.[3]?.Update?.ConditionExpression).toContain("reservedMicroUsd >= :est");
    expect(items?.[3]?.Update?.UpdateExpression).toContain("reservedMicroUsd = reservedMicroUsd - :est");
    expect(items?.[3]?.Update?.UpdateExpression).toContain("spentMicroUsd = spentMicroUsd + :actual");
    expect(items?.[3]?.Update?.UpdateExpression).toContain("headroomMicroUsd = headroomMicroUsd + :refund");
  });

  it("adds EXPIRED actual spend without subtracting the estimate again", async () => {
    mock.on(GetCommand).resolves({ Item: { ...openItem, status: "EXPIRED" } });
    mock.on(TransactWriteCommand).resolves({});
    const result = await repo.settle({ reservationId: "res_open", actualMicroUsd: 9 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.receipt.settledAfterExpiry).toBe(true);
    const items = mock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems;
    expect(items?.[0]?.Update?.UpdateExpression).toContain("settledAfterExpiry = :true");
    expect(items?.[1]?.Update?.UpdateExpression).toBe(
      "SET spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd - :actual, updatedAt = :now, #costBucket = if_not_exists(#costBucket, :zeroCost) + :actual",
    );
    expect(items?.[1]?.Update?.ExpressionAttributeNames).toEqual({
      "#costBucket": "unclassifiedSpentMicroUsd",
    });
    expect(items?.[1]?.Update?.ConditionExpression).toBe("attribute_exists(PK)");
    expect(items?.[2]?.Put?.Item?.settledAfterExpiry).toBe(true);
    expect(items?.[3]?.Update?.ConditionExpression).toBe("attribute_exists(PK)");
    expect(items?.[3]?.Update?.UpdateExpression).toBe(
      "SET spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd - :actual",
    );
    expect(items?.[3]?.Update?.UpdateExpression).not.toContain("reservedMicroUsd");
  });

  it("retries without the run item when the run ttl has elapsed", async () => {
    mock.on(GetCommand).resolves({ Item: openItem });
    let calls = 0;
    mock.on(TransactWriteCommand).callsFake((input: TransactWriteCommandInput) => {
      calls += 1;
      if (calls === 1) {
        throw canceled([
          { Code: "None" },
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
        ]);
      }
      expect(input.TransactItems).toHaveLength(3);
      return {};
    });
    const result = await repo.settle({ reservationId: "res_open", actualMicroUsd: 4 });
    expect(result.ok).toBe(true);
    expect(calls).toBe(2);
  });

  it("re-reads when a concurrent reclaim fails the reservation, cap, and run together", async () => {
    let reads = 0;
    mock.on(GetCommand).callsFake(() => {
      reads += 1;
      if (reads === 1) return { Item: openItem };
      return {
        Item: {
          ...openItem,
          status: "SETTLED",
          actualMicroUsd: 4,
          settledAt: "2027-01-02T00:00:01.000Z",
        },
      };
    });
    mock.on(TransactWriteCommand).callsFake(() => {
      throw canceled([
        { Code: "ConditionalCheckFailed" },
        { Code: "ConditionalCheckFailed" },
        { Code: "None" },
        { Code: "ConditionalCheckFailed" },
      ]);
    });
    const result = await repo.settle({ reservationId: "res_open", actualMicroUsd: 4 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.idempotent).toBe(true);
    expect(result.receipt.actualMicroUsd).toBe(4);
    expect(reads).toBe(2);
    expect(mock.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  it("is idempotent once settled and does not write again", async () => {
    mock.on(GetCommand).resolves({
      Item: {
        ...openItem,
        status: "SETTLED",
        actualMicroUsd: 12,
        settledAt: "2026-12-17T00:10:00.000Z",
      },
    });
    const result = await repo.settle({ reservationId: "res_open", actualMicroUsd: 99 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.idempotent).toBe(true);
    expect(result.receipt.actualMicroUsd).toBe(12);
    expect(result.receipt.settledAt).toBe("2026-12-17T00:10:00.000Z");
    expect(mock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("scales >200K total context in actualOf and preventedOf and increments #costBucket", async () => {
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
    const sonnetMock = mockClient(doc);
    const sonnetRepo = new DynamoBudgetRepository({
      doc,
      tableName: "caps",
      clock: { now: () => new Date("2027-01-02T00:00:00.000Z") },
      rateCard: DEFAULT_RATE_CARD,
      defaultHardCapMicroUsd: 10_000_000,
    });
    sonnetMock.on(GetCommand).resolves({
      Item: {
        reservationId: "res_ctx",
        tenantId: "acme",
        period: "2026-12",
        requestedModel: "claude-opus-4-5",
        approvedModel: "claude-sonnet-4-5",
        estMicroUsd: 600_000,
        status: "OPEN",
        costCategory: "COGS",
        createdAt: "2026-12-17T00:00:00.000Z",
      },
    });
    sonnetMock.on(TransactWriteCommand).resolves({});

    const result = await sonnetRepo.settle({
      reservationId: "res_ctx",
      inputTokens: 30_000,
      cacheReadTokens: 180_000,
      outputTokens: 10_000,
      outcome: "COMPLETED",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // >200K total context (210K): Sonnet 4.5 input 2x ($6/1M -> 180_000), cacheRead 2x ($0.60/1M -> 108_000), output 1.5x ($22.50/1M -> 225_000) = 513_000
    expect(result.receipt.actualMicroUsd).toBe(513_000);
    expect(result.receipt.costCategory).toBe("COGS");
    expect(result.receipt.fallbackSavingsMicroUsd).toBe(2_052_000);

    const items = sonnetMock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems;
    expect(items?.[1]?.Update?.UpdateExpression).toContain(
      "#costBucket = if_not_exists(#costBucket, :zeroCost) + :actual",
    );
    expect(items?.[1]?.Update?.ExpressionAttributeNames).toEqual({
      "#costBucket": "cogsSpentMicroUsd",
    });
    expect(items?.[1]?.Update?.ExpressionAttributeValues?.[":zeroCost"]).toBe(0);
    expect(items?.[2]?.Put?.Item?.costCategory).toBe("COGS");
  });

  it("omits #costBucket and :zeroCost completely when outcome is CANCELLED or actual is 0", async () => {
    mock.on(GetCommand).resolves({ Item: { ...openItem, costCategory: "R_AND_D" } });
    mock.on(TransactWriteCommand).resolves({});

    const cancelled = await repo.settle({ reservationId: "res_open", outcome: "CANCELLED" });
    expect(cancelled.ok).toBe(true);
    const cancelCap = mock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems?.[1]?.Update;
    expect(cancelCap?.UpdateExpression).not.toContain("#costBucket");
    expect(cancelCap?.ExpressionAttributeNames).toBeUndefined();
    expect(cancelCap?.ExpressionAttributeValues).not.toHaveProperty(":zeroCost");

    mock.reset();
    mock.on(GetCommand).resolves({ Item: { ...openItem, costCategory: "EVAL" } });
    mock.on(TransactWriteCommand).resolves({});

    const zeroCompleted = await repo.settle({
      reservationId: "res_open",
      actualMicroUsd: 0,
      outcome: "COMPLETED",
    });
    expect(zeroCompleted.ok).toBe(true);
    const zeroCap = mock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems?.[1]?.Update;
    expect(zeroCap?.UpdateExpression).not.toContain("#costBucket");
    expect(zeroCap?.ExpressionAttributeNames).toBeUndefined();
    expect(zeroCap?.ExpressionAttributeValues).not.toHaveProperty(":zeroCost");
  });

  it("handles actual > est overage on OPEN reservation by subtracting only estMicroUsd from reservedMicroUsd", async () => {
    mock.on(GetCommand).resolves({ Item: openItem });
    mock.on(TransactWriteCommand).resolves({});

    const result = await repo.settle({
      reservationId: "res_open",
      actualMicroUsd: 85,
      outcome: "COMPLETED",
    });
    expect(result.ok).toBe(true);
    const items = mock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems;
    const capUpdate = items?.[1]?.Update;
    expect(capUpdate?.ConditionExpression).toBe("reservedMicroUsd >= :est");
    expect(capUpdate?.UpdateExpression).toContain("reservedMicroUsd = reservedMicroUsd - :est");
    expect(capUpdate?.ExpressionAttributeValues?.[":est"]).toBe(50);
    expect(capUpdate?.ExpressionAttributeValues?.[":actual"]).toBe(85);
    expect(capUpdate?.ExpressionAttributeValues?.[":refund"]).toBe(-35);
    const runUpdate = items?.[3]?.Update;
    expect(runUpdate?.ExpressionAttributeValues?.[":est"]).toBe(50);
    expect(runUpdate?.ExpressionAttributeValues?.[":refund"]).toBe(-35);
  });

  it("persists bounded receiptSummary without dedupeKey and preserves costCategory + settledAfterExpiry on idempotent retry", async () => {
    const { runId: _unusedRun, ...noDedupeExpired } = openItem;
    mock.on(GetCommand).resolves({
      Item: { ...noDedupeExpired, status: "EXPIRED", costCategory: "EVAL" },
    });
    mock.on(TransactWriteCommand).resolves({});

    const hugeSummary = "s".repeat(5_000);
    const settled = await repo.settle({
      reservationId: "res_open",
      actualMicroUsd: 14,
      outcome: "COMPLETED",
      receiptSummary: hugeSummary,
    });
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.receipt.costCategory).toBe("EVAL");
    expect(settled.receipt.settledAfterExpiry).toBe(true);

    const items = mock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems;
    const resUpdate = items?.[0]?.Update;
    expect(resUpdate?.UpdateExpression).toContain("settledAfterExpiry = :true");
    expect(resUpdate?.UpdateExpression).toContain("receiptSummary = :summary");
    expect(resUpdate?.ExpressionAttributeValues?.[":true"]).toBe(true);
    const storedResSummary = String(resUpdate?.ExpressionAttributeValues?.[":summary"] ?? "");
    expect(Buffer.byteLength(storedResSummary, "utf8")).toBeLessThanOrEqual(4_096);

    const ledgerItem = items?.[2]?.Put?.Item;
    expect(ledgerItem?.costCategory).toBe("EVAL");
    expect(ledgerItem?.settledAfterExpiry).toBe(true);
    expect(ledgerItem?.receiptSummary).toBe(storedResSummary);

    mock.reset();
    mock.on(GetCommand).resolves({
      Item: {
        ...noDedupeExpired,
        status: "SETTLED",
        costCategory: "EVAL",
        settledAfterExpiry: true,
        actualMicroUsd: 14,
        settledAt: "2027-01-02T00:00:00.000Z",
      },
    });
    const retry = await repo.settle({ reservationId: "res_open", actualMicroUsd: 99 });
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.idempotent).toBe(true);
    expect(retry.receipt).toEqual({
      reservationId: "res_open",
      tenantId: "acme",
      period: "2026-12",
      requestedModel: "flagship",
      approvedModel: "flagship",
      actualMicroUsd: 14,
      settledAt: "2027-01-02T00:00:00.000Z",
      costCategory: "EVAL",
      settledAfterExpiry: true,
    });
  });

  it("guards dedupeSettle by reservationId and retries late settlement without dedupe clause when superseded", async () => {
    mock.on(GetCommand).resolves({
      Item: {
        ...openItem,
        reservationId: "res_1",
        status: "EXPIRED",
        rootRunId: "root-1",
        dedupeKey: "dk_shared",
      },
    });
    let calls = 0;
    mock.on(TransactWriteCommand).callsFake((input: TransactWriteCommandInput) => {
      calls += 1;
      const items = input.TransactItems ?? [];
      if (calls === 1) {
        expect(items).toHaveLength(6);
        const dedupeUpdate = items[5]?.Update;
        expect(dedupeUpdate?.Key).toEqual({ PK: "TENANT#acme#DEDUPE#dk_shared", SK: "META" });
        expect(dedupeUpdate?.ConditionExpression).toContain("reservationId = :resId");
        expect(dedupeUpdate?.ExpressionAttributeValues?.[":resId"]).toBe("res_1");
        throw canceled([
          { Code: "None" },
          { Code: "None" },
          { Code: "None" },
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
        ]);
      }
      expect(items).toHaveLength(5);
      expect(items.some((entry) => String(entry.Update?.Key?.PK ?? "").includes("DEDUPE#"))).toBe(false);
      return {};
    });

    const settled = await repo.settle({
      reservationId: "res_1",
      actualMicroUsd: 18,
      outcome: "COMPLETED",
      receiptSummary: "late-worker-1",
    });
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.httpStatus).toBe(200);
    expect(settled.receipt.settledAfterExpiry).toBe(true);
    expect(settled.receipt.actualMicroUsd).toBe(18);
    expect(calls).toBe(2);
  });

  it("expires open reservation instead of cancelling when Worker 2 supersedes expired dedupe lease, allowing Worker 1 to late-settle actual spend", async () => {
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
    const liveMock = mockClient(doc);
    let currentNow = new Date("2026-12-17T00:00:00.000Z");
    let idSeq = 0;
    const liveRepo = new DynamoBudgetRepository({
      doc,
      tableName: "caps",
      clock: { now: () => currentNow },
      ids: {
        newReservationId: () => {
          idSeq += 1;
          return `res_${idSeq}`;
        },
      },
      rateCard: pair,
      defaultHardCapMicroUsd: 500,
      sleep: async () => undefined,
    });

    const store = new Map<string, Record<string, unknown>>();
    const keyOf = (key: Record<string, unknown> | undefined): string =>
      `${String(key?.PK ?? "")}::${String(key?.SK ?? "")}`;

    liveMock.on(GetCommand).callsFake((input) => {
      const found = store.get(keyOf(input.Key));
      return found ? { Item: { ...found } } : {};
    });

    liveMock.on(UpdateCommand).callsFake((input) => {
      const k = keyOf(input.Key);
      const existing = store.get(k);
      const cond = String(input.ConditionExpression ?? "");
      if (cond.includes("attribute_not_exists(lastWarnAlertEpoch)")) {
        throw conditional();
      }
      if (cond.includes("reservedMicroUsd >= :est")) {
        const est = Number(input.ExpressionAttributeValues?.[":est"] ?? 0);
        if (!existing || Number(existing.reservedMicroUsd ?? 0) < est) throw conditional();
        store.set(k, {
          ...existing,
          reservedMicroUsd: Number(existing.reservedMicroUsd ?? 0) - est,
          headroomMicroUsd: Number(existing.headroomMicroUsd ?? 0) + est,
        });
      }
      return {};
    });

    liveMock.on(TransactWriteCommand).callsFake((input) => {
      const txItems = input.TransactItems ?? [];
      const reasons: { Code: string }[] = [];
      let failed = false;

      for (const entry of txItems) {
        if (entry.Update) {
          const k = keyOf(entry.Update.Key);
          const existing = store.get(k);
          const cond = String(entry.Update.ConditionExpression ?? "");
          const vals = entry.Update.ExpressionAttributeValues ?? {};
          let ok = true;
          if (cond.includes("reservationId = :resId") && existing?.reservationId !== vals[":resId"]) {
            ok = false;
          }
          if (cond.includes("#status = :open") && existing?.status !== "OPEN") {
            ok = false;
          }
          if (cond.includes("#status = :expired") && existing?.status !== "EXPIRED") {
            ok = false;
          }
          if (!ok) {
            reasons.push({ Code: "ConditionalCheckFailed" });
            failed = true;
            continue;
          }
        }
        reasons.push({ Code: "None" });
      }
      if (failed) throw canceled(reasons);

      for (const entry of txItems) {
        if (entry.Put?.Item) {
          store.set(keyOf(entry.Put.Item), { ...entry.Put.Item });
          continue;
        }
        if (!entry.Update) continue;
        const k = keyOf(entry.Update.Key);
        const pk = String(entry.Update.Key?.PK ?? "");
        const sk = String(entry.Update.Key?.SK ?? "");
        const vals = entry.Update.ExpressionAttributeValues ?? {};
        const upd = String(entry.Update.UpdateExpression ?? "");
        const prev = store.get(k) ?? { PK: pk, SK: sk };

        if (pk.startsWith("RES#")) {
          const nextStatus = (vals[":next"] ?? vals[":expired"] ?? prev.status) as string;
          const next: Record<string, unknown> = {
            ...prev,
            status: nextStatus,
            ...(vals[":actual"] !== undefined ? { actualMicroUsd: vals[":actual"] } : {}),
            ...(vals[":now"] !== undefined ? { settledAt: vals[":now"] } : {}),
            ...(vals[":true"] === true ? { settledAfterExpiry: true } : {}),
          };
          if (upd.includes("REMOVE GSI1PK, GSI1SK")) {
            delete next.GSI1PK;
            delete next.GSI1SK;
          }
          store.set(k, next);
        } else if (sk.startsWith("CAP#")) {
          const hard = Number(prev.hardCapMicroUsd ?? vals[":seedCap"] ?? 500);
          let reserved = Number(prev.reservedMicroUsd ?? 0);
          let spent = Number(prev.spentMicroUsd ?? 0);
          let headroom = Number(prev.headroomMicroUsd ?? hard);
          if (upd.includes("reservedMicroUsd - :est")) {
            reserved -= Number(vals[":est"] ?? 0);
          } else if (upd.includes("+ :est")) {
            reserved += Number(vals[":est"] ?? 0);
            headroom -= Number(vals[":est"] ?? 0);
          }
          if (upd.includes("spentMicroUsd + :actual")) {
            spent += Number(vals[":actual"] ?? 0);
          }
          if (upd.includes("headroomMicroUsd + :refund")) {
            headroom += Number(vals[":refund"] ?? 0);
          } else if (upd.includes("headroomMicroUsd + :est")) {
            headroom += Number(vals[":est"] ?? 0);
          } else if (upd.includes("headroomMicroUsd - :actual")) {
            headroom -= Number(vals[":actual"] ?? 0);
          }
          store.set(k, {
            ...prev,
            hardCapMicroUsd: hard,
            reservedMicroUsd: reserved,
            spentMicroUsd: spent,
            headroomMicroUsd: headroom,
            status: (prev.status as string | undefined) ?? "ACTIVE",
          });
        } else if (pk.includes("#RUN#")) {
          const hard = Number(prev.hardCapMicroUsd ?? vals[":runCap"] ?? 100);
          let reserved = Number(prev.reservedMicroUsd ?? 0);
          let spent = Number(prev.spentMicroUsd ?? 0);
          let headroom = Number(prev.headroomMicroUsd ?? hard);
          if (upd.includes("reservedMicroUsd - :est")) {
            reserved -= Number(vals[":est"] ?? 0);
          } else if (upd.includes("+ :est")) {
            reserved += Number(vals[":est"] ?? 0);
            headroom -= Number(vals[":est"] ?? 0);
          }
          if (upd.includes("spentMicroUsd + :actual")) {
            spent += Number(vals[":actual"] ?? 0);
          }
          if (upd.includes("headroomMicroUsd + :refund")) {
            headroom += Number(vals[":refund"] ?? 0);
          } else if (upd.includes("headroomMicroUsd - :actual")) {
            headroom -= Number(vals[":actual"] ?? 0);
          }
          store.set(k, {
            ...prev,
            hardCapMicroUsd: hard,
            reservedMicroUsd: reserved,
            spentMicroUsd: spent,
            headroomMicroUsd: headroom,
          });
        } else if (pk.includes("DEDUPE#")) {
          store.set(k, {
            ...prev,
            ...(vals[":committed"] !== undefined && upd.includes(":committed")
              ? { status: "COMMITTED", cachedReceipt: vals[":cached"], receiptSummary: vals[":summary"] }
              : { status: "RELEASED" }),
            ttl: vals[":ttl"],
          });
        }
      }
      return {};
    });

    const actionPayload = {
      tenantId: "acme",
      kind: "action" as const,
      actionName: "stripe.charge",
      estMicroUsd: 30,
      leaseTtlSeconds: 300,
      runId: "child-1",
      runHardCapMicroUsd: 100,
      rootRunId: "root-1",
      maxRootRunMicroUsd: 200,
      actionId: "act-1",
      idempotency: { mode: "step" as const, stepKey: "s1", leaseTtlSeconds: 15 },
    };

    // 1. Worker 1 acquires res_1 (dedupe lease = 15s, reservation lease = 300s)
    const w1 = await liveRepo.reserve(actionPayload);
    expect(w1.ok).toBe(true);
    if (!w1.ok) return;
    expect(w1.reservationId).toBe("res_1");

    // 2. At t + 20s, dedupe lease expired (15s < 20s) while reservation lease is still < 300s.
    // Worker 2 reserves the same dedupeKey -> expires res_1 (OPEN -> EXPIRED) and acquires res_2.
    currentNow = new Date(Date.parse("2026-12-17T00:00:20.000Z"));
    expect(epochSeconds(currentNow)).toBe(epochSeconds(new Date("2026-12-17T00:00:00.000Z")) + 20);
    const w2 = await liveRepo.reserve(actionPayload);
    expect(w2.ok).toBe(true);
    if (!w2.ok) return;
    expect(w2.reservationId).toBe("res_2");
    expect(store.get("RES#res_1::META")?.status).toBe("EXPIRED");
    expect(store.get("TENANT#acme::CAP#2026-12")?.reservedMicroUsd).toBe(30);
    expect(store.get("TENANT#acme#RUN#child-1::META")?.reservedMicroUsd).toBe(30);
    expect(store.get("TENANT#acme#RUN#root-1::META")?.reservedMicroUsd).toBe(30);

    // 3. Worker 1 finishes late and settles COMPLETED -> records actualMicroUsd: 25 without clobbering Worker 2's dedupe lease
    currentNow = new Date(Date.parse("2026-12-17T00:00:25.000Z"));
    const w1Settle = await liveRepo.settle({
      reservationId: "res_1",
      actualMicroUsd: 25,
      outcome: "COMPLETED",
    });
    expect(w1Settle.ok).toBe(true);
    if (!w1Settle.ok) return;
    expect(w1Settle.status).toBe("SETTLED");
    expect(w1Settle.idempotent).toBe(false);
    expect(w1Settle.receipt.actualMicroUsd).toBe(25);
    expect(w1Settle.receipt.settledAfterExpiry).toBe(true);

    expect(store.get("TENANT#acme::CAP#2026-12")).toMatchObject({
      spentMicroUsd: 25,
      reservedMicroUsd: 30,
      headroomMicroUsd: 445,
    });
    const dedupeEntries = [...store.entries()].filter(([k]) => k.includes("#DEDUPE#"));
    expect(dedupeEntries).toHaveLength(1);
    expect(dedupeEntries[0]?.[1]).toMatchObject({
      status: "IN_FLIGHT",
      reservationId: "res_2",
    });
  });

  it("persists preventedMicroUsd on TX# LEDGER item when > 0", async () => {
    mock.on(GetCommand).resolves({
      Item: {
        reservationId: "res_downgraded",
        tenantId: "acme",
        period: "2026-12",
        requestedModel: "flagship",
        approvedModel: "cheap",
        estMicroUsd: 10,
        status: "OPEN",
        costCategory: "COGS",
        createdAt: "2026-12-17T00:00:00.000Z",
      },
    });
    mock.on(TransactWriteCommand).resolves({});

    const settled = await repo.settle({
      reservationId: "res_downgraded",
      inputTokens: 100,
      outputTokens: 0,
      outcome: "COMPLETED",
    });
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    // flagship (100 tokens @ 1M/1M = 100) - cheap (100 tokens @ 100K/1M = 10) = 90 prevented
    expect(settled.receipt.preventedMicroUsd).toBe(90);
    const ledgerItem = mock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems?.[2]?.Put?.Item;
    expect(ledgerItem?.preventedMicroUsd).toBe(90);

    mock.reset();
    mock.on(GetCommand).resolves({ Item: openItem });
    mock.on(TransactWriteCommand).resolves({});
    const noSavings = await repo.settle({
      reservationId: "res_open",
      actualMicroUsd: 12,
      outcome: "COMPLETED",
    });
    expect(noSavings.ok).toBe(true);
    const plainLedgerItem =
      mock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems?.[2]?.Put?.Item;
    expect(plainLedgerItem).not.toHaveProperty("preventedMicroUsd");
  });

  it("dropFailedSettleClauses drops only TTL-expired rootRunId while keeping surviving runId release intact", async () => {
    const dualRunItem = {
      ...openItem,
      runId: "child-1",
      rootRunId: "root-1",
      dedupeKey: "dk_1",
    };
    const indices = settleClauseIndices(dualRunItem, true, true);
    const droppedRootOnly = dropFailedSettleClauses(
      [
        { Code: "None" },
        { Code: "None" },
        { Code: "None" },
        { Code: "None" },
        { Code: "ConditionalCheckFailed" },
        { Code: "None" },
      ],
      indices,
    );
    expect(droppedRootOnly?.dropDedupe).toBe(false);
    expect(droppedRootOnly?.dropRunIds).toEqual(new Set(["root-1"]));

    // End-to-end settle: root-1 TTL-expired (slot 4 fails), retry drops ONLY root-1 while still releasing child-1 and settling dedupe
    mock.on(GetCommand).resolves({ Item: dualRunItem });
    let calls = 0;
    mock.on(TransactWriteCommand).callsFake((input: TransactWriteCommandInput) => {
      calls += 1;
      const items = input.TransactItems ?? [];
      if (calls === 1) {
        expect(items).toHaveLength(6);
        throw canceled([
          { Code: "None" },
          { Code: "None" },
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
        ]);
      }
      expect(items).toHaveLength(5);
      const updatePks = items.map((entry) => entry.Update?.Key?.PK).filter(Boolean);
      expect(updatePks).toContain("TENANT#acme#RUN#child-1");
      expect(updatePks).not.toContain("TENANT#acme#RUN#root-1");
      expect(updatePks).toContain("TENANT#acme#DEDUPE#dk_1");
      return {};
    });

    const settled = await repo.settle({
      reservationId: "res_open",
      actualMicroUsd: 15,
      outcome: "COMPLETED",
    });
    expect(settled.ok).toBe(true);
    expect(calls).toBe(2);

    // Symmetric case: child-1 TTL-expired (slot 3 fails), retry drops ONLY child-1 while still releasing root-1
    mock.reset();
    mock.on(GetCommand).resolves({ Item: dualRunItem });
    calls = 0;
    mock.on(TransactWriteCommand).callsFake((input: TransactWriteCommandInput) => {
      calls += 1;
      const items = input.TransactItems ?? [];
      if (calls === 1) {
        throw canceled([
          { Code: "None" },
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
          { Code: "None" },
        ]);
      }
      expect(items).toHaveLength(5);
      const updatePks = items.map((entry) => entry.Update?.Key?.PK).filter(Boolean);
      expect(updatePks).not.toContain("TENANT#acme#RUN#child-1");
      expect(updatePks).toContain("TENANT#acme#RUN#root-1");
      return {};
    });

    const settledChildExpired = await repo.settle({
      reservationId: "res_open",
      actualMicroUsd: 15,
      outcome: "COMPLETED",
    });
    expect(settledChildExpired.ok).toBe(true);
    expect(calls).toBe(2);
  });
});
