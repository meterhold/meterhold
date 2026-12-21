import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  DEFAULT_RATE_CARD,
  estimateMicroUsd,
  lookupRate,
  periodOf,
  scaleLongContext,
  totalContextInputTokens,
} from "@meterhold/core";
import { capSk, createMeterHold, ledgerPk, tenantPk } from "@meterhold/aws";
import type { McpOperator } from "./mcp.js";

export function dynamoOperator(options: { table: string; region: string; period?: string }): McpOperator {
  const region = options.region;
  const periodFor = () => options.period ?? periodOf(new Date());
  const { repo } = createMeterHold({
    tableName: options.table,
    eventBusName: options.table,
    region,
    defaultHardCapMicroUsd: 0,
  });
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));

  return {
    async status(tenantId) {
      const period = periodFor();
      const result = await repo.getStatus(tenantId, period);
      return { ...result.body };
    },
    async setCap(tenantId, hardCapMicroUsd) {
      const period = periodFor();
      const current = await repo.getStatus(tenantId, period);
      const spent = current.ok ? current.body.spentMicroUsd : 0;
      const reserved = current.ok ? current.body.reservedMicroUsd : 0;
      const headroomMicroUsd = hardCapMicroUsd - spent - reserved;
      await doc.send(
        new UpdateCommand({
          TableName: options.table,
          Key: { PK: tenantPk(tenantId), SK: capSk(period) },
          UpdateExpression:
            "SET hardCapMicroUsd = :hard, headroomMicroUsd = :head, tenantId = if_not_exists(tenantId, :tenant), period = if_not_exists(period, :period), spentMicroUsd = if_not_exists(spentMicroUsd, :zero), reservedMicroUsd = if_not_exists(reservedMicroUsd, :zero), #status = if_not_exists(#status, :active), updatedAt = :now",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":hard": hardCapMicroUsd,
            ":head": headroomMicroUsd,
            ":tenant": tenantId,
            ":period": period,
            ":zero": 0,
            ":active": "ACTIVE",
            ":now": new Date().toISOString(),
          },
        }),
      );
      return { tenantId, period, hardCapMicroUsd, headroomMicroUsd };
    },
    async setState(tenantId, state) {
      const period = periodFor();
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
      if (typeof input.estMicroUsd === "number") return { estMicroUsd: input.estMicroUsd, model };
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
