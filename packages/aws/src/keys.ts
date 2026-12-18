export const META_SK = "META";

export function tenantPk(tenantId: string): string {
  return `TENANT#${tenantId}`;
}

export function capSk(period: string): string {
  return `CAP#${period}`;
}

export function reservationPk(reservationId: string): string {
  return `RES#${reservationId}`;
}

export function runPk(tenantId: string, runId: string): string {
  return `TENANT#${tenantId}#RUN#${runId}`;
}

export function openGsiPk(tenantId: string, period: string): string {
  return `TENANT#${tenantId}#${period}#OPEN`;
}

export function ledgerPk(tenantId: string, period: string): string {
  return `TENANT#${tenantId}#LEDGER#${period}`;
}

export function ledgerSk(settledAtIso: string, reservationId: string): string {
  return `TX#${settledAtIso}#${reservationId}`;
}

export function dedupePk(dedupeKey: string): string {
  return `DEDUPE#${dedupeKey}`;
}
