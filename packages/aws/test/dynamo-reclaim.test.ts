import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { openGsiPk, runPk } from "../src/keys.js";
import * as reclaimModule from "../src/repo/reclaim.js";
import { buildEngine } from "../src/repo/types.js";
import { canceled, conditional, harness, pair } from "./support.js";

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

  it("shares expireReservationTransact across lease-elapsed GSI1 reclaims and immediate dedupe expiry", async () => {
    const expireFn = (reclaimModule as Record<string, unknown>).expireReservationTransact;
    expect(typeof expireFn).toBe("function");
    if (typeof expireFn !== "function") return;

    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
    const localMock = mockClient(doc);
    localMock.on(TransactWriteCommand).resolves({});
    localMock.on(UpdateCommand).resolves({});
    const ctx = buildEngine(
      {
        doc,
        tableName: "caps",
        clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
        rateCard: pair,
      },
      "acme",
    );

    await (
      expireFn as (input: {
        doc: DynamoDBDocumentClient;
        tableName: string;
        reservationId: string;
        tenantId: string;
        period: string;
        est: number;
        ctx: ReturnType<typeof buildEngine>;
        requireLeaseElapsed: boolean;
        runId?: string;
        rootRunId?: string;
      }) => Promise<void>
    )({
      doc,
      tableName: "caps",
      reservationId: "res_elapsed",
      tenantId: "acme",
      period: "2026-12",
      est: 25,
      ctx,
      requireLeaseElapsed: true,
      runId: "child-1",
      rootRunId: "root-1",
    });

    const elapsedTx = localMock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems?.[0]?.Update;
    expect(elapsedTx?.ConditionExpression).toBe("#status = :open AND expiresAtEpoch <= :nowEpoch");
    expect(elapsedTx?.ExpressionAttributeValues).toHaveProperty(":nowEpoch", ctx.nowEpoch);
    expect(localMock.commandCalls(UpdateCommand)).toHaveLength(2);

    localMock.reset();
    localMock.on(TransactWriteCommand).resolves({});
    localMock.on(UpdateCommand).resolves({});

    await (
      expireFn as (input: {
        doc: DynamoDBDocumentClient;
        tableName: string;
        reservationId: string;
        tenantId: string;
        period: string;
        est: number;
        ctx: ReturnType<typeof buildEngine>;
        requireLeaseElapsed: boolean;
      }) => Promise<void>
    )({
      doc,
      tableName: "caps",
      reservationId: "res_dedupe_superseded",
      tenantId: "acme",
      period: "2026-12",
      est: 30,
      ctx,
      requireLeaseElapsed: false,
    });

    const immediateTx = localMock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems?.[0]?.Update;
    expect(immediateTx?.ConditionExpression).toBe("#status = :open");
    expect(immediateTx?.ExpressionAttributeValues).not.toHaveProperty(":nowEpoch");
  });
});
