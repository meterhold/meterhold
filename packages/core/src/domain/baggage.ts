export interface MeterHoldBaggageValues {
  tenantId?: string;
  rootRunId?: string;
  maxRootRunMicroUsd?: number;
}

export type StrictBaggageParseResult =
  | { ok: true; baggage: MeterHoldBaggageValues }
  | { ok: false; issue: string };

export type ResolveReserveBaggageResult =
  | { ok: true; body: unknown }
  | { ok: false; issue: string };

export function parseMeterHoldBaggageStrict(headerValue: string | undefined): StrictBaggageParseResult {
  const baggage: MeterHoldBaggageValues = {};
  if (headerValue === undefined || headerValue.trim().length === 0) {
    return { ok: true, baggage };
  }
  for (const rawMember of headerValue.split(",")) {
    const trimmed = rawMember.trim();
    if (trimmed.length === 0) continue;
    const semiIndex = trimmed.indexOf(";");
    const pair = (semiIndex === -1 ? trimmed : trimmed.slice(0, semiIndex)).trim();
    const eqIndex = pair.indexOf("=");
    if (eqIndex <= 0) {
      if (pair.startsWith("meterhold-")) {
        return { ok: false, issue: `invalid baggage member: ${pair}` };
      }
      continue;
    }
    const key = pair.slice(0, eqIndex).trim();
    const rawValue = pair.slice(eqIndex + 1).trim();
    if (!key.startsWith("meterhold-")) continue;

    let value: string;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      return { ok: false, issue: `invalid URI encoding in baggage key ${key}` };
    }

    if (key === "meterhold-tenant") {
      if (value.trim().length === 0) {
        return { ok: false, issue: "baggage meterhold-tenant must not be empty" };
      }
      if (baggage.tenantId !== undefined && baggage.tenantId !== value) {
        return { ok: false, issue: "conflicting duplicate meterhold-tenant in baggage" };
      }
      baggage.tenantId = value;
    } else if (key === "meterhold-root-run") {
      if (value.trim().length === 0) {
        return { ok: false, issue: "baggage meterhold-root-run must not be empty" };
      }
      if (baggage.rootRunId !== undefined && baggage.rootRunId !== value) {
        return { ok: false, issue: "conflicting duplicate meterhold-root-run in baggage" };
      }
      baggage.rootRunId = value;
    } else if (key === "meterhold-root-cap") {
      if (!/^\d+$/.test(value)) {
        return { ok: false, issue: "baggage meterhold-root-cap must be a non-negative integer" };
      }
      const cap = Number(value);
      if (!Number.isSafeInteger(cap)) {
        return { ok: false, issue: "baggage meterhold-root-cap must be a safe non-negative integer" };
      }
      if (baggage.maxRootRunMicroUsd !== undefined && baggage.maxRootRunMicroUsd !== cap) {
        return { ok: false, issue: "conflicting duplicate meterhold-root-cap in baggage" };
      }
      baggage.maxRootRunMicroUsd = cap;
    }
  }
  return { ok: true, baggage };
}

export function resolveReserveBaggage(
  body: unknown,
  headerValue: string | undefined,
  options: { trustBaggageHeaders: boolean },
): ResolveReserveBaggageResult {
  const parsed = parseMeterHoldBaggageStrict(headerValue);
  if (!parsed.ok) return parsed;
  const { baggage } = parsed;

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: true, body };
  }
  const bodyObj = body as Record<string, unknown>;

  if (baggage.tenantId !== undefined && bodyObj.tenantId !== undefined && bodyObj.tenantId !== baggage.tenantId) {
    return { ok: false, issue: "baggage meterhold-tenant conflicts with body.tenantId" };
  }
  if (
    baggage.rootRunId !== undefined &&
    bodyObj.rootRunId !== undefined &&
    bodyObj.rootRunId !== baggage.rootRunId
  ) {
    return { ok: false, issue: "baggage meterhold-root-run conflicts with body.rootRunId" };
  }
  if (
    baggage.maxRootRunMicroUsd !== undefined &&
    bodyObj.maxRootRunMicroUsd !== undefined &&
    bodyObj.maxRootRunMicroUsd !== baggage.maxRootRunMicroUsd
  ) {
    return { ok: false, issue: "baggage meterhold-root-cap conflicts with body.maxRootRunMicroUsd" };
  }

  if (
    options.trustBaggageHeaders &&
    bodyObj.rootRunId === undefined &&
    bodyObj.maxRootRunMicroUsd === undefined
  ) {
    const hasBaggageRun = baggage.rootRunId !== undefined;
    const hasBaggageCap = baggage.maxRootRunMicroUsd !== undefined;
    if (hasBaggageRun && hasBaggageCap) {
      return {
        ok: true,
        body: {
          ...bodyObj,
          rootRunId: baggage.rootRunId,
          maxRootRunMicroUsd: baggage.maxRootRunMicroUsd,
        },
      };
    }
    if (hasBaggageRun !== hasBaggageCap) {
      return {
        ok: false,
        issue: "baggage root run requires both meterhold-root-run and meterhold-root-cap",
      };
    }
  }

  return { ok: true, body };
}
