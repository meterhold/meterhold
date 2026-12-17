import type { LoopPattern } from "./types.js";

export const LOOP_WINDOW = 6;

export type LoopVerdict =
  | { detected: false }
  | { detected: true; pattern: LoopPattern };

export function loopApplies(stepFingerprint: string | undefined): stepFingerprint is string {
  return typeof stepFingerprint === "string" && stepFingerprint.length > 0;
}

export function evaluateLoop(
  recentFingerprints: readonly string[],
  stepFingerprint: string,
  maxIdenticalStepRepeats: number,
): LoopVerdict {
  const identicalNeed = maxIdenticalStepRepeats - 1;
  if (identicalNeed > 0 && recentFingerprints.length >= identicalNeed) {
    const tail = recentFingerprints.slice(-identicalNeed);
    if (tail.every((fingerprint) => fingerprint === stepFingerprint)) {
      return { detected: true, pattern: "IDENTICAL_RETRY" };
    }
  }
  if (recentFingerprints.length >= 4) {
    const tail = recentFingerprints.slice(-4);
    const first = tail[0];
    const second = tail[1];
    const third = tail[2];
    const fourth = tail[3];
    if (
      first !== undefined &&
      second !== undefined &&
      third !== undefined &&
      fourth !== undefined &&
      first === third &&
      second === fourth &&
      first !== second &&
      stepFingerprint === first
    ) {
      return { detected: true, pattern: "PING_PONG" };
    }
  }
  return { detected: false };
}

export function appendFingerprint(recent: readonly string[], fingerprint: string): string[] {
  return [...recent, fingerprint].slice(-LOOP_WINDOW);
}
