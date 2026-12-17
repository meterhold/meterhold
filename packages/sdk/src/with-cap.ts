import type { ReserveBody, SpendGateClient, UnavailablePolicy } from "./client.js";
import { SpendGateDeniedError, SpendGateUnavailableError, isLoopOrRunCap } from "./errors.js";
import { usageFrom, type ReservationLease, type SettlementReceipt, type Usage } from "./lease.js";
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

export async function openGovernedLease(client: SpendGateClient, request: CapRequest): Promise<LeaseView> {
  try {
    return await reservedView(client, request, false);
  } catch (error) {
    if (error instanceof SpendGateUnavailableError) return degradedView(client, request, error);
    if (request.onLoopOrRunCap === "salvage-final-answer" && isLoopOrRunCap(error)) {
      try {
        return await reservedView(client, salvageReserveBody(request, error, request.fallbackModel), true);
      } catch (salvageError) {
        if (!(salvageError instanceof SpendGateDeniedError) && !(salvageError instanceof SpendGateUnavailableError)) {
          throw salvageError;
        }
        throw error;
      }
    }
    throw error;
  }
}

export async function withCap<T>(
  client: SpendGateClient,
  request: CapRequest,
  fn: (view: LeaseView) => Promise<CapFnResult<T>>,
): Promise<CapSuccess<T>> {
  try {
    const view = await openGovernedLease(client, request);
    return await execute(view, fn);
  } catch (error) {
    if (error instanceof SpendGateUnavailableError) return degrade(client, request, fn, error);
    throw error;
  }
}

async function reservedView(client: SpendGateClient, request: ReserveBody, salvage: boolean): Promise<LeaseView> {
  const reserved = await client.reserve(request);
  const lease = client.openLease({
    ...reserved,
    downgraded: salvage || reserved.downgraded,
  });
  return {
    reservationId: reserved.reservationId,
    approvedModel: reserved.approvedModel,
    downgraded: salvage || reserved.downgraded,
    estMicroUsd: reserved.estMicroUsd,
    expiresAt: reserved.expiresAt,
    isSalvageTurn: salvage,
    disableTools: salvage,
    lease,
  };
}

async function execute<T>(
  view: LeaseView,
  fn: (view: LeaseView) => Promise<CapFnResult<T>>,
): Promise<CapSuccess<T>> {
  try {
    const value = await fn(view);
    const usage: Usage = usageFrom(value);
    const receipt = await view.lease.settle(usage);
    return { output: value.output, receipt };
  } catch (error) {
    try {
      await view.lease.cancel();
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
  const view = degradedView(client, request, error);
  const value = await fn(view);
  return {
    output: value.output,
    receipt: unavailableReceipt(request, view),
  };
}

function degradedView(client: SpendGateClient, request: CapRequest, error: SpendGateUnavailableError): LeaseView {
  const policy: UnavailablePolicy = client.onUnavailable;
  if (policy === "fail-closed") throw error;
  const model = policy === "fail-open" ? request.model : policy.fallbackModel;
  client.onDegraded?.(error);
  const downgraded = model !== request.model;
  const lease = client.noopLease(model, downgraded);
  return {
    reservationId: lease.reservationId,
    approvedModel: model,
    downgraded,
    estMicroUsd: 0,
    expiresAt: new Date(0).toISOString(),
    isSalvageTurn: false,
    disableTools: false,
    lease,
  };
}

function unavailableReceipt(request: CapRequest, view: LeaseView): SettlementReceipt {
  return {
    reservationId: view.reservationId,
    tenantId: request.tenantId,
    period: "",
    requestedModel: request.model,
    approvedModel: view.approvedModel,
    actualMicroUsd: 0,
    settledAt: new Date(0).toISOString(),
  };
}
