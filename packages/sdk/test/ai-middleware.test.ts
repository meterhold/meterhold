import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { spendgateMiddleware } from "../src/ai/index.js";
import { clientWith, jsonResponse, receipt, reserveOk } from "./support.js";

describe("@spendgate/sdk/ai", () => {
  it("wraps generate and stream from providerOptions.spendgate without importing ai", async () => {
    const { client, calls } = clientWith(async (input) => {
      if (String(input).endsWith("/v1/settle")) return jsonResponse(200, { receipt });
      return jsonResponse(200, reserveOk);
    });
    const middleware = spendgateMiddleware(client);
    expect(typeof middleware.wrapGenerate).toBe("function");
    expect(typeof middleware.wrapStream).toBe("function");
    const generated = await middleware.wrapGenerate?.({
      doGenerate: async () => ({
        text: "ok",
        usage: { inputTokens: 11, outputTokens: 7, cachedInputTokens: 3 },
      }),
      params: { providerOptions: { spendgate: { tenantId: "acme", model: "flagship", runId: "run-9" } } },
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
      params: { providerOptions: { spendgate: { tenantId: "acme", model: "flagship" } } },
    });
    const parts: unknown[] = [];
    for await (const part of (streamed as { stream: AsyncIterable<unknown> }).stream) parts.push(part);
    expect(parts).toHaveLength(2);
    const streamSettle = calls.slice(streamCallsBefore).find((call) => call.url.endsWith("/v1/settle"));
    expect(streamSettle?.body).toMatchObject({ outcome: "COMPLETED", inputTokens: 2, outputTokens: 1 });

    const source = readFileSync(new URL("../src/ai/middleware.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from ["']ai["']/);
  });
});
