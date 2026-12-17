import { GetCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it } from "vitest";
import { conditional, harness } from "./support.js";

const fingerprint = "ab".repeat(8);

describe("loop detection round trips", () => {
  const { mock, repo } = harness();

  beforeEach(() => {
    mock.reset();
    mock.on(TransactWriteCommand).resolves({});
    mock.on(UpdateCommand).rejects(conditional());
  });

  it("adds no GetItem and no fingerprint write when stepFingerprint is omitted", async () => {
    const result = await repo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 1,
    });
    expect(result.ok).toBe(true);
    expect(mock.commandCalls(GetCommand)).toHaveLength(0);
    const transact = mock.commandCalls(TransactWriteCommand);
    expect(transact).toHaveLength(1);
    const serialized = JSON.stringify(transact[0]?.args[0]?.input);
    expect(serialized).not.toContain("recentFingerprints");
  });

  it("reads the run once and stores a bounded window on the reserve transaction", async () => {
    mock.on(GetCommand).resolves({ Item: { recentFingerprints: [fingerprint] } });
    const result = await repo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 1,
      runId: "run-1",
      runHardCapMicroUsd: 100,
      stepFingerprint: "cd".repeat(8),
    });
    expect(result.ok).toBe(true);
    const gets = mock.commandCalls(GetCommand);
    expect(gets).toHaveLength(1);
    expect(gets[0]?.args[0]?.input.ConsistentRead).toBe(true);
    expect(gets[0]?.args[0]?.input.Key).toEqual({ PK: "TENANT#acme#RUN#run-1", SK: "META" });
    const transact = mock.commandCalls(TransactWriteCommand);
    expect(transact).toHaveLength(1);
    const runUpdate = transact[0]?.args[0]?.input.TransactItems?.[2]?.Update;
    expect(runUpdate?.UpdateExpression).toContain("recentFingerprints = :window");
    expect(runUpdate?.ExpressionAttributeValues?.[":window"]).toEqual([fingerprint, "cd".repeat(8)]);
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(1);
  });

  it("denies a loop with no write and no tenant alert", async () => {
    mock.on(GetCommand).resolves({ Item: { recentFingerprints: [fingerprint, fingerprint] } });
    const result = await repo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 1,
      runId: "run-1",
      runHardCapMicroUsd: 100,
      stepFingerprint: fingerprint,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("LOOP_DETECTED");
    expect(result.body.pattern).toBe("IDENTICAL_RETRY");
    expect(result.body.suggestedRescueModel).toBe("cheap");
    expect(result.events).toEqual([]);
    expect(mock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(0);
  });
});
