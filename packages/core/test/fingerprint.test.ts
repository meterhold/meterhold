import { describe, expect, it } from "vitest";
import {
  canonicalFingerprintPayload,
  idempotencyMaterial,
  requestFingerprint,
  reservationIdFor,
  sha256Hex,
} from "../src/domain/fingerprint.js";

const raw = {
  tenantId: "acme",
  model: "claude-sonnet-4-5",
  maxOutputTokens: 128,
  estimatedInputTokens: 10,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  maxIdenticalStepRepeats: 3,
};

describe("fingerprints", () => {
  it("matches the SHA-256 test vectors without node:crypto", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("hashes raw inputs stably and ignores period and approved model", () => {
    expect(requestFingerprint(raw)).toBe(requestFingerprint({ ...raw }));
    expect(requestFingerprint({ ...raw, model: "other-model" })).not.toBe(requestFingerprint(raw));
    const keys = Object.keys(canonicalFingerprintPayload(raw));
    expect(keys).not.toContain("period");
    expect(keys).not.toContain("approvedModel");
    expect(keys).not.toContain("estMicroUsd");
  });

  it("derives reservationId from tenant and idempotency key only", () => {
    expect(idempotencyMaterial("acme", "key-1")).toBe("acme:key-1");
    expect(idempotencyMaterial("acme", "key-1")).not.toContain("2026-12");
    expect(reservationIdFor("acme", "key-1")).toBe(reservationIdFor("acme", "key-1"));
    expect(reservationIdFor("acme", "key-1")).not.toBe(reservationIdFor("acme", "key-2"));
    expect(reservationIdFor("acme", "key-1").startsWith("res_")).toBe(true);
  });
});
