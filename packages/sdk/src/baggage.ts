export interface MeterHoldBaggage {
  tenantId?: string;
  rootRunId?: string;
  maxRootRunMicroUsd?: number;
}

export function formatMeterHoldBaggage(input: {
  tenantId: string;
  rootRunId: string;
  maxRootRunMicroUsd?: number;
}): string {
  const members = [
    `meterhold-tenant=${encodeURIComponent(input.tenantId)}`,
    `meterhold-root-run=${encodeURIComponent(input.rootRunId)}`,
  ];
  if (input.maxRootRunMicroUsd !== undefined) members.push(`meterhold-root-cap=${input.maxRootRunMicroUsd}`);
  return members.join(",");
}

export function parseMeterHoldBaggage(headerValue: string | undefined): MeterHoldBaggage {
  const parsed: MeterHoldBaggage = {};
  if (!headerValue) return parsed;
  for (const member of headerValue.split(",")) {
    const semi = member.indexOf(";");
    const pair = (semi === -1 ? member : member.slice(0, semi)).trim();
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const rawKey = pair.slice(0, eq).trim();
    const rawValue = pair.slice(eq + 1).trim();
    if (!rawKey.startsWith("meterhold-")) continue;
    let value: string;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      continue;
    }
    if (rawKey === "meterhold-tenant" && value.trim().length > 0) parsed.tenantId = value;
    if (rawKey === "meterhold-root-run" && value.trim().length > 0) parsed.rootRunId = value;
    if (rawKey === "meterhold-root-cap" && /^\d+$/.test(value)) {
      const cap = Number(value);
      if (Number.isSafeInteger(cap)) parsed.maxRootRunMicroUsd = cap;
    }
  }
  return parsed;
}
