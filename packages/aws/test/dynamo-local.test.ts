import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ListTablesCommand,
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DynamoBudgetRepository } from "../src/dynamo-budget-repo.js";
import { META_SK, capSk, runPk, tenantPk } from "../src/keys.js";
import { pair } from "./support.js";

const endpoint = process.env.DYNAMODB_ENDPOINT;
if (!endpoint && process.env.REQUIRE_DYNAMO_LOCAL === "1") {
  throw new Error("REQUIRE_DYNAMO_LOCAL is set but DYNAMODB_ENDPOINT is empty");
}

describe.skipIf(!endpoint)("DynamoDB Local expression parsing", () => {
  const tableName = `spendgate-local-${process.pid}`;
  const raw = new DynamoDBClient({
    region: "us-east-1",
    endpoint,
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  });
  const doc = DynamoDBDocumentClient.from(raw, { marshallOptions: { removeUndefinedValues: true } });
  const clock = { current: new Date("2026-12-17T00:00:00.000Z") };
  let sequence = 0;
  const repo = new DynamoBudgetRepository({
    doc,
    tableName,
    clock: { now: () => clock.current },
    ids: { newReservationId: () => `res_local_${sequence++}` },
    rateCard: pair,
    defaultHardCapMicroUsd: 100,
    softWarnPct: 80,
    tenantCaps: { late: { hardCapMicroUsd: 50 } },
    sleep: async () => undefined,
  });

  beforeAll(async () => {
    await waitForLocal(raw);
    await raw.send(
      new CreateTableCommand({
        TableName: tableName,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [
          { AttributeName: "PK", AttributeType: "S" },
          { AttributeName: "SK", AttributeType: "S" },
          { AttributeName: "GSI1PK", AttributeType: "S" },
          { AttributeName: "GSI1SK", AttributeType: "N" },
        ],
        KeySchema: [
          { AttributeName: "PK", KeyType: "HASH" },
          { AttributeName: "SK", KeyType: "RANGE" },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: "GSI1",
            KeySchema: [
              { AttributeName: "GSI1PK", KeyType: "HASH" },
              { AttributeName: "GSI1SK", KeyType: "RANGE" },
            ],
            Projection: {
              ProjectionType: "INCLUDE",
              NonKeyAttributes: ["reservationId", "tenantId", "period", "estMicroUsd", "status", "runId"],
            },
          },
        ],
      }),
    );
    await waitUntilActive(raw, tableName);
  }, 60_000);

  afterAll(() => {
    raw.destroy();
  });

  it("accepts headroom, soft-warn, settle, and reclaim expressions", async () => {
    const reserved = await repo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 80,
      idempotencyKey: "hold-80",
    });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    expect(reserved.events.map((event) => event.detailType)).toEqual(["BudgetThresholdReached"]);
    expect(await numbers("acme")).toMatchObject({
      headroomMicroUsd: 20,
      softWarnHeadroomMicroUsd: 20,
      reservedMicroUsd: 80,
    });

    const settled = await repo.settle({ reservationId: reserved.reservationId, actualMicroUsd: 10 });
    expect(settled.ok).toBe(true);
    expect(await numbers("acme")).toMatchObject({
      headroomMicroUsd: 90,
      spentMicroUsd: 10,
      reservedMicroUsd: 0,
    });

    const denied = await repo.reserve({
      tenantId: "tight",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 100,
      idempotencyKey: "fill",
    });
    expect(denied.ok).toBe(true);
    const over = await repo.reserve({
      tenantId: "tight",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 1,
      idempotencyKey: "over",
    });
    expect(over.ok).toBe(false);
    if (over.ok) return;
    expect(over.error).toBe("BUDGET_EXCEEDED");

    const first = await repo.reserve({
      tenantId: "late",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 40,
      idempotencyKey: "late-1",
      runId: "run-1",
      runHardCapMicroUsd: 100,
    });
    expect(first.ok).toBe(true);
    clock.current = new Date(clock.current.getTime() + 1_000_000);
    const second = await repo.reserve({
      tenantId: "late",
      model: "flagship",
      maxOutputTokens: 1,
      estMicroUsd: 40,
      idempotencyKey: "late-2",
      runId: "run-1",
      runHardCapMicroUsd: 100,
    });
    expect(second.ok).toBe(true);
    expect(await numbers("late")).toMatchObject({ headroomMicroUsd: 10, reservedMicroUsd: 40 });
    const run = await doc.send(
      new GetCommand({
        TableName: tableName,
        Key: { PK: runPk("late", "run-1"), SK: META_SK },
        ConsistentRead: true,
      }),
    );
    expect(run.Item?.headroomMicroUsd).toBe(60);
  });

  async function numbers(tenantId: string): Promise<Record<string, unknown>> {
    const item = await doc.send(
      new GetCommand({
        TableName: tableName,
        Key: { PK: tenantPk(tenantId), SK: capSk("2026-12") },
        ConsistentRead: true,
      }),
    );
    return item.Item ?? {};
  }
});

async function waitForLocal(client: DynamoDBClient): Promise<void> {
  let last: unknown;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      await client.send(new ListTablesCommand({ Limit: 1 }));
      return;
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw last;
}

async function waitUntilActive(client: DynamoDBClient, tableName: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const described = await client.send(new DescribeTableCommand({ TableName: tableName }));
    const index = described.Table?.GlobalSecondaryIndexes?.[0]?.IndexStatus;
    if (described.Table?.TableStatus === "ACTIVE" && (index === undefined || index === "ACTIVE")) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`table ${tableName} did not become active`);
}
