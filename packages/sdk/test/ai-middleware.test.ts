import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { meterholdMiddleware } from "../src/ai/index.js";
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

  it("cancels the lease when a ReadableStream consumer cancels", async () => {
    const { client, calls } = clientWith(async (input) => {
      if (String(input).endsWith("/v1/settle")) return jsonResponse(200, { receipt });
      return jsonResponse(200, reserveOk);
    });
    const middleware = meterholdMiddleware(client);
    const streamed = await middleware.wrapStream?.({
      doStream: async () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-delta", textDelta: "partial" });
          },
        }),
      params: { providerOptions: { meterhold: { tenantId: "acme", model: "flagship" } } },
    });
    const reader = (streamed as ReadableStream<unknown>).getReader();
    await reader.read();
    await reader.cancel();
    expect(calls.filter((call) => call.url.endsWith("/v1/settle"))[0]?.body).toMatchObject({ outcome: "CANCELLED" });
  });

  it("cancels when an async stream stops early", async () => {
    const { client, calls } = clientWith(async (input) => {
      if (String(input).endsWith("/v1/settle")) return jsonResponse(200, { receipt });
      return jsonResponse(200, reserveOk);
    });
    const middleware = meterholdMiddleware(client);
    const streamed = await middleware.wrapStream?.({
      doStream: async () => ({
        stream: (async function* () {
          yield { type: "text-delta", textDelta: "a" };
          yield { type: "text-delta", textDelta: "b" };
        })(),
      }),
      params: { providerOptions: { meterhold: { tenantId: "acme", model: "flagship" } } },
    });
    for await (const _part of (streamed as { stream: AsyncIterable<unknown> }).stream) {
      break;
    }
    expect(calls.filter((call) => call.url.endsWith("/v1/settle"))[0]?.body).toMatchObject({ outcome: "CANCELLED" });
  });
});
