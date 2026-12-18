export const PACKAGE_NAME = "@spendgate/sdk";
export const AI_PACKAGE_EXPORT = "@spendgate/sdk/ai";

export {
  SpendGateClient,
  type SpendGateClientConfig,
  type SpendGateTransport,
  type TransportResult,
  type UnavailablePolicy,
  type ReserveBody,
  type ReserveResponse,
} from "./client.js";
export { SpendGateError, SpendGateDeniedError, SpendGateUnavailableError, isLoopOrRunCap } from "./errors.js";
export { ReservationLease, usageFrom, type Usage, type FinalizeAction, type SettlementReceipt } from "./lease.js";
export { hashStep, type StepIdentity } from "./hash-step.js";
export { estimateTokensFromText } from "./tokens.js";
export { wrapAsyncIterable, wrapStream, type StreamFinalizer, type WrapStreamOptions } from "./wrap-stream.js";
export { withCap, type CapRequest, type CapSuccess, type CapFnResult, type LeaseView, type LoopPolicy } from "./with-cap.js";
export { salvageReserveBody } from "./salvage.js";
