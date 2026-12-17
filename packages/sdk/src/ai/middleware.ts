import type { SpendGateClient } from "../client.js";
import type { Usage } from "../lease.js";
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
        return { output: generated, ...usageFromModelResult(generated) };
      });
      return result.output;
    },
    async wrapStream({ doStream, params }) {
      const request = mergeRequest(defaults, params);
      const reserved = await client.reserve(request);
      const lease = client.openLease(reserved);
      try {
        const streamed = await doStream();
        return wrapStreamedResult(lease, streamed);
      } catch (error) {
        await lease.cancel().catch(() => undefined);
        throw error;
      }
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

export function usageFromModelResult(value: unknown): Usage {
  if (typeof value !== "object" || value === null) return {};
  const record = value as Record<string, unknown>;
  const usage = record.usage;
  if (typeof usage === "object" && usage !== null) {
    return normalizeUsage(usage as Record<string, unknown>);
  }
  return normalizeUsage(record);
}

function normalizeUsage(record: Record<string, unknown>): Usage {
  const usage: Usage = {};
  const input =
    numberField(record, "inputTokens") ??
    numberField(record, "promptTokens") ??
    numberField(record, "prompt_tokens");
  const output =
    numberField(record, "outputTokens") ??
    numberField(record, "completionTokens") ??
    numberField(record, "completion_tokens");
  const cacheRead =
    numberField(record, "cacheReadTokens") ??
    numberField(record, "cachedInputTokens") ??
    numberField(record, "cache_read_input_tokens");
  const cacheWrite =
    numberField(record, "cacheWriteTokens") ?? numberField(record, "cache_creation_input_tokens");
  const reasoning =
    numberField(record, "reasoningTokens") ?? numberField(record, "reasoning_tokens");
  if (input !== undefined) usage.inputTokens = input;
  if (output !== undefined) usage.outputTokens = output;
  if (cacheRead !== undefined) usage.cacheReadTokens = cacheRead;
  if (cacheWrite !== undefined) usage.cacheWriteTokens = cacheWrite;
  if (reasoning !== undefined) usage.reasoningTokens = reasoning;
  return usage;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function wrapStreamedResult(
  lease: { finalize: (action: { outcome: "COMPLETED"; usage?: Usage } | { outcome: "CANCELLED" }) => Promise<unknown> },
  streamed: unknown,
): unknown {
  if (isAsyncIterable(streamed)) {
    return wrapAsyncParts(lease, streamed);
  }
  if (typeof streamed === "object" && streamed !== null && "stream" in streamed) {
    const record = streamed as { stream: unknown };
    if (isAsyncIterable(record.stream)) {
      return { ...record, stream: wrapAsyncParts(lease, record.stream) };
    }
  }
  // Unknown shape: settle with zero usage so the hold is released.
  void lease.finalize({ outcome: "COMPLETED", usage: {} });
  return streamed;
}

async function* wrapAsyncParts(
  lease: { finalize: (action: { outcome: "COMPLETED"; usage?: Usage } | { outcome: "CANCELLED" }) => Promise<unknown> },
  source: AsyncIterable<unknown>,
): AsyncGenerator<unknown> {
  let usage: Usage = {};
  try {
    for await (const part of source) {
      usage = { ...usage, ...usageFromStreamPart(part) };
      yield part;
    }
    await lease.finalize({ outcome: "COMPLETED", usage });
  } catch (error) {
    await lease.finalize({ outcome: "CANCELLED" });
    throw error;
  }
}

function usageFromStreamPart(part: unknown): Usage {
  if (typeof part !== "object" || part === null) return {};
  const record = part as Record<string, unknown>;
  if (record.type === "finish" || record.type === "finish-step") {
    return usageFromModelResult(record);
  }
  if ("usage" in record) return usageFromModelResult(record);
  return {};
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}
