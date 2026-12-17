import { describe, expect, it } from "vitest";
import { appendFingerprint, evaluateLoop, LOOP_WINDOW, loopApplies } from "../src/domain/loop-detector.js";

const A = "a".repeat(16);
const B = "b".repeat(16);

describe("evaluateLoop", () => {
  it("flags A,A,A as IDENTICAL_RETRY on turn 3", () => {
    let recent: string[] = [];
    expect(evaluateLoop(recent, A, 3).detected).toBe(false);
    recent = appendFingerprint(recent, A);
    expect(evaluateLoop(recent, A, 3).detected).toBe(false);
    recent = appendFingerprint(recent, A);
    expect(evaluateLoop(recent, A, 3)).toEqual({ detected: true, pattern: "IDENTICAL_RETRY" });
  });

  it("flags A,B,A,B,A as PING_PONG", () => {
    let recent: string[] = [];
    for (const step of [A, B, A, B]) {
      expect(evaluateLoop(recent, step, 3).detected).toBe(false);
      recent = appendFingerprint(recent, step);
    }
    expect(evaluateLoop(recent, A, 3)).toEqual({ detected: true, pattern: "PING_PONG" });
  });

  it("stays clean below the threshold and bounds the window at 6", () => {
    expect(evaluateLoop([A], A, 3).detected).toBe(false);
    let recent: string[] = [];
    for (let index = 1; index <= 8; index += 1) {
      const fingerprint = index.toString(16).padStart(16, "0");
      expect(evaluateLoop(recent, fingerprint, 3).detected).toBe(false);
      recent = appendFingerprint(recent, fingerprint);
    }
    expect(recent).toHaveLength(LOOP_WINDOW);
    expect(recent[0]).toBe("0000000000000003");
    expect(recent[5]).toBe("0000000000000008");
  });

  it("treats an omitted fingerprint as a no-op", () => {
    expect(loopApplies(undefined)).toBe(false);
    expect(loopApplies("")).toBe(false);
    expect(loopApplies(A)).toBe(true);
  });
});
