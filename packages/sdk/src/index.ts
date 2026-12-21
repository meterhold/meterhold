export const PACKAGE_NAME = "@meterhold/sdk";
export const AI_PACKAGE_EXPORT = "@meterhold/sdk/ai";

export {
  MeterHoldClient,
  type MeterHoldClientConfig,
  type MeterHoldTransport,
  type TransportResult,
  type UnavailablePolicy,
  type ReserveBody,
  type ReserveResponse,
} from "./client.js";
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
