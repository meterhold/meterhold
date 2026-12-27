import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { META_SK, capSk, openGsiPk, reservationPk, runPk, tenantPk } from "../keys.js";
import { isConditionalFailure, num, str, type Engine } from "./types.js";

export async function reclaimExpired(
  doc: DynamoDBDocumentClient,
  tableName: string,
  tenantId: string,
  ctx: Engine,
): Promise<{ reclaimedCount: number; racedCount: number }> {
  const queried = await doc.send(
    new QueryCommand({
      TableName: tableName,
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :pk AND GSI1SK <= :now",
      ExpressionAttributeValues: {
        ":pk": openGsiPk(tenantId, ctx.period),
        ":now": ctx.nowEpoch,
      },
      Limit: 25,
    }),
  );
  let reclaimedCount = 0;
  let racedCount = 0;
  for (const candidate of queried?.Items ?? []) {
    const reservationId = str(candidate, "reservationId");
    const est = num(candidate, "estMicroUsd");
    if (!reservationId || est === undefined) {
      racedCount += 1;
      continue;
    }
    try {
      await doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: tableName,
                Key: { PK: reservationPk(reservationId), SK: META_SK },
                ConditionExpression: "#status = :open AND expiresAtEpoch <= :nowEpoch",
                UpdateExpression: "SET #status = :expired, #ttl = :closedTtl REMOVE GSI1PK, GSI1SK",
                ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
                ExpressionAttributeValues: {
                  ":open": "OPEN",
                  ":expired": "EXPIRED",
                  ":nowEpoch": ctx.nowEpoch,
                  ":closedTtl": ctx.nowEpoch + 604_800,
                },
              },
            },
            {
              Update: {
                TableName: tableName,
                Key: { PK: tenantPk(tenantId), SK: capSk(ctx.period) },
                ConditionExpression: "reservedMicroUsd >= :est",
                UpdateExpression:
                  "SET reservedMicroUsd = reservedMicroUsd - :est, headroomMicroUsd = headroomMicroUsd + :est, updatedAt = :nowIso",
                ExpressionAttributeValues: {
                  ":est": est,
                  ":nowIso": ctx.now.toISOString(),
                },
              },
            },
          ],
        }),
      );
      reclaimedCount += 1;
      const runId = str(candidate, "runId");
      if (runId) await releaseRun(doc, tableName, tenantId, runId, est);
      const rootRunId = str(candidate, "rootRunId");
      if (rootRunId && rootRunId !== runId) {
        await releaseRun(doc, tableName, tenantId, rootRunId, est);
      }
    } catch (error) {
      if (!isConditionalFailure(error)) throw error;
      racedCount += 1;
    }
  }
  return { reclaimedCount, racedCount };
}

export async function expireReservationById(
  doc: DynamoDBDocumentClient,
  tableName: string,
  reservationId: string,
  ctx: Engine,
): Promise<void> {
  const existing = await doc.send(
    new GetCommand({
      TableName: tableName,
      Key: { PK: reservationPk(reservationId), SK: META_SK },
      ConsistentRead: true,
    }),
  );
  const item = existing?.Item;
  if (!item || str(item, "status") !== "OPEN") return;
  const tenantId = str(item, "tenantId");
  const period = str(item, "period");
  const est = num(item, "estMicroUsd");
  if (!tenantId || !period || est === undefined) return;
  try {
    await doc.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: tableName,
              Key: { PK: reservationPk(reservationId), SK: META_SK },
              ConditionExpression: "#status = :open",
              UpdateExpression: "SET #status = :expired, #ttl = :closedTtl REMOVE GSI1PK, GSI1SK",
              ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
              ExpressionAttributeValues: {
                ":open": "OPEN",
                ":expired": "EXPIRED",
                ":closedTtl": ctx.nowEpoch + 604_800,
              },
            },
          },
          {
            Update: {
              TableName: tableName,
              Key: { PK: tenantPk(tenantId), SK: capSk(period) },
              ConditionExpression: "reservedMicroUsd >= :est",
              UpdateExpression:
                "SET reservedMicroUsd = reservedMicroUsd - :est, headroomMicroUsd = headroomMicroUsd + :est, updatedAt = :nowIso",
              ExpressionAttributeValues: {
                ":est": est,
                ":nowIso": ctx.now.toISOString(),
              },
            },
          },
        ],
      }),
    );
    const runId = str(item, "runId");
    if (runId) await releaseRun(doc, tableName, tenantId, runId, est);
    const rootRunId = str(item, "rootRunId");
    if (rootRunId && rootRunId !== runId) {
      await releaseRun(doc, tableName, tenantId, rootRunId, est);
    }
  } catch (error) {
    if (!isConditionalFailure(error)) throw error;
  }
}

async function releaseRun(
  doc: DynamoDBDocumentClient,
  tableName: string,
  tenantId: string,
  runId: string,
  est: number,
): Promise<void> {
  try {
    await doc.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { PK: runPk(tenantId, runId), SK: META_SK },
        ConditionExpression: "attribute_exists(PK) AND reservedMicroUsd >= :est",
        UpdateExpression:
          "SET reservedMicroUsd = reservedMicroUsd - :est, headroomMicroUsd = headroomMicroUsd + :est",
        ExpressionAttributeValues: { ":est": est },
      }),
    );
  } catch (error) {
    if (!isConditionalFailure(error)) throw error;
  }
}
