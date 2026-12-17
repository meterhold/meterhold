import type { FinalizeAction, Usage } from "./lease.js";

export interface StreamFinalizer {
  finalize(action: FinalizeAction): Promise<unknown>;
}

export interface WrapStreamOptions {
  signal?: AbortSignal;
  usage?: Usage;
}

export async function* wrapAsyncIterable<T>(
  lease: StreamFinalizer,
  source: AsyncIterable<T>,
  options: WrapStreamOptions = {},
): AsyncGenerator<T> {
  try {
    for await (const item of source) {
      if (options.signal?.aborted) {
        await lease.finalize({ outcome: "CANCELLED" });
        return;
      }
      yield item;
    }
    await lease.finalize({ outcome: "COMPLETED", usage: options.usage });
  } catch (error) {
    await lease.finalize({ outcome: "CANCELLED" });
    throw error;
  } finally {
    await lease.finalize({ outcome: "CANCELLED" });
  }
}

export function wrapStream<T>(
  lease: StreamFinalizer,
  stream: ReadableStream<T>,
  options: WrapStreamOptions = {},
): ReadableStream<T> {
  const reader = stream.getReader();
  return new ReadableStream<T>({
    async pull(controller) {
      try {
        if (options.signal?.aborted) {
          await lease.finalize({ outcome: "CANCELLED" });
          controller.close();
          return;
        }
        const next = await reader.read();
        if (next.done) {
          await lease.finalize({ outcome: "COMPLETED", usage: options.usage });
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        await lease.finalize({ outcome: "CANCELLED" });
        controller.error(error);
      }
    },
    async cancel() {
      await lease.finalize({ outcome: "CANCELLED" });
      await reader.cancel().catch(() => undefined);
    },
  });
}
