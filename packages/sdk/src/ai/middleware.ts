import type { SpendGateClient } from "../client.js";
import type { CapRequest } from "../with-cap.js";
import { withCap } from "../with-cap.js";

export interface LanguageModelMiddlewareParams {
  providerOptions?: {
    spendgate?: CapRequest;
  };
}

export interface LanguageModelV1Middleware {
  wrapGenerate?: (options: {
    doGenerate: () => Promise<unknown>;
    params: LanguageModelMiddlewareParams;
  }) => Promise<unknown>;
  wrapStream?: (options: {
    doStream: () => Promise<unknown>;
    params: LanguageModelMiddlewareParams;
  }) => Promise<unknown>;
}

export type LanguageModelV2Middleware = LanguageModelV1Middleware;

export function spendgateMiddleware(
  client: SpendGateClient,
  defaults: Partial<CapRequest> = {},
): LanguageModelV2Middleware {
  return {
    async wrapGenerate({ doGenerate, params }) {
      const request = mergeRequest(defaults, params);
      const result = await withCap(client, request, async () => {
        const generated = await doGenerate();
        return { output: generated };
      });
      return result.output;
    },
    async wrapStream({ doStream, params }) {
      const request = mergeRequest(defaults, params);
      const result = await withCap(client, request, async () => {
        const streamed = await doStream();
        return { output: streamed };
      });
      return result.output;
    },
  };
}

function mergeRequest(defaults: Partial<CapRequest>, params: LanguageModelMiddlewareParams): CapRequest {
  const spendgate = params.providerOptions?.spendgate;
  return {
    tenantId: spendgate?.tenantId ?? defaults.tenantId ?? "",
    model: spendgate?.model ?? defaults.model ?? "",
    ...defaults,
    ...spendgate,
  };
}
