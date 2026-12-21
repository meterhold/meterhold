import { describe, expect, it } from "vitest";
import { TOOL_RATE_CARDS, ToolRateError, quoteToolHold, x402 } from "../src/domain/tool-rate-card.js";

describe("TOOL_RATE_CARDS", () => {
  it("prices the published presets and lets a raw hold win", () => {
    expect(TOOL_RATE_CARDS["tavily.searchBasic"]).toBe(5_000);
    expect(TOOL_RATE_CARDS["tavily.searchAdvanced"]).toBe(16_000);
    expect(quoteToolHold({ tool: "tavily.searchBasic" })).toBe(5_000);
    expect(quoteToolHold({ tool: "firecrawl.extractJson", extractMultiplier: 9 })).toBe(
      TOOL_RATE_CARDS["firecrawl.scrape"] * 9,
    );
    expect(quoteToolHold({ tool: "serpapi.search", rateCardOverride: { "serpapi.search": 4_000 } })).toBe(4_000);
    expect(quoteToolHold({ tool: "apollo.enrichPerson", holdMicroUsd: 7, rateCardOverride: { "apollo.enrichPerson": 99 } })).toBe(7);
    expect(quoteToolHold({ tool: "twilio.smsOutbound" })).toBe(TOOL_RATE_CARDS["twilio.smsOutbound"]);
    expect(() => quoteToolHold({ tool: "constructor", rateCardOverride: { "serpapi.search": 4_000 } })).toThrow(
      ToolRateError,
    );
  });

  it("rejects an x402 price above the caller ceiling", () => {
    expect(x402.fromHeaders({ "payment-required": "1500" }, 5_000)).toEqual({ holdMicroUsd: 1500 });
    expect(() => x402.fromHeaders({ "x-payment-required": "9000" }, 5_000)).toThrow(ToolRateError);
    try {
      x402.fromHeaders({ "payment-required": "nope" }, 5_000);
    } catch (error) {
      expect(error).toBeInstanceOf(ToolRateError);
      expect((error as ToolRateError).code).toBe("UNPARSEABLE_PRICE");
    }
  });
});
