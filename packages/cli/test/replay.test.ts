import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_RATE_CARD } from "@meterhold/core";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeModelId, parseUtcTimestamp, replay } from "../src/commands/replay.js";
import { main } from "../src/index.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("meterhold replay", () => {
  it("streams 5,000 multi-month JSONL rows in constant memory with zero network calls, GAAP reconciliation, throttling, and loop salvage", async () => {
    globalThis.fetch = (async () => {
      throw new Error("network forbidden");
    }) as unknown as typeof fetch;

    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-replay-stream-"));
    const logPath = path.join(dir, "production-5k.jsonl");

    const lines: string[] = [];
    const loopFp = "deadbeefcafebabe0123456789abcdef";

    // 1) 6-turn tool retry loop in 2026-11 on tenant-loop (COGS)
    for (let turn = 1; turn <= 6; turn += 1) {
      lines.push(
        JSON.stringify({
          timestamp: `2026-11-02T10:0${turn}:00Z`,
          tenantId: "tenant-loop",
          model: "claude-sonnet-4-5",
          inputTokens: 10_000,
          outputTokens: 1_000,
          runId: "run-loop-1",
          stepFingerprint: loopFp,
          costCategory: "COGS",
        }),
      );
    }

    // 2) >200K cached-context cliff call in 2026-11 on tenant-cliff (COGS)
    // totalContext = 50_000 + 180_000 = 230_000 > 200_000
    lines.push(
      JSON.stringify({
        timestamp: "2026-11-03T12:00:00Z",
        tenantId: "tenant-cliff",
        model: "claude-sonnet-4-5",
        inputTokens: 50_000,
        cacheReadTokens: 180_000,
        outputTokens: 2_000,
        costCategory: "COGS",
      }),
    );

    // 3) Heavy tenant crossing 80% softWarnPct on a $100 cap in 2026-11 -> THROTTLED -> downgrades subsequent flagship calls & allows terminal fast calls
    // Each call: claude-opus-4-5 with 100k input ($1.50) + 20k output ($1.50) = $3.00 (3,000,000 micro-USD)
    // 27 calls = $81.00 (>= 80% of $100.00) -> transitions to THROTTLED on call 27, then calls 28..32 downgrade!
    for (let i = 0; i < 32; i += 1) {
      const day = String(4 + Math.floor(i / 4)).padStart(2, "0");
      const hour = String(i % 24).padStart(2, "0");
      lines.push(
        JSON.stringify({
          timestamp: `2026-11-${day}T${hour}:00:00Z`,
          tenantId: "tenant-heavy",
          model: "claude-sonnet-4-5",
          inputTokens: 100_000,
          outputTokens: 180_000, // 100k * $3/1M ($0.30) + 180k * $15/1M ($2.70) = $3.00
          costCategory: "COGS",
        }),
      );
    }
    // Terminal fast model call while tenant-heavy is THROTTLED
    lines.push(
      JSON.stringify({
        timestamp: "2026-11-20T09:00:00Z",
        tenantId: "tenant-heavy",
        model: "claude-haiku-4-5",
        inputTokens: 10_000,
        outputTokens: 1_000,
        costCategory: "COGS",
      }),
    );

    // 4) Large R_AND_D and EVAL internal spend in 2026-12 that would tank margin if wrongly counted as customer COGS
    for (let i = 0; i < 40; i += 1) {
      lines.push(
        JSON.stringify({
          timestamp: "2026-12-05T15:00:00Z",
          tenantId: "tenant-heavy",
          model: "claude-opus-4-5",
          inputTokens: 100_000,
          outputTokens: 50_000, // $1.50 + $3.75 = $5.25 each -> $210 total internal spend
          costCategory: i % 2 === 0 ? "R_AND_D" : "EVAL",
        }),
      );
    }

    // 5) Out-of-order 2026-11 timestamp appearing after 2026-12
    lines.push(
      JSON.stringify({
        timestamp: "2026-11-28T08:00:00Z",
        tenantId: "tenant-cliff",
        model: "gpt-5.2-mini",
        inputTokens: 2_000,
        outputTokens: 500,
      }),
    );

    // 6) Fill remaining rows up to exactly 5,000 records across 2026-12 with mixed COGS, R_AND_D, EVAL, and unclassified
    const categories = ["COGS", "R_AND_D", "EVAL", undefined] as const;
    while (lines.length < 5_000) {
      const idx = lines.length;
      const tenantNum = (idx % 10) + 1;
      const cat = categories[idx % 4];
      lines.push(
        JSON.stringify({
          timestamp: "2026-12-15T12:00:00Z",
          tenantId: `tenant-${tenantNum}`,
          model: "gpt-5.2",
          inputTokens: 1_000,
          outputTokens: 200,
          ...(cat === undefined ? {} : { costCategory: cat }),
        }),
      );
    }

    await writeFile(logPath, `${lines.join("\n")}\n`, "utf8");

    const result = await replay({
      file: logPath,
      unitRevenueUsd: 100,
      capUsd: 100,
      softWarnPct: 80,
    });

    expect(result.exitCode).toBe(0);
    expect(result.internalDbSizes).toBeDefined();
    expect(result.internalDbSizes?.reservations).toBe(0);
    expect(result.internalDbSizes?.ledger).toBe(0);

    const report = result.report;
    expect(report).toBeDefined();
    if (!report) return;

    expect(report.totalRecords).toBe(5_000);
    expect(report.skippedLines).toBe(0);
    expect(report.outOfOrderTimestamps).toBe(1);

    // Exact GAAP reconciliation invariant
    expect(
      report.baseline.cogsMicroUsd +
        report.baseline.rndMicroUsd +
        report.baseline.evalMicroUsd +
        report.baseline.unclassifiedMicroUsd,
    ).toBe(report.baseline.totalMicroUsd);
    expect(report.baseline.rndMicroUsd).toBeGreaterThan(0);
    expect(report.baseline.evalMicroUsd).toBeGreaterThan(0);
    expect(report.baseline.unclassifiedMicroUsd).toBeGreaterThan(0);

    // Exclude R_AND_D and EVAL from customer gross margin percentage
    const totalRevenueMicro = report.baseline.activeTenantMonths * 100_000_000;
    const customerCogsMicro = report.baseline.cogsMicroUsd + report.baseline.unclassifiedMicroUsd;
    const expectedBaselineMarginPct =
      Math.round(((totalRevenueMicro - customerCogsMicro) / totalRevenueMicro) * 10000) / 100;
    const pollutedMarginPct =
      Math.round(((totalRevenueMicro - report.baseline.totalMicroUsd) / totalRevenueMicro) * 10000) /
      100;
    expect(report.baseline.grossMarginPct).toBe(expectedBaselineMarginPct);
    expect(report.baseline.grossMarginPct).toBeGreaterThan(pollutedMarginPct);

    // >200K cached-context cliff detected & priced with 2x input / 1.5x output multipliers
    expect(report.longContextCliffs.calls).toBe(1);
    // 50k * $6/1M ($0.30) + 180k * $0.60/1M ($0.108) + 2k * $22.50/1M ($0.045) = 453_000 micro-USD
    expect(report.longContextCliffs.baselineMicroUsd).toBe(453_000);

    // Soft-warn 80% transition to THROTTLED downgraded flagship calls
    expect(report.projected.downgradedCalls).toBeGreaterThan(0);

    // 6-turn tool retry loop: observed, 1 cluster, 1 salvage on turn 3, turns 4..6 suppressed (3 suppressed calls)
    expect(report.loopObservability).toBe("observed");
    expect(report.loops.observability).toBe("observed");
    expect(report.loops.clustersDetected).toBe(1);
    expect(report.projected.salvagedLoops).toBe(1);
    expect(report.projected.suppressedRetryCalls).toBe(3);
    expect(report.projected.recoverableMarginMicroUsd).toBeGreaterThan(0);
  });

  it("parses LiteLLM CSV with unknown spend-only SKUs, Bedrock logs without runId, --revenue-map overrides, and rejects conflicting seat/unit flags", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-replay-formats-"));

    // 1) LiteLLM CSV with known SKU + unknown custom SKU providing numeric spend + malformed line
    const litellmCsvPath = path.join(dir, "litellm-spend.csv");
    const csvRows = [
      "startTime,team_id,user,model,prompt_tokens,completion_tokens,cache_read_input_tokens,spend,session_id,metadata",
      '2026-12-01 10:00:00,org-enterprise,seat-1,openai/gpt-5.2,20000,5000,0,0.10,sess-1,"{""costCategory"":""COGS""}"',
      '2026-12-01 10:05:00,org-enterprise,seat-2,custom/legal-finetune-v1,8000,1000,0,12.50,sess-2,"{""user_api_key_team_id"":""org-enterprise""}"',
      "not-a-timestamp,,bad-row,,,,,,",
    ];
    await writeFile(litellmCsvPath, `${csvRows.join("\n")}\n`, "utf8");

    const revenueMapPath = path.join(dir, "revenue.csv");
    await writeFile(
      revenueMapPath,
      ["tenantId,monthlyRevenueUsd", "org-enterprise,500"].join("\n"),
      "utf8",
    );

    const litellmResult = await replay({
      file: litellmCsvPath,
      unitRevenueUsd: 20,
      revenueMapPath,
      capUsd: 100,
      json: true,
    });
    expect(litellmResult.exitCode).toBe(0);
    expect(litellmResult.report?.totalRecords).toBe(2);
    expect(litellmResult.report?.skippedLines).toBe(1);
    expect(litellmResult.report?.unmappedSpendRecords).toBe(1);
    // Revenue used $500 from revenue-map instead of $20 default:
    // gpt-5.2: 20k * $2.50/1M ($0.05) + 5k * $10/1M ($0.05) = 100_000 micro-USD
    // custom SKU: $12.50 = 12_500_000 micro-USD -> total COGS = 12_600_000 micro-USD
    // Margin on $500 (500_000_000): (500 - 12.6) / 500 = 97.48% (whereas on $20 it would be 37.00%)
    expect(litellmResult.report?.baseline.totalMicroUsd).toBe(12_600_000);
    expect(litellmResult.report?.baseline.grossMarginPct).toBe(97.48);

    // 2) AWS Bedrock Model Invocation Logs JSONL without runId -> loopObservability: "not_observable"
    const bedrockPath = path.join(dir, "bedrock-invocations.jsonl");
    const bedrockRows = [
      JSON.stringify({
        timestamp: "2026-12-10T14:22:00Z",
        accountId: "123456789012",
        identity: { arn: "arn:aws:sts::123456789012:assumed-role/AppRole/tenant-bedrock" },
        modelId: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        input: {
          inputTokenCount: 10_000,
          cacheReadInputTokenCount: 5_000,
          cacheWriteInputTokenCount: 0,
        },
        output: {
          outputTokenCount: 1_000,
        },
      }),
    ];
    await writeFile(bedrockPath, `${bedrockRows.join("\n")}\n`, "utf8");

    const bedrockResult = await replay({ file: bedrockPath, unitRevenueUsd: 99, capUsd: 99 });
    expect(bedrockResult.exitCode).toBe(0);
    expect(bedrockResult.report?.totalRecords).toBe(1);
    expect(bedrockResult.report?.loopObservability).toBe("not_observable");
    expect(bedrockResult.report?.loops.observability).toBe("not_observable");
    expect(bedrockResult.report?.loops.clustersDetected).toBe(0);
    // 10k * $3/1M (30_000) + 5k * $0.30/1M (1_500) + 1k * $15/1M (15_000) = 46_500 micro-USD
    expect(bedrockResult.report?.baseline.totalMicroUsd).toBe(46_500);

    // 3) Conflicting --unit-revenue-usd and --seat-usd via CLI main() exits 1
    let stderr = "";
    const conflictCode = await main(
      ["replay", bedrockPath, "--unit-revenue-usd", "99", "--seat-usd", "149"],
      {
        stdout: () => undefined,
        stderr: (text) => {
          stderr += text;
        },
      },
    );
    expect(conflictCode).toBe(1);
    expect(stderr).toMatch(/unit-revenue-usd|seat-usd/i);
  });

  it("prunes expired 24h runs across >10,000 records, tracks negative-margin tenant-months and cap denials, and handles zero revenue", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-replay-prune-"));
    const logPath = path.join(dir, "ten-thousand.jsonl");

    const rows: string[] = [];
    // 10,000 old runs in 2026-10 (each with unique runId so db.runs grows until record 10,000/end prune)
    for (let i = 0; i < 10_005; i += 1) {
      const day = String(1 + (i % 20)).padStart(2, "0");
      rows.push(
        JSON.stringify({
          timestamp: `2026-10-${day}T12:00:00Z`,
          tenantId: "acme-scale",
          model: "gpt-5.2-mini",
          inputTokens: 100,
          outputTokens: 50,
          runId: `oct-run-${i}`,
          costCategory: "COGS",
        }),
      );
    }
    // 2 active runs in 2026-12 + cap breach on whale-tenant ($50 cap: calls 1..3 = $45 -> THROTTLED, calls 4..8 = $5 Haiku, calls 9..10 = BUDGET_EXCEEDED)
    for (let i = 0; i < 10; i += 1) {
      rows.push(
        JSON.stringify({
          timestamp: "2026-12-20T12:00:00Z",
          tenantId: "whale-tenant",
          model: "claude-opus-4-5",
          inputTokens: 200_000,
          outputTokens: 160_000, // >200K cliff: 200k*$30/1M ($6) + 160k*$112.5/1M ($18) = $24 each
          runId: `dec-active-${i % 2}`,
          costCategory: "COGS",
        }),
      );
    }
    await writeFile(logPath, `${rows.join("\n")}\n`, "utf8");

    const res = await replay({
      file: logPath,
      unitRevenueUsd: 50,
      capUsd: 50,
      softWarnPct: 80,
      fallbackModel: "claude-haiku-4-5",
    });

    expect(res.exitCode).toBe(0);
    // All 10,005 October runs were pruned; only the 2 active December runs remain!
    expect(res.internalDbSizes).toEqual({
      reservations: 0,
      ledger: 0,
      runs: 2,
    });
    expect(res.report?.baseline.negativeMarginTenantMonths).toBe(1);
    expect(res.report?.topNegativeMarginTenantMonths[0]?.tenantId).toBe("whale-tenant");
    expect(res.report?.projected.monthlyCapDenials).toBeGreaterThan(0);

    // Zero-revenue replay yields grossMarginPct: null
    const zeroRev = await replay({
      file: logPath,
      unitRevenueUsd: 0,
      capUsd: 50,
    });
    expect(zeroRev.exitCode).toBe(0);
    expect(zeroRev.report?.baseline.grossMarginPct).toBeNull();
    expect(zeroRev.report?.projected.grossMarginPct).toBeNull();
  });

  it("rejects unknown --fallback model IDs with exitCode 1 instead of silently denying throttled traffic", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-replay-bad-fallback-"));
    const logPath = path.join(dir, "sample.jsonl");
    await writeFile(
      logPath,
      `${JSON.stringify({
        timestamp: "2026-12-01T12:00:00Z",
        tenantId: "acme",
        model: "claude-sonnet-4-5",
        inputTokens: 1_000,
        outputTokens: 500,
      })}\n`,
      "utf8",
    );

    const programmatic = await replay({
      file: logPath,
      fallbackModel: "claude-haiku-nonexistent-sku",
    });
    expect(programmatic.exitCode).toBe(1);
    expect(programmatic.report).toBeUndefined();
    expect(programmatic.text).toMatch(/--fallback|unknown/i);

    let stderr = "";
    const cliCode = await main(
      ["replay", logPath, "--fallback", "claude-haiku-nonexistent-sku"],
      {
        stdout: () => undefined,
        stderr: (text) => {
          stderr += text;
        },
      },
    );
    expect(cliCode).toBe(1);
    expect(stderr).toMatch(/--fallback|unknown/i);
  });

  it("parses timezone-naive ISO-8601 T-separated timestamps as UTC across month boundaries", async () => {
    expect(parseUtcTimestamp("2026-12-01T00:15:00.123456")?.toISOString()).toBe(
      "2026-12-01T00:15:00.123Z",
    );

    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-replay-naive-iso-"));
    const logPath = path.join(dir, "litellm-naive-iso.jsonl");
    const rows = [
      // Python datetime.utcnow().isoformat() style timestamps without trailing Z:
      // Must stay in 2026-11 UTC (would shift to 2026-12 if parsed as UTC-7 local time)
      JSON.stringify({
        timestamp: "2026-11-30T23:45:00.123456",
        tenantId: "acme-utc",
        model: "claude-opus-4-5",
        inputTokens: 100_000,
        outputTokens: 20_000, // $3.00 > $1.00 revenue -> negative margin in 2026-11
        costCategory: "COGS",
      }),
      // Must stay in 2026-12 UTC (would shift to 2026-11 if parsed as UTC+1..+14 local time)
      JSON.stringify({
        timestamp: "2026-12-01T00:15:00.123456",
        tenantId: "acme-utc",
        model: "claude-opus-4-5",
        inputTokens: 100_000,
        outputTokens: 20_000, // $3.00 > $1.00 revenue -> negative margin in 2026-12
        costCategory: "COGS",
      }),
    ];
    await writeFile(logPath, `${rows.join("\n")}\n`, "utf8");

    const res = await replay({
      file: logPath,
      unitRevenueUsd: 1,
      capUsd: 50,
    });
    expect(res.exitCode).toBe(0);
    expect(res.report?.baseline.activeTenantMonths).toBe(2);
    expect(res.report?.outOfOrderTimestamps).toBe(0);
    const periods = res.report?.topNegativeMarginTenantMonths.map((r) => r.period).sort();
    expect(periods).toEqual(["2026-11", "2026-12"]);
  });

  it("parses UTF-8 BOM quoted-CSV headers, normalizes multi-slash router & YYYY-MM-DD model IDs, and guards Object.prototype keys", async () => {
    expect(normalizeModelId("openrouter/anthropic/claude-sonnet-4-5", DEFAULT_RATE_CARD)).toBe(
      "claude-sonnet-4-5",
    );
    expect(
      normalizeModelId(
        "bedrock/converse/us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        DEFAULT_RATE_CARD,
      ),
    ).toBe("anthropic.claude-sonnet-4-5");
    expect(normalizeModelId("gpt-5.2-2026-12-01", DEFAULT_RATE_CARD)).toBe("gpt-5.2");
    expect(
      normalizeModelId("openrouter/openai/gpt-5.2-mini-2026-12-01", DEFAULT_RATE_CARD),
    ).toBe("gpt-5.2-mini");
    expect(normalizeModelId("constructor", DEFAULT_RATE_CARD)).toBe("constructor");
    expect(normalizeModelId("openrouter/constructor", DEFAULT_RATE_CARD)).toBe(
      "openrouter/constructor",
    );

    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-replay-bom-csv-"));
    const bomCsvPath = path.join(dir, "bom-quoted.csv");
    const bomCsvRows = [
      '\uFEFF"startTime","team_id","model","prompt_tokens","completion_tokens","spend","cost_category"',
      '"2026-12-01 10:00:00","constructor","openrouter/anthropic/claude-sonnet-4-5","100000","180000","","COGS"',
      '"2026-12-01 10:01:00","constructor","bedrock/converse/us.anthropic.claude-sonnet-4-5-20250929-v1:0","100000","180000","","COGS"',
      '"2026-12-01 10:02:00","acme","gpt-5.2-2026-12-01","20000","5000","","COGS"',
      '"2026-12-01 10:03:00","acme","constructor","1000","500","1.25","COGS"',
      '"2026-12-01 10:04:00","acme","constructor","1000","500","","COGS"',
    ];
    await writeFile(bomCsvPath, `${bomCsvRows.join("\r\n")}\r\n`, "utf8");

    const res = await replay({
      file: bomCsvPath,
      unitRevenueUsd: 10,
      capUsd: 3.6, // Row 1 ($3.00 >= 80% of $3.60) throttles "constructor" with $0.60 headroom; built-in Haiku fallback ($1.00) would deny, so only seeded --fallback gpt-5.2-mini ($0.123) downgrades!
      softWarnPct: 80,
      fallbackModel: "gpt-5.2-mini",
    });

    expect(res.exitCode).toBe(0);
    expect(res.report?.totalRecords).toBe(4);
    expect(res.report?.skippedLines).toBe(1); // model: "constructor" without spend is skipped cleanly
    expect(res.report?.unmappedSpendRecords).toBe(1); // model: "constructor" with spend: 1.25
    expect(res.report?.projected.downgradedCalls).toBe(1); // tenantId: "constructor" received seeded fallbackModel!
    expect(res.report?.projected.monthlyCapDenials).toBe(0);
    // Baseline:
    // Row 1 (claude-sonnet-4-5): 100k*$3 + 180k*$15 = 3,000,000
    // Row 2 (anthropic.claude-sonnet-4-5): 100k*$3 + 180k*$15 = 3,000,000
    // Row 3 (gpt-5.2): 20k*$2.5 + 5k*$10 = 100,000
    // Row 4 (constructor spend=1.25): 1,250,000
    expect(res.report?.baseline.totalMicroUsd).toBe(7_350_000);
  });
});
