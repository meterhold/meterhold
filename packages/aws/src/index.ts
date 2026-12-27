import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoBudgetRepository, type DynamoBudgetOptions } from "./dynamo-budget-repo.js";
import { EventBridgeBus } from "./eventbridge-bus.js";

export const PACKAGE_NAME = "@meterhold/aws";

export { DynamoBudgetRepository, type DynamoBudgetOptions } from "./dynamo-budget-repo.js";
export { EventBridgeBus } from "./eventbridge-bus.js";
export {
  classifyCancellation,
  onlyIndexFailed,
  type CancellationKind,
  type CancellationReason,
  type ReserveSlotLayout,
} from "./cancellation-reasons.js";
export { resolveSharedKey, type SecretReader } from "./shared-key.js";
export {
  createSigV4Fetch,
  defaultAwsCredentials,
  inferAwsEndpointTarget,
  type SigV4FetchOptions,
} from "./sigv4-fetch.js";
export { signAwsRequest, type AwsCredentials } from "./sigv4.js";
export {
  inProcessTransport,
  type InProcessReserveValue,
  type InProcessResult,
  type InProcessTransportOptions,
} from "./in-process-transport.js";
export {
  META_SK,
  tenantPk,
  capSk,
  reservationPk,
  runPk,
  openGsiPk,
  ledgerPk,
  ledgerSk,
  dedupePk,
} from "./keys.js";

export interface MeterHoldAwsOptions extends Omit<DynamoBudgetOptions, "doc"> {
  eventBusName: string;
  region?: string;
  controlPlaneBusName?: string;
  doc?: DynamoDBDocumentClient;
  events?: EventBridgeClient;
}

export function createMeterHold(options: MeterHoldAwsOptions): {
  repo: DynamoBudgetRepository;
  bus: EventBridgeBus;
} {
  const doc =
    options.doc ??
    DynamoDBDocumentClient.from(new DynamoDBClient({ region: options.region ?? "us-east-1" }));
  const events = options.events ?? new EventBridgeClient({ region: options.region ?? "us-east-1" });
  const repo = new DynamoBudgetRepository({ ...options, doc, tableName: options.tableName });
  const bus = new EventBridgeBus(events, options.eventBusName, options.controlPlaneBusName);
  return { repo, bus };
}
