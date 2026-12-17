import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it } from "vitest";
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
    const items = mock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems;
    expect(items?.[1]?.Update?.UpdateExpression).toBe(
      "SET spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd - :actual, updatedAt = :now",
    );
    expect(items?.[1]?.Update?.ConditionExpression).toBe("attribute_exists(PK)");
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
});
