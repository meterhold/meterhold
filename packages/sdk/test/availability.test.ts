import { describe, expect, it } from "vitest";
import { SpendGateUnavailableError } from "../src/errors.js";
import { clientWith } from "./support.js";

const request = { tenantId: "acme", model: "flagship", maxOutputTokens: 16 };

describe("availability policy", () => {
  it("fails closed on timeout", async () => {
    const { client } = clientWith(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        }),
      { timeoutMs: 20, onUnavailable: "fail-closed" },
    );
    await expect(client.withCap(request, async () => ({ output: "x" }))).rejects.toBeInstanceOf(
      SpendGateUnavailableError,
    );
  });

  it("fails open by calling the function on the requested model", async () => {
    const { client } = clientWith(async () => {
      throw new Error("offline");
    }, { onUnavailable: "fail-open" });
    const result = await client.withCap(request, async (view) => {
      expect(view.approvedModel).toBe("flagship");
      expect(view.downgraded).toBe(false);
      expect(view.lease.downgraded).toBe(false);
      return { output: "passed" };
    });
    expect(result.output).toBe("passed");
  });

  it("downgrades to fallbackModel and reports degradation", async () => {
    const seen: string[] = [];
    const { client } = clientWith(async () => {
      throw new Error("offline");
    }, {
      onUnavailable: { fallbackModel: "cheap" },
      onDegraded: () => seen.push("degraded"),
    });
    const result = await client.withCap(request, async (view) => {
      expect(view.approvedModel).toBe("cheap");
      expect(view.downgraded).toBe(true);
      return { output: "fallback" };
    });
    expect(result.output).toBe("fallback");
    expect(seen).toEqual(["degraded"]);
  });

  it("treats a non-JSON 4xx body as a denial", async () => {
    const { client } = clientWith(async () => new Response("<html>nope</html>", { status: 429 }));
    await expect(client.reserve(request)).rejects.toMatchObject({ name: "SpendGateDeniedError", status: 429 });
  });
});
