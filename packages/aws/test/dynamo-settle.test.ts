import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DEFAULT_RATE_CARD } from "@meterhold/core";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { DynamoBudgetRepository } from "../src/dynamo-budget-repo.js";
import { ledgerPk } from "../src/keys.js";
import { canceled, harness } from "./support.js";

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
    mock.on(TransactWriteCommand).callsFake((input) => {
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
});
