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
      doGenerate: async () => ({ text: "ok" }),
      params: { providerOptions: { spendgate: { tenantId: "acme", model: "flagship", runId: "run-9" } } },
    });
    expect(generated).toEqual({ text: "ok" });
    expect(calls[0]?.body).toMatchObject({ tenantId: "acme", model: "flagship", runId: "run-9" });
    const source = readFileSync(new URL("../src/ai/middleware.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from ["']ai["']/);
  });
});
