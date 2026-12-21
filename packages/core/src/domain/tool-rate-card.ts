/** One Firecrawl credit, priced as $0.001. extractJson defaults to the 5x JSON check and accepts 5x–9x. */
export const FIRECRAWL_CREDIT_MICRO_USD = 1_000;

export const TOOL_RATE_CARDS = {
  "firecrawl.scrape": FIRECRAWL_CREDIT_MICRO_USD,
  "firecrawl.extractJson": FIRECRAWL_CREDIT_MICRO_USD * 5,
  "tavily.searchBasic": 5_000,
  "tavily.searchAdvanced": 16_000,
  "serpapi.search": 10_000,
  "apollo.enrichPerson": 20_000,
  "twilio.smsOutbound": 8_300,
} as const;

export type ToolRateName = keyof typeof TOOL_RATE_CARDS;

export class ToolRateError extends Error {
  readonly code: "UNKNOWN_TOOL" | "UNPARSEABLE_PRICE" | "ABOVE_CEILING" | "MISSING_PRICE";

  constructor(code: ToolRateError["code"], message: string) {
    super(message);
    this.name = "ToolRateError";
    this.code = code;
  }
}

export function quoteToolHold(input: {
  tool: string;
  holdMicroUsd?: number;
  rateCardOverride?: Readonly<Record<string, number>>;
  creditMicroUsd?: number;
  extractMultiplier?: number;
}): number {
  if (input.holdMicroUsd !== undefined) return input.holdMicroUsd;
  const overridden =
    input.rateCardOverride !== undefined && Object.hasOwn(input.rateCardOverride, input.tool)
      ? input.rateCardOverride[input.tool]
      : undefined;
  if (overridden !== undefined) return overridden;
  if (input.tool === "firecrawl.scrape") return input.creditMicroUsd ?? FIRECRAWL_CREDIT_MICRO_USD;
  if (input.tool === "firecrawl.extractJson") {
    const credit = input.creditMicroUsd ?? FIRECRAWL_CREDIT_MICRO_USD;
    return credit * (input.extractMultiplier ?? 5);
  }
  if (Object.hasOwn(TOOL_RATE_CARDS, input.tool)) return TOOL_RATE_CARDS[input.tool as ToolRateName];
  throw new ToolRateError("UNKNOWN_TOOL", `no preset for ${input.tool}`);
}

function headerValue(headers: { get?: (name: string) => string | null } | Record<string, string | undefined>, name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === "function") {
    const value = (headers as { get: (headerName: string) => string | null }).get(name);
    return value ?? undefined;
  }
  const record = headers as Record<string, string | undefined>;
  return record[name] ?? record[name.toLowerCase()];
}

function integerMicroUsd(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const record = parsed as Record<string, unknown>;
    const candidate = record.microUsd ?? record.maxAmountRequired;
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 0) return candidate;
    if (typeof candidate === "string" && /^\d+$/.test(candidate)) return Number(candidate);
  } catch {
    return undefined;
  }
  return undefined;
}

export function x402FromHeaders(
  headers: { get?: (name: string) => string | null } | Record<string, string | undefined>,
  maxCeilingMicroUsd: number,
): { holdMicroUsd: number } {
  const raw =
    headerValue(headers, "payment-required") ??
    headerValue(headers, "x-payment-required") ??
    headerValue(headers, "x-402-price-micro-usd");
  if (raw === undefined) throw new ToolRateError("MISSING_PRICE", "402 price header is missing");
  const price = integerMicroUsd(raw);
  if (price === undefined) throw new ToolRateError("UNPARSEABLE_PRICE", "402 price header is not an integer micro-USD amount");
  if (price > maxCeilingMicroUsd) throw new ToolRateError("ABOVE_CEILING", "402 price is above the caller ceiling");
  return { holdMicroUsd: price };
}

export const x402 = { fromHeaders: x402FromHeaders };
