import type { MeterHoldClient } from "../client.js";
import type { FinalizeAction, Usage } from "../lease.js";
import { openGovernedLease, withCap, type CapRequest, type LeaseView } from "../with-cap.js";

export interface LanguageModelMiddlewareParams {
  providerOptions?: {
    meterhold?: CapRequest;
  };
  tools?: unknown;
  maxOutputTokens?: number;
  maxTokens?: number;
}

export interface LanguageModelCall {
  params: LanguageModelMiddlewareParams;
}

export interface LanguageModelLike {
  doGenerate: (options: LanguageModelCall) => Promise<unknown>;
  doStream: (options: LanguageModelCall) => Promise<unknown>;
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

export interface MeterHoldMiddlewareOptions {
  models?: Record<string, LanguageModelLike>;
}

type LeaseFinalizer = {
  finalize: (action: FinalizeAction) => Promise<unknown>;
};

export function meterholdMiddleware(
  client: MeterHoldClient,
  defaults: Partial<CapRequest> = {},
  options: MeterHoldMiddlewareOptions = {},
): LanguageModelV2Middleware {
  return {
    async wrapGenerate({ doGenerate, params }) {
      const request = mergeRequest(defaults, params);
      const result = await withCap(client, request, async (view) => {
        const generated = await invokeModel("generate", doGenerate, params, view, request.model ?? "", options.models);
        return { output: generated, ...usageFromModelResult(generated) };
      });
      return result.output;
    },
    async wrapStream({ doStream, params }) {
      const request = mergeRequest(defaults, params);
      const view = await openGovernedLease(client, request);
      try {
        const streamed = await invokeModel("stream", doStream, params, view, request.model ?? "", options.models);
        const ceiling = request.maxOutputTokens ?? request.maxTokens ?? 4096;
        return wrapStreamedResult(view.lease, streamed, ceiling, request.estimatedInputTokens);
      } catch (error) {
        await view.lease.cancel().catch(() => undefined);
        throw error;
      }
    },
  };
}

function mergeRequest(defaults: Partial<CapRequest>, params: LanguageModelMiddlewareParams): CapRequest {
  const meterhold = params.providerOptions?.meterhold;
  const tenantId = meterhold?.tenantId ?? defaults.tenantId;
  return {
    model: meterhold?.model ?? defaults.model ?? "",
    ...defaults,
    ...meterhold,
    ...(tenantId === undefined ? {} : { tenantId }),
  };
}

async function invokeModel(
  kind: "generate" | "stream",
  original: () => Promise<unknown>,
  params: LanguageModelMiddlewareParams,
  view: LeaseView,
  requestedModel: string,
  models: Record<string, LanguageModelLike> | undefined,
): Promise<unknown> {
  const redirected = view.isSalvageTurn || view.downgraded || view.approvedModel !== requestedModel;
  const target = models?.[view.approvedModel];
  if (!redirected || !target) return original();
  const next = view.isSalvageTurn ? salvageParams(params) : params;
  return kind === "generate" ? target.doGenerate({ params: next }) : target.doStream({ params: next });
}

function salvageParams(params: LanguageModelMiddlewareParams): LanguageModelMiddlewareParams {
  const current = params.maxOutputTokens ?? params.maxTokens ?? 512;
  const capped = Math.min(current, 512);
  return { ...params, tools: undefined, maxOutputTokens: capped, maxTokens: capped };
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
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.ceil(value)
    : undefined;
}

function validEstimatedInputTokens(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.ceil(value)
    : undefined;
}

function hasObservedUsage(usage: Usage): boolean {
  return (
    usage.inputTokens !== undefined ||
    usage.outputTokens !== undefined ||
    usage.cacheReadTokens !== undefined ||
    usage.cacheWriteTokens !== undefined ||
    usage.reasoningTokens !== undefined ||
    usage.actualMicroUsd !== undefined
  );
}

function partialFinalizeAction(
  chunks: number,
  chars: number,
  usage: Usage,
  estimatedInputTokens?: number,
): FinalizeAction {
  if (chunks === 0 && !hasObservedUsage(usage)) {
    return { outcome: "CANCELLED" };
  }
  const partial: Usage = { ...usage };
  const validEstInput = validEstimatedInputTokens(estimatedInputTokens);
  const inputTokens = partial.inputTokens ?? validEstInput;
  if (inputTokens !== undefined) {
    partial.inputTokens = inputTokens;
  }
  partial.outputTokens = partial.outputTokens ?? Math.max(1, Math.ceil(chars / 4));
  return { outcome: "COMPLETED", usage: partial };
}

function wrapStreamedResult(
  lease: LeaseFinalizer,
  streamed: unknown,
  ceiling: number,
  estimatedInputTokens?: number,
): unknown {
  if (isReadable(streamed)) return wrapReadable(lease, streamed, ceiling, estimatedInputTokens);
  if (isAsyncIterable(streamed)) return wrapAsyncParts(lease, streamed, estimatedInputTokens);
  if (typeof streamed === "object" && streamed !== null && "stream" in streamed) {
    const record = streamed as { stream: unknown };
    if (isReadable(record.stream)) {
      return { ...record, stream: wrapReadable(lease, record.stream, ceiling, estimatedInputTokens) };
    }
    if (isAsyncIterable(record.stream)) {
      return { ...record, stream: wrapAsyncParts(lease, record.stream, estimatedInputTokens) };
    }
  }
  void lease.finalize({ outcome: "COMPLETED", usage: {} });
  return streamed;
}

function wrapReadable(
  lease: LeaseFinalizer,
  stream: ReadableStream<unknown>,
  ceiling: number,
  estimatedInputTokens?: number,
): ReadableStream<unknown> {
  const reader = stream.getReader();
  let usage: Usage = {};
  let chunks = 0;
  let chars = 0;
  let settled = false;
  const finish = (action: FinalizeAction): Promise<void> => {
    if (settled) return Promise.resolve();
    settled = true;
    return lease.finalize(action).then(
      () => undefined,
      () => undefined,
    );
  };
  return new ReadableStream(
    {
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            controller.close();
            await finish({ outcome: "COMPLETED", usage });
            return;
          }
          chunks += 1;
          usage = { ...usage, ...usageFromStreamPart(next.value) };
          chars += textLength(next.value);
          const estimated = Math.ceil(chars / 4);
          if (estimated > ceiling) {
            const validEstInput = validEstimatedInputTokens(estimatedInputTokens);
            usage = {
              ...usage,
              ...(usage.inputTokens === undefined && validEstInput !== undefined
                ? { inputTokens: validEstInput }
                : {}),
              outputTokens: estimated,
            };
            await reader.cancel().catch(() => undefined);
            controller.close();
            await finish({ outcome: "COMPLETED", usage });
            return;
          }
          controller.enqueue(next.value);
        } catch (error) {
          await finish(partialFinalizeAction(chunks, chars, usage, estimatedInputTokens));
          controller.error(error);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => undefined);
        await finish(partialFinalizeAction(chunks, chars, usage, estimatedInputTokens));
      },
    },
    { highWaterMark: 0 },
  );
}

async function* wrapAsyncParts(
  lease: LeaseFinalizer,
  source: AsyncIterable<unknown>,
  estimatedInputTokens?: number,
): AsyncGenerator<unknown> {
  let usage: Usage = {};
  let chunks = 0;
  let chars = 0;
  let settled = false;
  const finish = async (action: FinalizeAction): Promise<void> => {
    if (settled) return;
    settled = true;
    await lease.finalize(action);
  };
  try {
    for await (const part of source) {
      chunks += 1;
      usage = { ...usage, ...usageFromStreamPart(part) };
      chars += textLength(part);
      yield part;
    }
    await finish({ outcome: "COMPLETED", usage });
  } catch (error) {
    await finish(partialFinalizeAction(chunks, chars, usage, estimatedInputTokens));
    throw error;
  } finally {
    await finish(partialFinalizeAction(chunks, chars, usage, estimatedInputTokens));
  }
}

function usageFromStreamPart(part: unknown): Usage {
  if (typeof part !== "object" || part === null) return {};
  const record = part as Record<string, unknown>;
  if (record.type === "finish" || record.type === "finish-step") return usageFromModelResult(record);
  if ("usage" in record) return usageFromModelResult(record);
  return {};
}

function textLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (typeof value !== "object" || value === null) return 0;
  const record = value as Record<string, unknown>;
  if (typeof record.text === "string") return record.text.length;
  if (typeof record.textDelta === "string") return record.textDelta.length;
  if (typeof record.delta === "string") return record.delta.length;
  return 0;
}

function isReadable(value: unknown): value is ReadableStream<unknown> {
  return typeof ReadableStream !== "undefined" && value instanceof ReadableStream;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}
