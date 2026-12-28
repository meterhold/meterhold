import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { META_SK, capSk, openGsiPk, reservationPk, runPk, tenantPk } from "../keys.js";
import { isConditionalFailure, num, str, type Engine } from "./types.js";

export interface ExpireReservationInput {
  doc: DynamoDBDocumentClient;
  tableName: string;
  reservationId: string;
  tenantId: string;
  period: string;
  est: number;
  ctx: Engine;
  requireLeaseElapsed: boolean;
  runId?: string;
  rootRunId?: string;
}

export function buildExpireReservationTransact(
  input: Omit<ExpireReservationInput, "doc" | "runId" | "rootRunId">,
): TransactWriteCommandInput {
  return {
    TransactItems: [
      {
        Update: {
          TableName: input.tableName,
          Key: { PK: reservationPk(input.reservationId), SK: META_SK },
          ConditionExpression: input.requireLeaseElapsed
            ? "#status = :open AND expiresAtEpoch <= :nowEpoch"
            : "#status = :open",
          UpdateExpression: "SET #status = :expired, #ttl = :closedTtl REMOVE GSI1PK, GSI1SK",
          ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
          ExpressionAttributeValues: {
            ":open": "OPEN",
            ":expired": "EXPIRED",
            ...(input.requireLeaseElapsed ? { ":nowEpoch": input.ctx.nowEpoch } : {}),
            ":closedTtl": input.ctx.nowEpoch + 604_800,
          },
        },
      },
      {
        Update: {
          TableName: input.tableName,
          Key: { PK: tenantPk(input.tenantId), SK: capSk(input.period) },
          ConditionExpression: "reservedMicroUsd >= :est",
          UpdateExpression:
            "SET reservedMicroUsd = reservedMicroUsd - :est, headroomMicroUsd = headroomMicroUsd + :est, updatedAt = :nowIso",
          ExpressionAttributeValues: {
            ":est": input.est,
            ":nowIso": input.ctx.now.toISOString(),
          },
        },
      },
    ],
  };
}

export async function expireReservationTransact(input: ExpireReservationInput): Promise<void> {
  await input.doc.send(new TransactWriteCommand(buildExpireReservationTransact(input)));
  if (input.runId) {
    await releaseRun(input.doc, input.tableName, input.tenantId, input.runId, input.est);
  }
  if (input.rootRunId && input.rootRunId !== input.runId) {
    await releaseRun(input.doc, input.tableName, input.tenantId, input.rootRunId, input.est);
  }
}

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
      await expireReservationTransact({
        doc,
        tableName,
        reservationId,
        tenantId,
        period: str(candidate, "period") ?? ctx.period,
        est,
        ctx,
        requireLeaseElapsed: true,
        runId: str(candidate, "runId"),
        rootRunId: str(candidate, "rootRunId"),
      });
      reclaimedCount += 1;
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
    await expireReservationTransact({
      doc,
      tableName,
      reservationId,
      tenantId,
      period,
      est,
      ctx,
      requireLeaseElapsed: false,
      runId: str(item, "runId"),
      rootRunId: str(item, "rootRunId"),
    });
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
