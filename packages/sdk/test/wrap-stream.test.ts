import { describe, expect, it } from "vitest";
import { ReservationLease } from "../src/lease.js";
import { wrapAsyncIterable, wrapStream } from "../src/wrap-stream.js";

function trackingLease() {
  const calls: string[] = [];
  const lease = new ReservationLease("res_1", "flagship", false, async (body) => {
    calls.push(String(body.outcome));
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
  return { lease, calls };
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

  it("cancels once when the source throws", async () => {
    const { lease, calls } = trackingLease();
    async function* source() {
      yield "a";
      throw new Error("boom");
    }
    await expect(async () => {
      for await (const _item of wrapAsyncIterable(lease, source())) {
        // drain
      }
    }).rejects.toThrow("boom");
    expect(calls).toEqual(["CANCELLED"]);
  });

  it("cancels once when the consumer breaks", async () => {
    const { lease, calls } = trackingLease();
    async function* source() {
      yield "a";
      yield "b";
    }
    const generator = wrapAsyncIterable(lease, source());
    await generator.next();
    await generator.return(undefined);
    expect(calls).toEqual(["CANCELLED"]);
  });

  it("cancels once when a ReadableStream is cancelled", async () => {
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
});
