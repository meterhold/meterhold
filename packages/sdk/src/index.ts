export const PACKAGE_NAME = "@meterhold/sdk";
export const AI_PACKAGE_EXPORT = "@meterhold/sdk/ai";
export const NODE_PACKAGE_EXPORT = "@meterhold/sdk/node";

export {
  MeterHoldClient,
  type MeterHoldClientConfig,
  type MeterHoldTransport,
  type TransportResult,
  type UnavailablePolicy,
  type ReserveBody,
  type ReserveResponse,
  type ShadowDecision,
  type ShadowReason,
} from "./client.js";
export {
  NullContextProvider,
  getDefaultContextProvider,
  mergeMeterHoldContext,
  nullContextProvider,
  registerDefaultContextProvider,
  resolveContextualTenantId,
  type MeterHoldContext,
  type MeterHoldContextOverrides,
  type MeterHoldContextProvider,
} from "./context.js";
export {
  recordReserveAttributes,
  recordSettlementAttributes,
  type OtelAttributeValue,
  type OtelSpanLike,
  type ReserveAttributeOptions,
} from "./otel.js";
export { MeterHoldError, MeterHoldDeniedError, MeterHoldUnavailableError, isLoopOrRunCap } from "./errors.js";
export {
  ReservationLease,
  usageFrom,
  type CostCategory,
  type Usage,
  type FinalizeAction,
  type SettlementReceipt,
} from "./lease.js";
export { hashStep, type StepIdentity } from "./hash-step.js";
export { estimateTokensFromText } from "./tokens.js";
export { wrapAsyncIterable, wrapStream, type StreamFinalizer, type WrapStreamOptions } from "./wrap-stream.js";
export { withCap, type CapRequest, type CapSuccess, type CapFnResult, type LeaseView, type LoopPolicy } from "./with-cap.js";
export { formatMeterHoldBaggage, parseMeterHoldBaggage, type MeterHoldBaggage } from "./baggage.js";
export { salvageReserveBody } from "./salvage.js";
export {
  DEFAULT_RATE_CARD,
  RATE_CARD_AS_OF,
  type SdkRateCard,
  type SdkRateCardEntry,
} from "./default-rate-card.generated.js";
export {
  RunTranche,
  serializeTrancheSummary,
  type TrancheConfig,
  type TrancheHoldActionInput,
  type TrancheHoldActionResult,
  type TrancheStepRequest,
  type TrancheSummaryV1,
} from "./tranche.js";
export {
  DEFAULT_MAX_REFILLS,
  DEFAULT_TRANCHE_LEASE_TTL_SECONDS,
  DEFAULT_TRANCHE_MAX_MICRO_USD,
  TRANCHE_SUMMARY_MAX_BYTES,
  ceilSdkMicroUsd,
  estimateSdkMicroUsd,
  lookupSdkRate,
  mergeSdkRateCards,
  quoteSdkModelTokens,
  scaleSdkLongContext,
  totalSdkContextInputTokens,
  type SdkTokenCounts,
} from "./tranche-pricing.js";
