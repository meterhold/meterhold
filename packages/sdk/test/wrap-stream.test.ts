import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as sdkIndex from "../src/index.js";
import { ReservationLease, type FinalizeAction, type Usage } from "../src/lease.js";
import { wrapAsyncIterable, wrapStream, type StreamFinalizer } from "../src/wrap-stream.js";

function trackingLease() {
  const calls: string[] = [];
  const payloads: Record<string, unknown>[] = [];
  const lease = new ReservationLease("res_1", "flagship", false, async (body) => {
    calls.push(String(body.outcome));
    payloads.push(body);
    return {
      reservationId: "res_1",
      tenantId: "acme",
      period: "2026-12",
      requestedModel: "flagship",
      approvedModel: "flagship",
      actualMicroUsd: 0,
      settledAt: "2026-12-17T00:00:00.000Z",
    };
  });
  return { lease, calls, payloads };
}

function spyFinalizer(): { finalizer: StreamFinalizer; actions: FinalizeAction[] } {
  const actions: FinalizeAction[] = [];
  const finalizer: StreamFinalizer = {
    async finalize(action) {
      actions.push(action);
    },
  };
  return { finalizer, actions };
}

describe("wrapStream", () => {
  it("settles once when the async iterable completes", async () => {
    const { lease, calls } = trackingLease();
    async function* source() {
      yield "a";
      yield "b";
    }
    const values: string[] = [];
    for await (const item of wrapAsyncIterable(lease, source())) values.push(item);
    expect(values).toEqual(["a", "b"]);
    expect(calls).toEqual(["COMPLETED"]);
  });

  it("settles partial usage by default when the source throws after >= 1 chunk", async () => {
    const { lease, calls, payloads } = trackingLease();
    async function* source() {
      yield "a";
      throw new Error("boom");
    }
    await expect(async () => {
      for await (const _item of wrapAsyncIterable(lease, source())) {
        // drain
      }
    }).rejects.toThrow("boom");
    expect(calls).toEqual(["COMPLETED"]);
    expect(payloads[0]).toMatchObject({ outcome: "COMPLETED", outputTokens: 1 });
  });

  it("settles partial usage by default when the consumer breaks after >= 1 chunk", async () => {
    const { lease, calls, payloads } = trackingLease();
    async function* source() {
      yield "a";
      yield "b";
    }
    const generator = wrapAsyncIterable(lease, source());
    await generator.next();
    await generator.return(undefined);
    expect(calls).toEqual(["COMPLETED"]);
    expect(payloads[0]).toMatchObject({ outcome: "COMPLETED", outputTokens: 1 });
  });

  it("cancels once when a ReadableStream is cancelled before any chunk is pulled", async () => {
    const { lease, calls } = trackingLease();
    const stream = new ReadableStream<string>({
      start(controller) {
        controller.enqueue("a");
      },
    });
    const wrapped = wrapStream(lease, stream);
    await wrapped.cancel();
    expect(calls).toEqual(["CANCELLED"]);
  });

  it("cancels once when settlePartialOnAbort is explicitly false even after >= 1 chunk", async () => {
    const { lease, calls } = trackingLease();
    async function* source() {
      yield "a";
      yield "b";
    }
    for await (const _item of wrapAsyncIterable(lease, source(), { settlePartialOnAbort: false })) {
      break;
    }
    expect(calls).toEqual(["CANCELLED"]);
  });

  it("cancels once when the abort signal is already aborted", async () => {
    const { lease, calls } = trackingLease();
    async function* source() {
      yield "a";
    }
    const generator = wrapAsyncIterable(lease, source(), { signal: AbortSignal.abort() });
    const first = await generator.next();
    expect(first.done).toBe(true);
    expect(calls).toEqual(["CANCELLED"]);
  });

  it("invokes StreamFinalizer.finalize at most once per wrapper across completion, break, and error", async () => {
    const completed = spyFinalizer();
    async function* okSource() {
      yield "x";
      yield "y";
    }
    for await (const _ of wrapAsyncIterable(completed.finalizer, okSource())) {
      // drain
    }
    expect(completed.actions).toEqual([{ outcome: "COMPLETED", usage: undefined }]);

    const broken = spyFinalizer();
    async function* longSource() {
      yield "x";
      yield "y";
    }
    for await (const _ of wrapAsyncIterable(broken.finalizer, longSource())) {
      break;
    }
    expect(broken.actions).toEqual([{ outcome: "COMPLETED", usage: { outputTokens: 1 } }]);

    const failed = spyFinalizer();
    async function* errSource() {
      yield "x";
      throw new Error("fail");
    }
    await expect(async () => {
      for await (const _ of wrapAsyncIterable(failed.finalizer, errSource())) {
        // drain
      }
    }).rejects.toThrow("fail");
    expect(failed.actions).toEqual([{ outcome: "COMPLETED", usage: { outputTokens: 1 } }]);

    const zeroChunkErr = spyFinalizer();
    async function* preErrSource(): AsyncGenerator<string> {
      throw new Error("fail-before-chunk");
      yield "unreachable";
    }
    await expect(async () => {
      for await (const _ of wrapAsyncIterable(zeroChunkErr.finalizer, preErrSource())) {
        // drain
      }
    }).rejects.toThrow("fail-before-chunk");
    expect(zeroChunkErr.actions).toEqual([{ outcome: "CANCELLED" }]);
  });

  it("accumulates usageExtractor chunks and falls back to estimateChunkOutputChars on normal completion", async () => {
    interface Chunk {
      text?: string;
      usage?: Partial<Usage>;
    }
    const extracted = spyFinalizer();
    async function* providerChunks(): AsyncGenerator<Chunk> {
      yield {
        usage: {
          inputTokens: 120,
          cacheReadTokens: 40,
          cacheWriteTokens: 10,
        },
      };
      yield { text: "hello world!" };
      yield {
        usage: {
          inputTokens: undefined,
          outputTokens: 9,
          reasoningTokens: 3,
        },
      };
    }

    for await (const _ of wrapAsyncIterable(extracted.finalizer, providerChunks(), {
      usage: { inputTokens: 1 },
      usageExtractor: (chunk) => chunk.usage,
      estimateChunkOutputChars: (chunk) => chunk.text?.length ?? 0,
    })) {
      // drain
    }
    expect(extracted.actions).toEqual([
      {
        outcome: "COMPLETED",
        usage: {
          inputTokens: 120,
          outputTokens: 9,
          cacheReadTokens: 40,
          cacheWriteTokens: 10,
          reasoningTokens: 3,
        },
      },
    ]);

    const charEstimated = spyFinalizer();
    async function* textOnlyChunks(): AsyncGenerator<Chunk> {
      yield { text: "12345" };
      yield { text: "6789" };
    }
    for await (const _ of wrapAsyncIterable(charEstimated.finalizer, textOnlyChunks(), {
      usage: { inputTokens: 50 },
      estimateChunkOutputChars: (chunk) => chunk.text?.length ?? 0,
    })) {
      // drain
    }
    expect(charEstimated.actions).toEqual([
      {
        outcome: "COMPLETED",
        usage: {
          inputTokens: 50,
          outputTokens: 3,
        },
      },
    ]);
  });

  it("cancels when settlePartialOnAbort is true and abort or error happens before any chunk is yielded", async () => {
    const preError = spyFinalizer();
    async function* immediateThrow(): AsyncGenerator<string> {
      throw new Error("upstream 502");
      yield "unreachable";
    }
    await expect(async () => {
      for await (const _ of wrapAsyncIterable(preError.finalizer, immediateThrow(), {
        settlePartialOnAbort: true,
        estimatedInputTokens: 300,
      })) {
        // drain
      }
    }).rejects.toThrow("upstream 502");
    expect(preError.actions).toEqual([{ outcome: "CANCELLED" }]);

    const preAbort = spyFinalizer();
    async function* oneChunk() {
      yield "hello";
    }
    const gen = wrapAsyncIterable(preAbort.finalizer, oneChunk(), {
      signal: AbortSignal.abort(),
      settlePartialOnAbort: true,
      estimatedInputTokens: 300,
    });
    expect((await gen.next()).done).toBe(true);
    expect(preAbort.actions).toEqual([{ outcome: "CANCELLED" }]);

    const unpulledStream = spyFinalizer();
    const rs = new ReadableStream<string>({
      start(controller) {
        controller.enqueue("buffered-upstream");
      },
    });
    const wrappedRs = wrapStream(unpulledStream.finalizer, rs, {
      settlePartialOnAbort: true,
      estimatedInputTokens: 300,
    });
    await wrappedRs.cancel();
    expect(unpulledStream.actions).toEqual([{ outcome: "CANCELLED" }]);
  });

  it("settles partial usage on break, cancel, abort, or mid-stream error after >= 1 chunk when settlePartialOnAbort is true", async () => {
    interface DeltaChunk {
      delta?: string;
      usage?: Partial<Usage>;
    }

    // 1. AsyncIterable consumer break after partial chunks with observed cache/input usage
    const breakSpy = spyFinalizer();
    async function* multiChunks(): AsyncGenerator<DeltaChunk> {
      yield { usage: { inputTokens: 210, cacheReadTokens: 64, cacheWriteTokens: 16, reasoningTokens: 5 } };
      yield { delta: "123456789" };
      yield { delta: "never-consumed" };
    }
    let seen = 0;
    for await (const _ of wrapAsyncIterable(breakSpy.finalizer, multiChunks(), {
      settlePartialOnAbort: true,
      estimatedInputTokens: 180,
      usageExtractor: (c) => c.usage,
      estimateChunkOutputChars: (c) => c.delta?.length ?? 0,
    })) {
      seen += 1;
      if (seen === 2) break;
    }
    expect(breakSpy.actions).toEqual([
      {
        outcome: "COMPLETED",
        usage: {
          inputTokens: 210,
          cacheReadTokens: 64,
          cacheWriteTokens: 16,
          reasoningTokens: 5,
          outputTokens: 3,
        },
      },
    ]);

    // 2. AsyncIterable mid-stream error with string chunks and estimatedInputTokens fallback
    const midErrorSpy = spyFinalizer();
    async function* midThrow(): AsyncGenerator<string> {
      yield "abcd";
      yield "ef";
      throw new Error("socket reset");
    }
    await expect(async () => {
      for await (const _ of wrapAsyncIterable(midErrorSpy.finalizer, midThrow(), {
        settlePartialOnAbort: true,
        estimatedInputTokens: 400,
      })) {
        // drain
      }
    }).rejects.toThrow("socket reset");
    expect(midErrorSpy.actions).toEqual([
      {
        outcome: "COMPLETED",
        usage: {
          inputTokens: 400,
          outputTokens: 2,
        },
      },
    ]);

    // 3. ReadableStream consumer cancel after reading 1 chunk (and minimum 1 output token even for 0 chars)
    const streamCancelSpy = spyFinalizer();
    const rs = new ReadableStream<DeltaChunk>({
      start(controller) {
        controller.enqueue({ delta: "" });
        controller.enqueue({ delta: "unused-second-chunk-with-many-chars" });
      },
    });
    const wrapped = wrapStream(streamCancelSpy.finalizer, rs, {
      settlePartialOnAbort: true,
      estimatedInputTokens: 95,
      estimateChunkOutputChars: (c) => c.delta?.length ?? 0,
    });
    const reader = wrapped.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    expect(streamCancelSpy.actions).toEqual([
      {
        outcome: "COMPLETED",
        usage: {
          inputTokens: 95,
          outputTokens: 1,
        },
      },
    ]);

    // 4. ReadableStream mid-stream error and AbortSignal abort after >= 1 chunk
    const streamErrSpy = spyFinalizer();
    let pulls = 0;
    const errStream = new ReadableStream<string>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue("123456789012");
          return;
        }
        throw new Error("mid-stream boom");
      },
    });
    const wrappedErr = wrapStream(streamErrSpy.finalizer, errStream, {
      settlePartialOnAbort: true,
      estimatedInputTokens: 77,
    });
    const errReader = wrappedErr.getReader();
    expect((await errReader.read()).value).toBe("123456789012");
    await expect(errReader.read()).rejects.toThrow("mid-stream boom");
    expect(streamErrSpy.actions).toEqual([
      {
        outcome: "COMPLETED",
        usage: {
          inputTokens: 77,
          outputTokens: 3,
        },
      },
    ]);

    const abortController = new AbortController();
    const streamAbortSpy = spyFinalizer();
    const abortableStream = new ReadableStream<string>({
      start(controller) {
        controller.enqueue("12345");
        controller.enqueue("67890");
      },
    });
    const wrappedAbort = wrapStream(streamAbortSpy.finalizer, abortableStream, {
      signal: abortController.signal,
      settlePartialOnAbort: true,
      estimatedInputTokens: 55,
    });
    const abortReader = wrappedAbort.getReader();
    expect((await abortReader.read()).value).toBe("12345");
    abortController.abort();
    expect((await abortReader.read()).done).toBe(true);
    expect(streamAbortSpy.actions).toEqual([
      {
        outcome: "COMPLETED",
        usage: {
          inputTokens: 55,
          outputTokens: 2,
        },
      },
    ]);
  });

  it("ignores NaN, Infinity, and negative values in estimateChunkOutputChars and estimatedInputTokens", async () => {
    interface WeirdChunk {
      chars: number;
    }

    // 1. Normal completion with NaN/Infinity/-5 chunk char estimates produces 0 delta instead of NaN
    const completedSpy = spyFinalizer();
    async function* weirdChunks(): AsyncGenerator<WeirdChunk> {
      yield { chars: Number.NaN };
      yield { chars: Number.POSITIVE_INFINITY };
      yield { chars: Number.NEGATIVE_INFINITY };
      yield { chars: -12 };
      yield { chars: 8 };
    }
    for await (const _ of wrapAsyncIterable(completedSpy.finalizer, weirdChunks(), {
      usage: { inputTokens: 40 },
      estimateChunkOutputChars: (c) => c.chars,
    })) {
      // drain
    }
    expect(completedSpy.actions).toEqual([
      {
        outcome: "COMPLETED",
        usage: {
          inputTokens: 40,
          outputTokens: 2,
        },
      },
    ]);

    // 2. Partial abort with NaN estimatedInputTokens and NaN estimateChunkOutputChars omits inputTokens and falls back to 1 outputToken
    const nanAbortSpy = spyFinalizer();
    async function* nanStream(): AsyncGenerator<WeirdChunk> {
      yield { chars: Number.NaN };
      yield { chars: 100 };
    }
    for await (const _ of wrapAsyncIterable(nanAbortSpy.finalizer, nanStream(), {
      settlePartialOnAbort: true,
      estimatedInputTokens: Number.NaN,
      estimateChunkOutputChars: (c) => c.chars,
    })) {
      break;
    }
    expect(nanAbortSpy.actions).toEqual([
      {
        outcome: "COMPLETED",
        usage: {
          outputTokens: 1,
        },
      },
    ]);

    // 3. ReadableStream partial cancel with negative/Infinity estimatedInputTokens omits invalid inputTokens
    for (const badEstInput of [-25, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const rsSpy = spyFinalizer();
      const rs = new ReadableStream<WeirdChunk>({
        start(controller) {
          controller.enqueue({ chars: Number.POSITIVE_INFINITY });
          controller.enqueue({ chars: 20 });
        },
      });
      const wrapped = wrapStream(rsSpy.finalizer, rs, {
        settlePartialOnAbort: true,
        estimatedInputTokens: badEstInput,
        estimateChunkOutputChars: (c) => c.chars,
      });
      const reader = wrapped.getReader();
      await reader.read();
      await reader.cancel();
      expect(rsSpy.actions).toEqual([
        {
          outcome: "COMPLETED",
          usage: {
            outputTokens: 1,
          },
        },
      ]);
    }
  });

  it("drops negative usage patches and ceils positive fractional counts in applyUsagePatch", async () => {
    const spy = spyFinalizer();
    async function* chunks(): AsyncGenerator<{ usage?: Partial<Usage> }> {
      yield {
        usage: {
          inputTokens: -10,
          outputTokens: -5,
          cacheReadTokens: -1,
          cacheWriteTokens: -2,
          reasoningTokens: -3,
          actualMicroUsd: -100,
        },
      };
      yield {
        usage: {
          inputTokens: 12.2,
          outputTokens: 4.1,
          cacheReadTokens: 0.5,
          cacheWriteTokens: 2.9,
          reasoningTokens: 1.1,
          actualMicroUsd: 99.3,
        },
      };
      yield {
        usage: {
          inputTokens: -999,
          outputTokens: Number.NaN,
        },
      };
    }

    for await (const _ of wrapAsyncIterable(spy.finalizer, chunks(), {
      usage: { inputTokens: -50, actualMicroUsd: -1 },
      usageExtractor: (c) => c.usage,
    })) {
      // drain
    }
    expect(spy.actions).toEqual([
      {
        outcome: "COMPLETED",
        usage: {
          inputTokens: 13,
          outputTokens: 5,
          cacheReadTokens: 1,
          cacheWriteTokens: 3,
          reasoningTokens: 2,
          actualMicroUsd: 100,
        },
      },
    ]);
  });

  it("re-exports standalone DEFAULT_RATE_CARD and RATE_CARD_AS_OF matching spec/default-rate-card.json", () => {
    const spec = JSON.parse(
      readFileSync(new URL("../../../spec/default-rate-card.json", import.meta.url), "utf8"),
    ) as { asOf: string; models: Record<string, unknown> };
    const exportsRecord = sdkIndex as Record<string, unknown>;
    expect(exportsRecord.RATE_CARD_AS_OF).toBe(spec.asOf);
    expect(exportsRecord.DEFAULT_RATE_CARD).toEqual(spec.models);
  });
});
