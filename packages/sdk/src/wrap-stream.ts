import type { FinalizeAction, Usage } from "./lease.js";

export interface StreamFinalizer {
  finalize(action: FinalizeAction): Promise<unknown>;
}

export interface WrapStreamOptions<T = unknown> {
  signal?: AbortSignal;
  usage?: Usage;
  settlePartialOnAbort?: boolean;
  estimatedInputTokens?: number;
  usageExtractor?: (chunk: T) => Partial<Usage> | undefined;
  estimateChunkOutputChars?: (chunk: T) => number;
}

function nonNegativeCeil(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.ceil(value);
}

function applyUsagePatch(target: Usage, patch: Partial<Usage> | undefined): boolean {
  if (!patch) return false;
  let touched = false;
  const inputTokens = nonNegativeCeil(patch.inputTokens);
  if (inputTokens !== undefined) {
    target.inputTokens = inputTokens;
    touched = true;
  }
  const outputTokens = nonNegativeCeil(patch.outputTokens);
  if (outputTokens !== undefined) {
    target.outputTokens = outputTokens;
    touched = true;
  }
  const cacheReadTokens = nonNegativeCeil(patch.cacheReadTokens);
  if (cacheReadTokens !== undefined) {
    target.cacheReadTokens = cacheReadTokens;
    touched = true;
  }
  const cacheWriteTokens = nonNegativeCeil(patch.cacheWriteTokens);
  if (cacheWriteTokens !== undefined) {
    target.cacheWriteTokens = cacheWriteTokens;
    touched = true;
  }
  const reasoningTokens = nonNegativeCeil(patch.reasoningTokens);
  if (reasoningTokens !== undefined) {
    target.reasoningTokens = reasoningTokens;
    touched = true;
  }
  const actualMicroUsd = nonNegativeCeil(patch.actualMicroUsd);
  if (actualMicroUsd !== undefined) {
    target.actualMicroUsd = actualMicroUsd;
    touched = true;
  }
  return touched;
}

function createStreamTracker<T>(lease: StreamFinalizer, options: WrapStreamOptions<T>) {
  let finalized = false;
  let yieldedChunks = 0;
  let chars = 0;
  const mergedUsage: Usage = {};

  const finalizeOnce = async (action: FinalizeAction): Promise<void> => {
    if (finalized) return;
    finalized = true;
    await lease.finalize(action);
  };

  const recordChunk = (chunk: T): void => {
    if (options.usageExtractor) {
      applyUsagePatch(mergedUsage, options.usageExtractor(chunk));
    }
    if (options.estimateChunkOutputChars) {
      const estimatedChars = options.estimateChunkOutputChars(chunk);
      if (typeof estimatedChars === "number" && Number.isFinite(estimatedChars) && estimatedChars > 0) {
        chars += estimatedChars;
      }
    } else if (typeof chunk === "string") {
      chars += chunk.length;
    }
    yieldedChunks += 1;
  };

  const finalizeCompleted = async (): Promise<void> => {
    const combined: Usage = {};
    const hasBase = applyUsagePatch(combined, options.usage);
    const hasMerged = applyUsagePatch(combined, mergedUsage);
    if (options.estimateChunkOutputChars && combined.outputTokens === undefined) {
      combined.outputTokens = Math.ceil(chars / 4);
      await finalizeOnce({ outcome: "COMPLETED", usage: combined });
      return;
    }
    const usage = hasBase || hasMerged ? combined : undefined;
    await finalizeOnce({ outcome: "COMPLETED", usage });
  };

  const finalizeAbortOrError = async (): Promise<void> => {
    if (options.settlePartialOnAbort === false || yieldedChunks === 0) {
      await finalizeOnce({ outcome: "CANCELLED" });
      return;
    }
    const partialUsage: Usage = {};
    applyUsagePatch(partialUsage, options.usage);
    applyUsagePatch(partialUsage, mergedUsage);
    const validEstimatedInput = nonNegativeCeil(options.estimatedInputTokens);
    const inputTokens = partialUsage.inputTokens ?? validEstimatedInput;
    if (inputTokens !== undefined) {
      partialUsage.inputTokens = inputTokens;
    }
    partialUsage.outputTokens =
      partialUsage.outputTokens ?? Math.max(1, Math.ceil(chars / 4));
    await finalizeOnce({ outcome: "COMPLETED", usage: partialUsage });
  };

  return {
    recordChunk,
    finalizeCompleted,
    finalizeAbortOrError,
  };
}

export async function* wrapAsyncIterable<T>(
  lease: StreamFinalizer,
  source: AsyncIterable<T>,
  options: WrapStreamOptions<T> = {},
): AsyncGenerator<T> {
  const tracker = createStreamTracker(lease, options);
  try {
    if (options.signal?.aborted) {
      await tracker.finalizeAbortOrError();
      return;
    }
    for await (const item of source) {
      if (options.signal?.aborted) {
        await tracker.finalizeAbortOrError();
        return;
      }
      tracker.recordChunk(item);
      yield item;
    }
    await tracker.finalizeCompleted();
  } catch (error) {
    await tracker.finalizeAbortOrError();
    throw error;
  } finally {
    await tracker.finalizeAbortOrError();
  }
}

export function wrapStream<T>(
  lease: StreamFinalizer,
  stream: ReadableStream<T>,
  options: WrapStreamOptions<T> = {},
): ReadableStream<T> {
  const reader = stream.getReader();
  const tracker = createStreamTracker(lease, options);
  return new ReadableStream<T>(
    {
      async pull(controller) {
        try {
          if (options.signal?.aborted) {
            await tracker.finalizeAbortOrError();
            await reader.cancel().catch(() => undefined);
            controller.close();
            return;
          }
          const next = await reader.read();
          if (next.done) {
            await tracker.finalizeCompleted();
            controller.close();
            return;
          }
          if (options.signal?.aborted) {
            await tracker.finalizeAbortOrError();
            await reader.cancel().catch(() => undefined);
            controller.close();
            return;
          }
          tracker.recordChunk(next.value);
          controller.enqueue(next.value);
        } catch (error) {
          await tracker.finalizeAbortOrError();
          controller.error(error);
        }
      },
      async cancel(reason) {
        await tracker.finalizeAbortOrError();
        await reader.cancel(reason).catch(() => undefined);
      },
    },
    { highWaterMark: 0 },
  );
}
