import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  DEFAULT_RATE_CARD,
  IDENTIFIER_PATTERN,
  MAX_TOKEN_COUNT,
  PERIOD_PATTERN,
  estimateMicroUsd,
  lookupRate,
  periodOf,
  scaleLongContext,
  softWarnHeadroom,
  totalContextInputTokens,
} from "@meterhold/core";
import { capSk, createMeterHold, ledgerPk, tenantPk } from "@meterhold/aws";
import type { McpOperator } from "./mcp.js";

const DEFAULT_SOFT_WARN_PCT = 80;
const MAX_SET_CAP_RETRIES = 3;

function isConditionalCheckFailed(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "ConditionalCheckFailedException"
  );
}

export function dynamoOperator(options: {
  table: string;
  region: string;
  period?: string;
  doc?: DynamoDBDocumentClient;
}): McpOperator {
  const region = options.region;
  const periodFor = () => options.period ?? periodOf(new Date());
  const doc = options.doc ?? DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const { repo } = createMeterHold({
    tableName: options.table,
    eventBusName: options.table,
    region,
    defaultHardCapMicroUsd: 0,
    doc,
  });

  return {
    async status(tenantId) {
      const period = periodFor();
      const result = await repo.getStatus(tenantId, period);
      return { ...result.body };
    },
    async setCap(tenantId, hardCapMicroUsd) {
      if (!IDENTIFIER_PATTERN.test(tenantId)) {
        throw new Error("VALIDATION_ERROR: invalid tenantId");
      }
      if (!Number.isSafeInteger(hardCapMicroUsd) || hardCapMicroUsd < 0) {
        throw new Error("VALIDATION_ERROR: hardCapMicroUsd must be a non-negative safe integer");
      }
      const period = periodFor();
      if (!PERIOD_PATTERN.test(period)) {
        throw new Error("VALIDATION_ERROR: invalid period");
      }

      for (let attempt = 0; attempt <= MAX_SET_CAP_RETRIES; attempt += 1) {
        const got = await doc.send(
          new GetCommand({
            TableName: options.table,
            Key: { PK: tenantPk(tenantId), SK: capSk(period) },
            ConsistentRead: true,
          }),
        );
        const existing = got.Item;
        const now = new Date().toISOString();

        try {
          if (!existing) {
            const warnAt = softWarnHeadroom(hardCapMicroUsd, DEFAULT_SOFT_WARN_PCT);
            const updated = await doc.send(
              new UpdateCommand({
                TableName: options.table,
                Key: { PK: tenantPk(tenantId), SK: capSk(period) },
                ConditionExpression: "attribute_not_exists(PK)",
                UpdateExpression:
                  "SET tenantId = :tenant, period = :period, hardCapMicroUsd = :hard, spentMicroUsd = :zero, reservedMicroUsd = :zero, headroomMicroUsd = :hard, softWarnHeadroomMicroUsd = :warnAt, softWarnPct = :pct, #status = :active, updatedAt = :now",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: {
                  ":tenant": tenantId,
                  ":period": period,
                  ":hard": hardCapMicroUsd,
                  ":zero": 0,
                  ":warnAt": warnAt,
                  ":pct": DEFAULT_SOFT_WARN_PCT,
                  ":active": "ACTIVE",
                  ":now": now,
                },
                ReturnValues: "ALL_NEW",
              }),
            );
            const headroomMicroUsd =
              typeof updated.Attributes?.headroomMicroUsd === "number"
                ? updated.Attributes.headroomMicroUsd
                : hardCapMicroUsd;
            return { tenantId, period, hardCapMicroUsd, headroomMicroUsd };
          }

          const oldHard = typeof existing.hardCapMicroUsd === "number" ? existing.hardCapMicroUsd : 0;
          const spent = typeof existing.spentMicroUsd === "number" ? existing.spentMicroUsd : 0;
          const reserved = typeof existing.reservedMicroUsd === "number" ? existing.reservedMicroUsd : 0;
          const prevHeadroom =
            typeof existing.headroomMicroUsd === "number"
              ? existing.headroomMicroUsd
              : oldHard - spent - reserved;
          const softWarnPct =
            typeof existing.softWarnPct === "number" ? existing.softWarnPct : DEFAULT_SOFT_WARN_PCT;
          const delta = hardCapMicroUsd - oldHard;
          const warnAt = softWarnHeadroom(hardCapMicroUsd, softWarnPct);
          const projectedHeadroom = prevHeadroom + delta;
          const clearWarn = delta > 0 && warnAt >= 0 && projectedHeadroom > warnAt;

          const updated = await doc.send(
            new UpdateCommand({
              TableName: options.table,
              Key: { PK: tenantPk(tenantId), SK: capSk(period) },
              ConditionExpression: "attribute_exists(PK) AND hardCapMicroUsd = :oldHard",
              UpdateExpression: `SET hardCapMicroUsd = :hard, headroomMicroUsd = headroomMicroUsd + :delta, softWarnHeadroomMicroUsd = :warnAt, softWarnPct = if_not_exists(softWarnPct, :pct), updatedAt = :now${clearWarn ? " REMOVE lastWarnAlertEpoch" : ""}`,
              ExpressionAttributeValues: {
                ":oldHard": oldHard,
                ":hard": hardCapMicroUsd,
                ":delta": delta,
                ":warnAt": warnAt,
                ":pct": softWarnPct,
                ":now": now,
              },
              ReturnValues: "ALL_NEW",
            }),
          );
          const headroomMicroUsd =
            typeof updated.Attributes?.headroomMicroUsd === "number"
              ? updated.Attributes.headroomMicroUsd
              : projectedHeadroom;
          return { tenantId, period, hardCapMicroUsd, headroomMicroUsd };
        } catch (error) {
          if (isConditionalCheckFailed(error) && attempt < MAX_SET_CAP_RETRIES) {
            continue;
          }
          throw error;
        }
      }

      throw new Error("CONCURRENCY_EXHAUSTED: setCap failed after retries");
    },
    async setState(tenantId, state) {
      if (!IDENTIFIER_PATTERN.test(tenantId)) {
        throw new Error("VALIDATION_ERROR: invalid tenantId");
      }
      if (state !== "ACTIVE" && state !== "THROTTLED" && state !== "FROZEN" && state !== "SHADOW") {
        throw new Error("VALIDATION_ERROR: state must be ACTIVE, THROTTLED, FROZEN, or SHADOW");
      }
      const period = periodFor();
      if (!PERIOD_PATTERN.test(period)) {
        throw new Error("VALIDATION_ERROR: invalid period");
      }
      await doc.send(
        new UpdateCommand({
          TableName: options.table,
          Key: { PK: tenantPk(tenantId), SK: capSk(period) },
          ConditionExpression: "attribute_exists(PK)",
          UpdateExpression: "SET #status = :state, updatedAt = :now",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":state": state, ":now": new Date().toISOString() },
        }),
      );
      return { tenantId, period, state };
    },
    async recentReceipts(tenantId) {
      const period = periodFor();
      if (!IDENTIFIER_PATTERN.test(tenantId) || !PERIOD_PATTERN.test(period)) {
        return { error: "VALIDATION_ERROR", tenantId, period };
      }
      const result = await doc.send(
        new QueryCommand({
          TableName: options.table,
          KeyConditionExpression: "PK = :pk",
          ExpressionAttributeValues: { ":pk": ledgerPk(tenantId, period) },
          ScanIndexForward: false,
          Limit: 20,
        }),
      );
      return { tenantId, period, receipts: result.Items ?? [] };
    },
    async simulateHold(input) {
      const model = typeof input.model === "string" ? input.model : "";
      if (!IDENTIFIER_PATTERN.test(model)) {
        return { error: "VALIDATION_ERROR", message: "Invalid model." };
      }
      if (input.estMicroUsd !== undefined) {
        if (
          typeof input.estMicroUsd !== "number" ||
          !Number.isSafeInteger(input.estMicroUsd) ||
          input.estMicroUsd < 0
        ) {
          return {
            error: "VALIDATION_ERROR",
            message: "estMicroUsd must be a non-negative safe integer.",
          };
        }
        return { estMicroUsd: input.estMicroUsd, model };
      }
      for (const field of [
        "inputTokens",
        "outputTokens",
        "cacheReadTokens",
        "cacheWriteTokens",
        "reasoningTokens",
      ] as const) {
        const value = input[field];
        if (
          value !== undefined &&
          (typeof value !== "number" ||
            !Number.isSafeInteger(value) ||
            value < 0 ||
            value > MAX_TOKEN_COUNT)
        ) {
          return {
            error: "VALIDATION_ERROR",
            message: `${field} must be a non-negative integer <= ${MAX_TOKEN_COUNT}.`,
          };
        }
      }
      const entry = lookupRate(DEFAULT_RATE_CARD, model);
      if (!entry) return { error: "UNKNOWN_MODEL", model };
      const inputTokens = typeof input.inputTokens === "number" ? input.inputTokens : 0;
      const outputTokens = typeof input.outputTokens === "number" ? input.outputTokens : 0;
      const cacheReadTokens = typeof input.cacheReadTokens === "number" ? input.cacheReadTokens : 0;
      const cacheWriteTokens = typeof input.cacheWriteTokens === "number" ? input.cacheWriteTokens : 0;
      const reasoningTokens = typeof input.reasoningTokens === "number" ? input.reasoningTokens : 0;
      const tokens = {
        input: inputTokens,
        output: outputTokens,
        cacheRead: cacheReadTokens,
        cacheWrite: cacheWriteTokens,
        reasoning: reasoningTokens,
      };
      return {
        model,
        estMicroUsd: estimateMicroUsd(
          tokens,
          scaleLongContext(entry, totalContextInputTokens(tokens)),
        ),
      };
    },
  };
}
