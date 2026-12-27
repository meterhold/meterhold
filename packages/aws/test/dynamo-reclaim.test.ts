import { QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { beforeEach, describe, expect, it } from "vitest";
import { openGsiPk, runPk } from "../src/keys.js";
import { canceled, conditional, harness } from "./support.js";

describe("lazy reclaim", () => {
  const { mock, repo } = harness();

  beforeEach(() => mock.reset());

  it("retries when a sibling already reclaimed every candidate", async () => {
    let transacts = 0;
    mock.on(TransactWriteCommand).callsFake(() => {
      transacts += 1;
      if (transacts === 1) throw canceled([{ Code: "ConditionalCheckFailed" }, { Code: "None" }]);
      if (transacts === 2) throw conditional();
      return {};
    });
    mock.on(QueryCommand).resolves({
      Items: [{ reservationId: "res_stale", estMicroUsd: 5, status: "OPEN", runId: "run-1" }],
    });
    mock.on(UpdateCommand).rejects(conditional());
    const result = await repo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 1,
    });
    expect(result.ok).toBe(true);
    expect(mock.commandCalls(TransactWriteCommand).length).toBeGreaterThanOrEqual(3);
    const query = mock.commandCalls(QueryCommand)[0]?.args[0]?.input;
    expect(query?.ExpressionAttributeValues?.[":pk"]).toBe(openGsiPk("acme", "2026-12"));
    expect(query?.IndexName).toBe("GSI1");
  });

  it("best-effort decrements the run after a committed reclaim", async () => {
    let transacts = 0;
    mock.on(TransactWriteCommand).callsFake(() => {
      transacts += 1;
      if (transacts === 1) throw canceled([{ Code: "ConditionalCheckFailed" }, { Code: "None" }]);
      return {};
    });
    mock.on(QueryCommand).resolves({
      Items: [{ reservationId: "res_old", estMicroUsd: 5, status: "OPEN", runId: "run-9" }],
    });
    mock.on(UpdateCommand).resolves({});
    await repo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 1,
    });
    const runUpdates = mock.commandCalls(UpdateCommand).filter(
      (call) => call.args[0]?.input.Key?.PK === "TENANT#acme#RUN#run-9",
    );
    expect(runUpdates).toHaveLength(1);
    expect(runUpdates[0]?.args[0]?.input.ConditionExpression).toContain("reservedMicroUsd >= :est");
  });

  it("releases both runId and distinct rootRunId when reclaiming expired GSI1 holds", async () => {
    let transacts = 0;
    mock.on(TransactWriteCommand).callsFake(() => {
      transacts += 1;
      if (transacts === 1) throw canceled([{ Code: "ConditionalCheckFailed" }, { Code: "None" }]);
      return {};
    });
    mock.on(QueryCommand).resolves({
      Items: [
        {
          reservationId: "res_1",
          estMicroUsd: 5000,
          status: "OPEN",
          runId: "child-1",
          rootRunId: "root-1",
        },
      ],
    });
    mock.on(UpdateCommand).resolves({});

    const result = await repo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 1,
    });
    expect(result.ok).toBe(true);

    const childUpdates = mock
      .commandCalls(UpdateCommand)
      .filter((call) => call.args[0]?.input.Key?.PK === runPk("acme", "child-1"));
    const rootUpdates = mock
      .commandCalls(UpdateCommand)
      .filter((call) => call.args[0]?.input.Key?.PK === runPk("acme", "root-1"));
    expect(childUpdates).toHaveLength(1);
    expect(childUpdates[0]?.args[0]?.input.ExpressionAttributeValues?.[":est"]).toBe(5000);
    expect(rootUpdates).toHaveLength(1);
    expect(rootUpdates[0]?.args[0]?.input.ExpressionAttributeValues?.[":est"]).toBe(5000);
  });

  it("reclaims expired holds before denying RUN_BUDGET_EXCEEDED", async () => {
    let transacts = 0;
    mock.on(TransactWriteCommand).callsFake(() => {
      transacts += 1;
      if (transacts === 1) {
        throw canceled([
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
        ]);
      }
      return {};
    });
    mock.on(QueryCommand).resolves({
      Items: [
        {
          reservationId: "res_expired_run",
          estMicroUsd: 40,
          status: "OPEN",
          runId: "run-1",
          rootRunId: "root-1",
        },
      ],
    });
    mock.on(UpdateCommand).resolves({});

    const result = await repo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 20,
      runId: "run-1",
      runHardCapMicroUsd: 50,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.httpStatus).toBe(200);
    expect(mock.commandCalls(QueryCommand)).toHaveLength(1);
    expect(mock.commandCalls(TransactWriteCommand)).toHaveLength(3);
  });
});
