export const PACKAGE_NAME = "@meterhold/core";

export {
  IDENTIFIER_PATTERN,
  STEP_FINGERPRINT_PATTERN,
  PERIOD_PATTERN,
  MAX_TOKEN_COUNT,
  IdentifierSchema,
  StepFingerprintSchema,
  TokenCountSchema,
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
} from "./domain/types.js";
export type {
  TenantStatus,
  ReservationStatus,
  SettlementOutcome,
  LoopPattern,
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
  ceilMicroUsd,
  estimateMicroUsd,
  fitsBudget,
  crossesSoftWarn,
  softWarnHeadroom,
} from "./domain/estimator.js";
export { DEFAULT_RATE_CARD, RATE_CARD_AS_OF, rateCardFromJson, lookupRate, scaleLongContext } from "./domain/rate-card.js";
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
