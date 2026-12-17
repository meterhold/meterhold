import { describe, expect, it } from "vitest";
import { ReservationLease, type SettlementReceipt } from "../src/lease.js";

const receipt: SettlementReceipt = {
  reservationId: "res_1",
  tenantId: "acme",
  period: "2026-12",
  requestedModel: "flagship",
  approvedModel: "flagship",
  actualMicroUsd: 1,
  settledAt: "2026-12-17T00:00:00.000Z",
};

function lease() {
  const calls: Record<string, unknown>[] = [];
  const gate = new ReservationLease("res_1", "flagship", false, async (body) => {
    calls.push(body);
    return receipt;
  });
  return { gate, calls };
}

describe("ReservationLease", () => {
  it("settles once when dispose follows settle", async () => {
    const { gate, calls } = lease();
    await gate.settle({ outputTokens: 4 });
    await gate[Symbol.asyncDispose]();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.outcome).toBe("COMPLETED");
  });

  it("cancels once when disposed without settle", async () => {
    const { gate, calls } = lease();
    await gate[Symbol.asyncDispose]();
    expect(calls).toEqual([{ reservationId: "res_1", outcome: "CANCELLED" }]);
  });

  it("ignores a second settle", async () => {
    const { gate, calls } = lease();
    await Promise.all([gate.settle({ outputTokens: 1 }), gate.settle({ outputTokens: 9 })]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.outputTokens).toBe(1);
  });

  it("does not double-fire when settle is not awaited before scope exit", async () => {
    const { gate, calls } = lease();
    const pending = gate.settle({ outputTokens: 3 });
    await gate[Symbol.asyncDispose]();
    await pending;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.outcome).toBe("COMPLETED");
  });
});
