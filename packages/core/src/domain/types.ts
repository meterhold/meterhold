export type TenantStatus = "ACTIVE" | "THROTTLED" | "FROZEN" | "SHADOW";
export type EnforcementMode = "enforce" | "shadow";
export type ShadowDecision = "WOULD_DENY" | "WOULD_DOWNGRADE";
export type ShadowReason =
  | "BUDGET_EXCEEDED"
  | "RUN_BUDGET_EXCEEDED"
  | "LOOP_DETECTED"
  | "TENANT_FROZEN"
  | "THROTTLED_DOWNGRADE"
  | "CAP_OVERFLOW_DOWNGRADE";
export type ReservationStatus = "OPEN" | "SETTLED" | "CANCELLED" | "EXPIRED";
export type SettlementOutcome = "COMPLETED" | "CANCELLED" | "FAILED_RETRYABLE";
export type LoopPattern = "IDENTICAL_RETRY" | "PING_PONG";
export type CostCategory = "COGS" | "R_AND_D" | "EVAL";
export type CostBucketAttr =
  | "cogsSpentMicroUsd"
  | "rndSpentMicroUsd"
  | "evalSpentMicroUsd"
  | "unclassifiedSpentMicroUsd";

export function costBucketAttr(costCategory?: CostCategory): CostBucketAttr {
  switch (costCategory) {
    case "COGS":
      return "cogsSpentMicroUsd";
    case "R_AND_D":
      return "rndSpentMicroUsd";
    case "EVAL":
      return "evalSpentMicroUsd";
    default:
      return "unclassifiedSpentMicroUsd";
  }
}

export type MeterHoldErrorCode =
  | "UNKNOWN_MODEL"
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "TENANT_CAP_NOT_FOUND"
  | "RESERVATION_NOT_FOUND"
  | "IDEMPOTENCY_CONFLICT"
  | "PAYLOAD_TOO_LARGE"
  | "BUDGET_EXCEEDED"
  | "RUN_BUDGET_EXCEEDED"
  | "LOOP_DETECTED"
  | "TENANT_FROZEN"
  | "IN_FLIGHT_CONFLICT"
  | "INTERNAL";

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

export interface RateCardEntry {
  inputMicroUsdPer1M: number;
  outputMicroUsdPer1M: number;
  cacheReadMicroUsdPer1M: number;
  cacheWriteMicroUsdPer1M: number;
  reasoningMicroUsdPer1M: number;
  fallbackModel?: string;
  longContextThresholdTokens?: number;
  longContextInputMultiplierBps?: number;
  longContextOutputMultiplierBps?: number;
}

export type RateCard = Record<string, RateCardEntry>;

export interface DomainEvent {
  source: "compositelogic.meterhold";
  detailType: "BudgetBreached" | "BudgetThresholdReached";
  detail: Record<string, unknown>;
}

export interface CapRecord {
  tenantId: string;
  period: string;
  hardCapMicroUsd: number;
  spentMicroUsd: number;
  reservedMicroUsd: number;
  /** hardCap - spent - reserved. Kept as an explicit counter so DynamoDB conditions stay comparison-only. */
  headroomMicroUsd: number;
  fallbackModel?: string;
  status: TenantStatus;
  softWarnPct: number;
  lastBreachAlertEpoch?: number;
  lastWarnAlertEpoch?: number;
  preventedMicroUsd?: number;
  blockedBurstMicroUsd?: number;
  deniedRequestsCount?: number;
  wouldBlockMicroUsd?: number;
  shadowDeniedCount?: number;
  shadowDowngradedCount?: number;
  cogsSpentMicroUsd?: number;
  rndSpentMicroUsd?: number;
  evalSpentMicroUsd?: number;
  unclassifiedSpentMicroUsd?: number;
  updatedAt: string;
}

export interface ReservationRecord {
  reservationId: string;
  tenantId: string;
  period: string;
  requestedModel: string;
  approvedModel: string;
  estMicroUsd: number;
  requestFingerprint: string;
  runId?: string;
  rootRunId?: string;
  actualMicroUsd?: number;
  fallbackSavingsMicroUsd?: number;
  estimatedLoopSavingsMicroUsd?: number;
  preventedMicroUsd?: number;
  status: ReservationStatus;
  expiresAtEpoch: number;
  ttl: number;
  createdAt: string;
  settledAt?: string;
  idempotencyKey?: string;
  dedupeKey?: string;
  receiptTtlSeconds?: number;
  costCategory?: CostCategory;
  settledAfterExpiry?: boolean;
  receiptSummary?: string;
  shadowMode?: boolean;
  shadowDecision?: ShadowDecision;
  shadowReason?: ShadowReason;
  suggestedModel?: string;
}

export interface RunRecord {
  tenantId: string;
  runId: string;
  hardCapMicroUsd: number;
  spentMicroUsd: number;
  reservedMicroUsd: number;
  headroomMicroUsd: number;
  recentFingerprints: string[];
  lastEstInputTokens?: number;
  ttl: number;
}

export interface LedgerRecord {
  pk: string;
  sk: string;
  reservationId: string;
  tenantId: string;
  period: string;
  requestedModel: string;
  approvedModel: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  estMicroUsd: number;
  actualMicroUsd: number;
  preventedMicroUsd?: number;
  outcome: SettlementOutcome;
  createdAt: string;
  costCategory?: CostCategory;
  settledAfterExpiry?: boolean;
  receiptSummary?: string;
}

export interface SettlementReceipt {
  reservationId: string;
  tenantId: string;
  period: string;
  requestedModel: string;
  approvedModel: string;
  actualMicroUsd: number;
  settledAt: string;
  costCategory?: CostCategory;
  settledAfterExpiry?: boolean;
  schema?: "compositelogic.meterhold.receipt.v1";
  fallbackSavingsMicroUsd?: number;
  estimatedLoopSavingsMicroUsd?: number;
  preventedMicroUsd?: number;
}

export interface ReserveSuccess {
  ok: true;
  httpStatus: 200;
  reservationId: string;
  tenantId: string;
  period: string;
  requestedModel: string;
  approvedModel: string;
  estMicroUsd: number;
  downgraded: boolean;
  tenantStatus?: "ACTIVE" | "THROTTLED" | "SHADOW";
  shadowMode?: boolean;
  shadowDecision?: ShadowDecision;
  shadowReason?: ShadowReason;
  suggestedModel?: string;
  expiresAt: string;
  idempotent: boolean;
  decision?: "DEDUPED_REPLAY";
  chargedMicroUsd?: number;
  preventedMicroUsd?: number;
  cachedReceipt?: Record<string, unknown>;
  events: DomainEvent[];
}

export interface ReserveFailure {
  ok: false;
  httpStatus: 400 | 404 | 409 | 429 | 500;
  error: MeterHoldErrorCode;
  body: Record<string, unknown>;
  events: DomainEvent[];
}

export type ReserveResult = ReserveSuccess | ReserveFailure;

export interface SettleSuccess {
  ok: true;
  httpStatus: 200;
  idempotent: boolean;
  status: "SETTLED" | "CANCELLED";
  receipt: SettlementReceipt;
}

export interface SettleFailure {
  ok: false;
  httpStatus: 400 | 404 | 500;
  error: MeterHoldErrorCode;
  body: Record<string, unknown>;
}

export type SettleResult = SettleSuccess | SettleFailure;

export interface TenantStatusBody {
  tenantId: string;
  period: string;
  hardCapMicroUsd: number;
  spentMicroUsd: number;
  reservedMicroUsd: number;
  remainingMicroUsd: number;
  status: TenantStatus;
  fallbackModel?: string;
  preventedMicroUsd?: number;
  blockedBurstMicroUsd?: number;
  deniedRequestsCount?: number;
  wouldBlockMicroUsd?: number;
  shadowDeniedCount?: number;
  shadowDowngradedCount?: number;
  cogsSpentMicroUsd?: number;
  rndSpentMicroUsd?: number;
  evalSpentMicroUsd?: number;
  unclassifiedSpentMicroUsd?: number;
}

export type StatusResult =
  | { ok: true; httpStatus: 200; body: TenantStatusBody }
  | { ok: false; httpStatus: 400 | 404; error: MeterHoldErrorCode; body: Record<string, unknown> };

export const EVENT_SOURCE = "compositelogic.meterhold" as const;
