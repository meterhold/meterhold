export interface ClockPort {
  now(): Date;
}

export const systemClock: ClockPort = {
  now: () => new Date(),
};

export function periodOf(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export function epochSeconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

export function endOfBillingMonthEpoch(period: string): number {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  const year = Number(match?.[1]);
  const month = Number(match?.[2]);
  if (!match || !Number.isFinite(year) || !Number.isFinite(month)) {
    throw new Error(`invalid period ${period}`);
  }
  return Math.floor(Date.UTC(year, month, 1) / 1000);
}
