import { describe, expect, it } from "vitest";
import { SpendGateClient, type SpendGateTransport } from "../src/client.js";
import { SpendGateDeniedError, SpendGateUnavailableError } from "../src/errors.js";
import { reserveOk, receipt } from "./support.js";

describe("in-process transport", () => {
  it("does not call fetch when a transport is configured", async () => {
    let fetches = 0;
    const transport: SpendGateTransport = {
      async reserve() {
        return { ok: true, value: reserveOk };
      },
      async settle() {
        return { ok: true, value: receipt };
      },
    };
    const client = new SpendGateClient({
      transport,
      fetchImpl: async () => {
        fetches += 1;
        return new Response("{}", { status: 500 });
      },
    });
    const reserved = await client.reserve({ tenantId: "acme", model: "flagship" });
    expect(reserved.reservationId).toBe("res_1");
    const settled = await client.settle({ reservationId: "res_1" });
    expect(settled.actualMicroUsd).toBe(4);
    expect(fetches).toBe(0);
  });

  it("turns a transport deny into SpendGateDeniedError", async () => {
    const client = new SpendGateClient({
      transport: {
        async reserve() {
          return { ok: false, code: "BUDGET_EXCEEDED", status: 429, body: { error: "BUDGET_EXCEEDED" } };
        },
        async settle() {
          return { ok: true, value: receipt };
        },
      },
    });
    await expect(client.reserve({ tenantId: "acme", model: "flagship" })).rejects.toBeInstanceOf(SpendGateDeniedError);
  });

  it("times out a hung transport", async () => {
    const client = new SpendGateClient({
      timeoutMs: 20,
      transport: {
        reserve: () => new Promise(() => undefined),
        async settle() {
          return { ok: true, value: receipt };
        },
      },
    });
    await expect(client.reserve({ tenantId: "acme", model: "flagship" })).rejects.toBeInstanceOf(
      SpendGateUnavailableError,
    );
  });
});
