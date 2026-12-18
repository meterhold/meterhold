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
    const [rawKey, rawValue] = member.trim().split("=");
    if (!rawKey || rawValue === undefined) continue;
    const value = decodeURIComponent(rawValue);
    if (rawKey === "meterhold-tenant") parsed.tenantId = value;
    if (rawKey === "meterhold-root-run") parsed.rootRunId = value;
    if (rawKey === "meterhold-root-cap") {
      const cap = Number(value);
      if (Number.isInteger(cap)) parsed.maxRootRunMicroUsd = cap;
    }
  }
  return parsed;
}
