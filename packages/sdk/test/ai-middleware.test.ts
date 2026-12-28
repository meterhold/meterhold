import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { meterholdMiddleware } from "../src/ai/index.js";
import { MeterHoldDeniedError } from "../src/errors.js";
import { withMeterHoldContext } from "../src/node/index.js";
import { clientWith, jsonResponse, receipt, reserveOk } from "./support.js";

describe("@meterhold/sdk/ai", () => {
  it("wraps generate and stream from providerOptions.meterhold without importing ai", async () => {
    const { client, calls } = clientWith(async (input) => {
      if (String(input).endsWith("/v1/settle")) return jsonResponse(200, { receipt });
      return jsonResponse(200, reserveOk);
    });
    const middleware = meterholdMiddleware(client);
    expect(typeof middleware.wrapGenerate).toBe("function");
    expect(typeof middleware.wrapStream).toBe("function");
    const generated = await middleware.wrapGenerate?.({
      doGenerate: async () => ({
        text: "ok",
        usage: { inputTokens: 11, outputTokens: 7, cachedInputTokens: 3 },
      }),
      params: { providerOptions: { meterhold: { tenantId: "acme", model: "flagship", runId: "run-9" } } },
    });
    expect(generated).toEqual({
      text: "ok",
      usage: { inputTokens: 11, outputTokens: 7, cachedInputTokens: 3 },
    });
    expect(calls[0]?.body).toMatchObject({ tenantId: "acme", model: "flagship", runId: "run-9" });
    const settle = calls.find((call) => call.url.endsWith("/v1/settle"));
    expect(settle?.body).toMatchObject({
      outcome: "COMPLETED",
      inputTokens: 11,
      outputTokens: 7,
      cacheReadTokens: 3,
    });

    const streamCallsBefore = calls.length;
    const streamed = await middleware.wrapStream?.({
      doStream: async () => ({
        stream: (async function* () {
          yield { type: "text-delta", textDelta: "hi" };
          yield { type: "finish", usage: { inputTokens: 2, outputTokens: 1 } };
        })(),
      }),
      params: { providerOptions: { meterhold: { tenantId: "acme", model: "flagship" } } },
    });
    const parts: unknown[] = [];
    for await (const part of (streamed as { stream: AsyncIterable<unknown> }).stream) parts.push(part);
    expect(parts).toHaveLength(2);
    const streamSettle = calls.slice(streamCallsBefore).find((call) => call.url.endsWith("/v1/settle"));
    expect(streamSettle?.body).toMatchObject({ outcome: "COMPLETED", inputTokens: 2, outputTokens: 1 });

    const source = readFileSync(new URL("../src/ai/middleware.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from ["']ai["']/);
  });

  it("settles a real ReadableStream and redirects salvage turns onto the approved model", async () => {
    const seen: unknown[] = [];
    let reserves = 0;
    const { client, calls } = clientWith(async (input) => {
      if (String(input).endsWith("/v1/settle")) return jsonResponse(200, { receipt });
      reserves += 1;
      if (reserves === 1) return jsonResponse(429, { error: "LOOP_DETECTED", suggestedRescueModel: "cheap" });
      return jsonResponse(200, { ...reserveOk, approvedModel: "cheap", downgraded: true, estMicroUsd: 3 });
    });
    const middleware = meterholdMiddleware(
      client,
      {},
      {
        models: {
          cheap: {
            async doGenerate() {
              throw new Error("generate should not run");
            },
            async doStream({ params }) {
              seen.push(params.tools);
              seen.push(params.maxOutputTokens);
              return {
                stream: new ReadableStream({
                  start(controller) {
                    controller.enqueue({ type: "text-delta", textDelta: "ok" });
                    controller.enqueue({ type: "finish", usage: { inputTokens: 4, outputTokens: 2 } });
                    controller.close();
                  },
                }),
              };
            },
          },
        },
      },
    );
    const streamed = await middleware.wrapStream?.({
      doStream: async () => {
        throw new Error("flagship stream should not run");
      },
      params: {
        tools: [{ name: "crm.upsert" }],
        maxOutputTokens: 4096,
        providerOptions: {
          meterhold: {
            tenantId: "acme",
            model: "flagship",
            onLoopOrRunCap: "salvage-final-answer",
            runId: "run-1",
            runHardCapMicroUsd: 100,
          },
        },
      },
    });
    const stream = (streamed as { stream: ReadableStream<unknown> }).stream;
    expect(stream).toBeInstanceOf(ReadableStream);
    expect(typeof stream.getReader).toBe("function");
    expect(typeof stream.pipeThrough).toBe("function");
    const reader = stream.getReader();
    const parts: unknown[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      parts.push(next.value);
    }
    expect(parts).toHaveLength(2);
    expect(seen).toEqual([undefined, 512]);
    const settle = calls.filter((call) => call.url.endsWith("/v1/settle"));
    expect(settle).toHaveLength(1);
    expect(settle[0]?.body).toMatchObject({ outcome: "COMPLETED", inputTokens: 4, outputTokens: 2 });
    const reserveCalls = calls.filter((call) => call.url.endsWith("/v1/reserve"));
    expect(reserveCalls[1]?.body.runId).toBeUndefined();
  });

  it("settles partial usage when a ReadableStream consumer cancels after >= 1 chunk, and cancels on zero-chunk cancel/error", async () => {
    const { client, calls } = clientWith(async (input) => {
      if (String(input).endsWith("/v1/settle")) return jsonResponse(200, { receipt });
      return jsonResponse(200, reserveOk);
    });
    const middleware = meterholdMiddleware(client);

    // 1. Partial read (1 textDelta chunk of 7 chars => ceil(7/4) = 2 outputTokens) then cancel => COMPLETED
    const streamed = await middleware.wrapStream?.({
      doStream: async () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-delta", textDelta: "partial" });
            controller.enqueue({ type: "text-delta", textDelta: "never-read" });
          },
        }),
      params: {
        providerOptions: {
          meterhold: { tenantId: "acme", model: "flagship", estimatedInputTokens: 120 },
        },
      },
    });
    const reader = (streamed as ReadableStream<unknown>).getReader();
    await reader.read();
    await reader.cancel();
    expect(calls.filter((call) => call.url.endsWith("/v1/settle"))[0]?.body).toMatchObject({
      outcome: "COMPLETED",
      inputTokens: 120,
      outputTokens: 2,
    });

    // 2. Cancel before any chunk is read => CANCELLED
    const beforeZero = calls.length;
    const unpulled = await middleware.wrapStream?.({
      doStream: async () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-delta", textDelta: "buffered" });
          },
        }),
      params: {
        providerOptions: {
          meterhold: { tenantId: "acme", model: "flagship", estimatedInputTokens: 120 },
        },
      },
    });
    await (unpulled as ReadableStream<unknown>).cancel();
    expect(calls.slice(beforeZero).filter((call) => call.url.endsWith("/v1/settle"))[0]?.body).toMatchObject({
      outcome: "CANCELLED",
    });

    // 3. Error before any chunk is pulled => CANCELLED
    const beforeErr = calls.length;
    const errStream = await middleware.wrapStream?.({
      doStream: async () =>
        new ReadableStream({
          pull() {
            throw new Error("upstream 502");
          },
        }),
      params: {
        providerOptions: {
          meterhold: { tenantId: "acme", model: "flagship", estimatedInputTokens: 120 },
        },
      },
    });
    await expect((errStream as ReadableStream<unknown>).getReader().read()).rejects.toThrow("upstream 502");
    expect(calls.slice(beforeErr).filter((call) => call.url.endsWith("/v1/settle"))[0]?.body).toMatchObject({
      outcome: "CANCELLED",
    });
  });

  it("settles partial usage when an async stream stops or throws after >= 1 chunk, and cancels on zero-chunk abort/error", async () => {
    const { client, calls } = clientWith(async (input) => {
      if (String(input).endsWith("/v1/settle")) return jsonResponse(200, { receipt });
      return jsonResponse(200, reserveOk);
    });
    const middleware = meterholdMiddleware(client);

    // 1. Consumer breaks after 1 textDelta chunk => COMPLETED with partial usage
    const streamed = await middleware.wrapStream?.({
      doStream: async () => ({
        stream: (async function* () {
          yield { type: "text-delta", textDelta: "12345" };
          yield { type: "text-delta", textDelta: "b" };
        })(),
      }),
      params: {
        providerOptions: {
          meterhold: { tenantId: "acme", model: "flagship", estimatedInputTokens: 85 },
        },
      },
    });
    for await (const _part of (streamed as { stream: AsyncIterable<unknown> }).stream) {
      break;
    }
    expect(calls.filter((call) => call.url.endsWith("/v1/settle"))[0]?.body).toMatchObject({
      outcome: "COMPLETED",
      inputTokens: 85,
      outputTokens: 2,
    });

    // 2. Mid-stream error after 1 chunk => COMPLETED with partial usage
    const beforeMidErr = calls.length;
    const midErrStreamed = await middleware.wrapStream?.({
      doStream: async () => ({
        stream: (async function* () {
          yield { type: "text-delta", textDelta: "abcd" };
          throw new Error("socket reset");
        })(),
      }),
      params: {
        providerOptions: {
          meterhold: { tenantId: "acme", model: "flagship", estimatedInputTokens: 40 },
        },
      },
    });
    await expect(async () => {
      for await (const _part of (midErrStreamed as { stream: AsyncIterable<unknown> }).stream) {
        // drain
      }
    }).rejects.toThrow("socket reset");
    expect(calls.slice(beforeMidErr).filter((call) => call.url.endsWith("/v1/settle"))[0]?.body).toMatchObject({
      outcome: "COMPLETED",
      inputTokens: 40,
      outputTokens: 1,
    });

    // 3. Error before any chunk is yielded => CANCELLED
    const beforeZeroErr = calls.length;
    const zeroErrStreamed = await middleware.wrapStream?.({
      doStream: async () => ({
        stream: (async function* () {
          throw new Error("pre-chunk boom");
          yield { type: "text-delta", textDelta: "never" };
        })(),
      }),
      params: {
        providerOptions: {
          meterhold: { tenantId: "acme", model: "flagship", estimatedInputTokens: 40 },
        },
      },
    });
    await expect(async () => {
      for await (const _part of (zeroErrStreamed as { stream: AsyncIterable<unknown> }).stream) {
        // drain
      }
    }).rejects.toThrow("pre-chunk boom");
    expect(calls.slice(beforeZeroErr).filter((call) => call.url.endsWith("/v1/settle"))[0]?.body).toMatchObject({
      outcome: "CANCELLED",
    });

    // 4. Drops negative usage fields and ceils fractional positive fields
    const beforeNorm = calls.length;
    await middleware.wrapGenerate?.({
      doGenerate: async () => ({
        text: "ok",
        usage: { inputTokens: -10, outputTokens: 3.2, cachedInputTokens: -1 },
      }),
      params: { providerOptions: { meterhold: { tenantId: "acme", model: "flagship" } } },
    });
    const normSettle = calls.slice(beforeNorm).find((call) => call.url.endsWith("/v1/settle"))?.body;
    expect(normSettle).toMatchObject({ outcome: "COMPLETED", outputTokens: 4 });
    expect(normSettle?.inputTokens).toBeUndefined();
    expect(normSettle?.cacheReadTokens).toBeUndefined();
  });

  it("hydrates omitted tenantId from active @meterhold/sdk/node context and fails closed with VALIDATION_ERROR when no tenantId is bound", async () => {
    const { client, calls } = clientWith(async (input) => {
      if (String(input).endsWith("/v1/settle")) return jsonResponse(200, { receipt });
      return jsonResponse(200, reserveOk);
    });
    const middleware = meterholdMiddleware(client, { model: "flagship", maxOutputTokens: 256 });

    // Outside context: omitted tenantId fails closed with 400 VALIDATION_ERROR before fetch or model execution
    let invokedOutside = false;
    await expect(
      middleware.wrapGenerate?.({
        doGenerate: async () => {
          invokedOutside = true;
          return { text: "never" };
        },
        params: {},
      }),
    ).rejects.toMatchObject({
      name: "MeterHoldDeniedError",
      code: "VALIDATION_ERROR",
      status: 400,
      body: { error: "VALIDATION_ERROR", message: "tenantId is required" },
    });
    expect(invokedOutside).toBe(false);
    expect(calls).toHaveLength(0);

    await expect(
      middleware.wrapStream?.({
        doStream: async () => ({
          stream: (async function* () {
            yield { type: "text-delta", textDelta: "never" };
          })(),
        }),
        params: {},
      }),
    ).rejects.toBeInstanceOf(MeterHoldDeniedError);
    expect(calls).toHaveLength(0);

    // Inside @meterhold/sdk/node context: hydrates tenantId, costCategory, rootRunId, maxRootRunMicroUsd
    await withMeterHoldContext(
      {
        tenantId: "acme",
        costCategory: "COGS",
        rootRunId: "root-ai-ctx",
        maxRootRunMicroUsd: 150_000,
      },
      async () => {
        const out = await middleware.wrapGenerate?.({
          doGenerate: async () => ({
            text: "ambient-ok",
            usage: { inputTokens: 20, outputTokens: 10 },
          }),
          params: {},
        });
        expect(out).toEqual({
          text: "ambient-ok",
          usage: { inputTokens: 20, outputTokens: 10 },
        });
        expect(calls[0]?.body).toMatchObject({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 256,
          costCategory: "COGS",
          rootRunId: "root-ai-ctx",
          maxRootRunMicroUsd: 150_000,
        });

        // Conflicting per-call providerOptions.meterhold.tenantId fails closed
        await expect(
          middleware.wrapGenerate?.({
            doGenerate: async () => ({ text: "conflict" }),
            params: { providerOptions: { meterhold: { tenantId: "intruder", model: "flagship" } } },
          }),
        ).rejects.toMatchObject({
          name: "MeterHoldDeniedError",
          code: "VALIDATION_ERROR",
          status: 400,
          body: {
            error: "VALIDATION_ERROR",
            message: "tenantId conflicts with active MeterHold context",
          },
        });
      },
    );
  });
});
