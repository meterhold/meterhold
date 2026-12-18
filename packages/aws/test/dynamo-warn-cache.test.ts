import { TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it } from "vitest";
import { conditional, harness } from "./support.js";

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
});
