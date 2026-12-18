import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoBudgetRepository } from "../src/dynamo-budget-repo.js";
import type { RateCard } from "@meterhold/core";

export const pair: RateCard = {
  flagship: {
    inputMicroUsdPer1M: 1_000_000,
    outputMicroUsdPer1M: 0,
    cacheReadMicroUsdPer1M: 0,
    cacheWriteMicroUsdPer1M: 0,
    reasoningMicroUsdPer1M: 0,
    fallbackModel: "cheap",
  },
  cheap: {
    inputMicroUsdPer1M: 100_000,
    outputMicroUsdPer1M: 0,
    cacheReadMicroUsdPer1M: 0,
    cacheWriteMicroUsdPer1M: 0,
    reasoningMicroUsdPer1M: 0,
  },
};

export function canceled(reasons: { Code: string }[]): Error {
  const error = new Error("Transaction canceled");
  error.name = "TransactionCanceledException";
  return Object.assign(error, { CancellationReasons: reasons });
}

export function conditional(): Error {
  const error = new Error("conditional");
  error.name = "ConditionalCheckFailedException";
  return error;
}

export function harness(now = new Date("2026-12-17T00:00:00.000Z")) {
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
  const mock = mockClient(doc);
  const repo = new DynamoBudgetRepository({
    doc,
    tableName: "caps",
    clock: { now: () => now },
    ids: { newReservationId: () => "res_generated" },
    rateCard: pair,
    defaultHardCapMicroUsd: 50,
    sleep: async () => undefined,
  });
  return { doc, mock, repo, now };
}
