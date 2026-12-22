import type { MeterHoldDeniedError } from "./errors.js";
import type { ReserveBody } from "./client.js";

const SALVAGE_SUFFIX = ":salvage";
const IDEMPOTENCY_LIMIT = 128;

export function salvageReserveBody(
  request: ReserveBody,
  error: MeterHoldDeniedError,
  fallbackModel?: string,
): ReserveBody {
  const maxTokens = request.maxOutputTokens ?? request.maxTokens ?? 512;
  const suggested = error.body.suggestedRescueModel;
  const model =
    typeof suggested === "string" && suggested.length > 0 ? suggested : (fallbackModel ?? request.model);
  const salvageIdempotencyKey = error.body.salvageIdempotencyKey;
  const idempotencyKey =
    typeof salvageIdempotencyKey === "string" && salvageIdempotencyKey.length > 0
      ? salvageIdempotencyKey
      : request.idempotencyKey === undefined
        ? undefined
        : `${truncate(request.idempotencyKey, IDEMPOTENCY_LIMIT - SALVAGE_SUFFIX.length)}${SALVAGE_SUFFIX}`;
  return {
    tenantId: request.tenantId,
    model,
    maxOutputTokens: Math.min(maxTokens, 512),
    estimatedInputTokens: request.estimatedInputTokens,
    cacheReadTokens: request.cacheReadTokens,
    cacheWriteTokens: request.cacheWriteTokens,
    reasoningTokens: Math.min(request.reasoningTokens ?? 0, 512),
    ...(model === request.model && request.estMicroUsd !== undefined ? { estMicroUsd: request.estMicroUsd } : {}),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    ...(request.costCategory === undefined ? {} : { costCategory: request.costCategory }),
    ...(request.leaseTtlSeconds === undefined ? {} : { leaseTtlSeconds: request.leaseTtlSeconds }),
  };
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}
