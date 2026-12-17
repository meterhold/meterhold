import type { SettlementReceipt } from "@spendgate/core";
import type { ReserveBody, ReserveResponse, SpendGateClient, UnavailablePolicy } from "./client.js";
import { SpendGateDeniedError, SpendGateUnavailableError, isLoopOrRunCap } from "./errors.js";
import { usageFrom, type ReservationLease, type Usage } from "./lease.js";
import { salvageReserveBody } from "./salvage.js";

export type LoopPolicy = "throw" | "salvage-final-answer";

export interface CapRequest extends ReserveBody {
  onLoopOrRunCap?: LoopPolicy;
  fallbackModel?: string;
}

export interface LeaseView {
  reservationId: string;
  approvedModel: string;
  downgraded: boolean;
  estMicroUsd: number;
  expiresAt: string;
  isSalvageTurn: boolean;
  disableTools: boolean;
  lease: ReservationLease;
}

export interface CapFnResult<T> {
  output: T;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  actualMicroUsd?: number;
}

export interface CapSuccess<T> {
  output: T;
  receipt: SettlementReceipt;
}

export async function withCap<T>(
  client: SpendGateClient,
  request: CapRequest,
  fn: (view: LeaseView) => Promise<CapFnResult<T>>,
): Promise<CapSuccess<T>> {
  let salvageUsed = false;
  try {
    return await runReserved(client, request, fn, false);
  } catch (error) {
    if (error instanceof SpendGateUnavailableError) {
      return degrade(client, request, fn, error);
    }
    if (!salvageUsed && request.onLoopOrRunCap === "salvage-final-answer" && isLoopOrRunCap(error)) {
      salvageUsed = true;
      try {
        const body = salvageReserveBody(request, error, request.fallbackModel);
        return await runReserved(client, body, fn, true);
      } catch (salvageError) {
        // Preserve the caller's own failure during the salvage turn.
        if (!(salvageError instanceof SpendGateDeniedError) && !(salvageError instanceof SpendGateUnavailableError)) {
          throw salvageError;
        }
        throw error;
      }
    }
    throw error;
  }
}

async function runReserved<T>(
  client: SpendGateClient,
  request: ReserveBody,
  fn: (view: LeaseView) => Promise<CapFnResult<T>>,
  salvage: boolean,
): Promise<CapSuccess<T>> {
  const reserved = await client.reserve(request);
  const lease = client.openLease({
    ...reserved,
    downgraded: salvage || reserved.downgraded,
  });
  return execute(lease, reserved, fn, salvage);
}

async function execute<T>(
  lease: ReservationLease,
  reserved: ReserveResponse,
  fn: (view: LeaseView) => Promise<CapFnResult<T>>,
  salvage: boolean,
): Promise<CapSuccess<T>> {
  try {
    const value = await fn({
      reservationId: reserved.reservationId,
      approvedModel: reserved.approvedModel,
      downgraded: salvage || reserved.downgraded,
      estMicroUsd: reserved.estMicroUsd,
      expiresAt: reserved.expiresAt,
      isSalvageTurn: salvage,
      disableTools: salvage,
      lease,
    });
    const usage: Usage = usageFrom(value);
    const receipt = await lease.settle(usage);
    return { output: value.output, receipt };
  } catch (error) {
    try {
      await lease.cancel();
    } catch {
      // Keep the original failure.
    }
    throw error;
  }
}

async function degrade<T>(
  client: SpendGateClient,
  request: CapRequest,
  fn: (view: LeaseView) => Promise<CapFnResult<T>>,
  error: SpendGateUnavailableError,
): Promise<CapSuccess<T>> {
  const policy: UnavailablePolicy = client.onUnavailable;
  if (policy === "fail-closed") throw error;
  const model = policy === "fail-open" ? request.model : policy.fallbackModel;
  client.onDegraded?.(error);
  const lease = client.noopLease(model);
  const value = await fn({
    reservationId: lease.reservationId,
    approvedModel: model,
    downgraded: model !== request.model,
    estMicroUsd: 0,
    expiresAt: new Date(0).toISOString(),
    isSalvageTurn: false,
    disableTools: false,
    lease,
  });
  return {
    output: value.output,
    receipt: {
      reservationId: lease.reservationId,
      tenantId: request.tenantId,
      period: "",
      requestedModel: request.model,
      approvedModel: model,
      actualMicroUsd: 0,
      settledAt: new Date(0).toISOString(),
    },
  };
}
