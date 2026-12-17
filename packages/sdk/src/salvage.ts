import type { SpendGateDeniedError } from "./errors.js";
import type { ReserveBody } from "./client.js";

export function salvageReserveBody(request: ReserveBody, error: SpendGateDeniedError, fallbackModel?: string): ReserveBody {
  const maxTokens = request.maxOutputTokens ?? request.maxTokens ?? 512;
  const suggested = error.body.suggestedRescueModel;
  const model =
    typeof suggested === "string" && suggested.length > 0 ? suggested : (fallbackModel ?? request.model);
  return {
    tenantId: request.tenantId,
    model,
    maxOutputTokens: Math.min(maxTokens, 512),
    estimatedInputTokens: request.estimatedInputTokens,
    cacheReadTokens: request.cacheReadTokens,
    cacheWriteTokens: request.cacheWriteTokens,
    reasoningTokens: request.reasoningTokens,
    estMicroUsd: request.estMicroUsd,
    idempotencyKey: request.idempotencyKey === undefined ? undefined : `${request.idempotencyKey}:salvage`,
  };
}
