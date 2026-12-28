export const PACKAGE_NAME = "@meterhold/core";

export {
  IDENTIFIER_PATTERN,
  STEP_FINGERPRINT_PATTERN,
  PERIOD_PATTERN,
  MAX_TOKEN_COUNT,
  MIN_RESERVATION_LEASE_TTL_SECONDS,
  MAX_RESERVATION_LEASE_TTL_SECONDS,
  DEFAULT_RESERVATION_LEASE_TTL_SECONDS,
  IdentifierSchema,
  StepFingerprintSchema,
  TokenCountSchema,
  CostCategorySchema,
  RateCardEntrySchema,
  RateCardSchema,
  ReserveRequestSchema,
  SettleRequestSchema,
  SettlementReceiptSchema,
  applyRunCapDefault,
} from "./domain/schemas.js";
export type { ReserveRequest, SettleRequest } from "./domain/schemas.js";

export {
  EVENT_SOURCE,
  costBucketAttr,
} from "./domain/types.js";
export type {
  TenantStatus,
  EnforcementMode,
  ShadowDecision,
  ShadowReason,
  ReservationStatus,
  SettlementOutcome,
  LoopPattern,
  CostCategory,
  CostBucketAttr,
  MeterHoldErrorCode,
  TokenCounts,
  RateCardEntry,
  RateCard,
  DomainEvent,
  CapRecord,
  ReservationRecord,
  RunRecord,
  LedgerRecord,
  SettlementReceipt,
  ReserveSuccess,
  ReserveFailure,
  ReserveResult,
  SettleSuccess,
  SettleFailure,
  SettleResult,
  TenantStatusBody,
  StatusResult,
} from "./domain/types.js";
export {
  isShadowActive,
  classifyShadowVerdict,
} from "./domain/shadow-policy.js";
export type { ShadowVerdictInput, ShadowVerdict } from "./domain/shadow-policy.js";

export {
  ceilMicroUsd,
  estimateMicroUsd,
  fitsBudget,
  crossesSoftWarn,
  softWarnHeadroom,
} from "./domain/estimator.js";
export {
  DEFAULT_RATE_CARD,
  RATE_CARD_AS_OF,
  rateCardFromJson,
  lookupRate,
  totalContextInputTokens,
  scaleLongContext,
} from "./domain/rate-card.js";
export {
  FIRECRAWL_CREDIT_MICRO_USD,
  TOOL_RATE_CARDS,
  ToolRateError,
  quoteToolHold,
  x402,
  x402FromHeaders,
} from "./domain/tool-rate-card.js";
export type { ToolRateName } from "./domain/tool-rate-card.js";
export {
  CanonicalJsonError,
  argsSha256,
  canonicalizeJson,
} from "./domain/canonicalize.js";
export {
  DEFAULT_LEASE_TTL_SECONDS,
  DEFAULT_RECEIPT_TTL_SECONDS,
  RECEIPT_SUMMARY_MAX_BYTES,
  boundReceiptSummary,
  dedupeKeyFor,
  judgeDedupe,
  planDedupe,
  resolveDedupeMode,
} from "./domain/dedupe-key.js";
export type { DedupeMode, DedupeRecord, DedupeStatus, DedupeVerdict } from "./domain/dedupe-key.js";
export { dedupeMapKey } from "./domain/action-dedupe.js";
export { RECEIPT_SCHEMA_VERSION, fallbackSavingsMicroUsd, estimatedLoopSavingsMicroUsd } from "./domain/receipt.js";
export { TenantCapsSchema, tenantCapsFromJson } from "./domain/tenant-caps.js";
export {
  sha256Hex,
  idempotencyMaterial,
  reservationIdFor,
  canonicalFingerprintPayload,
  requestFingerprint,
} from "./domain/fingerprint.js";
export type { FingerprintInput } from "./domain/fingerprint.js";
export {
  LOOP_WINDOW,
  loopApplies,
  evaluateLoop,
  appendFingerprint,
} from "./domain/loop-detector.js";
export type { LoopVerdict } from "./domain/loop-detector.js";

export {
  parseMeterHoldBaggageStrict,
  resolveReserveBaggage,
} from "./domain/baggage.js";
export type {
  MeterHoldBaggageValues,
  StrictBaggageParseResult,
  ResolveReserveBaggageResult,
} from "./domain/baggage.js";

export {
  createMemoryDb,
  capMapKey,
  runMapKey,
  ledgerPk,
  ledgerSk,
  shouldRetryAfterReclaim,
  sumLedger,
  claimSoftWarn,
  claimBreachAlert,
  reclaimReservation,
  reclaimExpired,
  applyReserve,
  applySettle,
  readStatus,
} from "./domain/state-machine.js";
export type { MemoryDb, TenantCapSeed, EngineConfig } from "./domain/state-machine.js";

export type { BudgetRepositoryPort } from "./ports/budget-repo.js";
export type { EventBusPort } from "./ports/event-bus.js";
export { systemClock, periodOf, epochSeconds, endOfBillingMonthEpoch } from "./ports/clock.js";
export type { ClockPort } from "./ports/clock.js";
export { createRandomIdGenerator } from "./ports/id-generator.js";
export type { IdGeneratorPort } from "./ports/id-generator.js";

export { InMemoryBudgetRepository } from "./memory/in-memory-budget-repo.js";
export type { InMemoryBudgetOptions } from "./memory/in-memory-budget-repo.js";
