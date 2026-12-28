import http from "node:http";
import https from "node:https";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_RATE_CARD, totalContextInputTokens } from "@meterhold/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HtmlReplayRenderer,
  LogRecordNormalizerChain,
  buildSampleReplayRecords,
  escapeHtml,
  normalizeModelId,
  parseUtcTimestamp,
  renderReplayHtml,
  renderReplayMarkdown,
  replay,
  type LogFormatParser,
  type ReplayReport,
} from "../src/commands/replay.js";
import { main } from "../src/index.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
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

  it("runs built-in --sample deterministically with zero network calls and writes offline XSS-safe --html and --markdown reports", async () => {
    globalThis.fetch = (async () => {
      throw new Error("fetch network forbidden");
    }) as unknown as typeof fetch;
    vi.spyOn(http, "request").mockImplementation(() => {
      throw new Error("http.request network forbidden");
    });
    vi.spyOn(http, "get").mockImplementation(() => {
      throw new Error("http.get network forbidden");
    });
    vi.spyOn(https, "request").mockImplementation(() => {
      throw new Error("https.request network forbidden");
    });
    vi.spyOn(https, "get").mockImplementation(() => {
      throw new Error("https.get network forbidden");
    });

    const sampleLines = buildSampleReplayRecords();
    expect(sampleLines.length).toBe(60);

    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-replay-sample-"));
    const htmlPath1 = path.join(dir, "reports", "margin-autopsy.html");
    const htmlPath2 = path.join(dir, "reports", "margin-autopsy-json.html");

    const mdRes = await replay({
      sample: true,
      markdown: true,
      htmlPath: htmlPath1,
    });
    expect(mdRes.exitCode).toBe(0);
    expect(mdRes.htmlPath).toBe(htmlPath1);

    const jsonRes = await replay({
      sample: true,
      json: true,
      htmlPath: htmlPath2,
    });
    expect(jsonRes.exitCode).toBe(0);
    expect(jsonRes.report).toEqual(mdRes.report);
    expect(JSON.parse(jsonRes.text)).toEqual(jsonRes.report);

    const report = mdRes.report;
    expect(report).toBeDefined();
    if (!report) return;

    expect(report.totalRecords).toBe(60);
    expect(report.skippedLines).toBe(0);
    expect(report.loopObservability).toBe("observed");
    expect(report.loops.observability).toBe("observed");
    expect(report.loops.clustersDetected).toBeGreaterThanOrEqual(2);
    expect(report.projected.salvagedLoops).toBeGreaterThan(0);
    expect(report.projected.suppressedRetryCalls).toBeGreaterThan(0);
    expect(report.projected.downgradedCalls).toBeGreaterThan(0);
    expect(report.longContextCliffs.calls).toBeGreaterThan(0);
    expect(report.baseline.negativeMarginTenantMonths).toBeGreaterThan(0);
    expect(report.projected.recoverableMarginMicroUsd).toBeGreaterThan(0);
    expect(report.baseline.rndMicroUsd).toBeGreaterThan(0);
    expect(report.baseline.evalMicroUsd).toBeGreaterThan(0);
    expect(
      report.baseline.cogsMicroUsd +
        report.baseline.rndMicroUsd +
        report.baseline.evalMicroUsd +
        report.baseline.unclassifiedMicroUsd,
    ).toBe(report.baseline.totalMicroUsd);

    const mdOnly = renderReplayMarkdown(report);
    expect(mdOnly).toContain("# MeterHold AI Gross-Margin & Blast-Radius Replay");
    expect(mdOnly).toMatch(/\|\s*Metric\s*\|/);
    expect(mdOnly).toContain("globex-rag");
    expect(mdOnly).toContain("initech-agents");
    expect(mdRes.text).toContain(mdOnly);
    expect(mdRes.text).toContain(htmlPath1);

    const html = await readFile(htmlPath1, "utf8");
    expect(html).toBe(renderReplayHtml(report));
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("<svg");
    expect(html).toContain("@media print");
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/@import\s+url\(/i);

    const xssPayload = `<script>alert(1)</script>"'&`;
    expect(escapeHtml(xssPayload)).toBe("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;");

    const hostileReport: ReplayReport = {
      ...report,
      config: {
        ...report.config,
        fallbackModel: `model-${xssPayload}`,
      },
      topNegativeMarginTenantMonths: [
        {
          tenantId: `tenant-${xssPayload}`,
          period: `2026-12-${xssPayload}`,
          revenueMicroUsd: 99_000_000,
          baselineCogsMicroUsd: 150_000_000,
          projectedCogsMicroUsd: 90_000_000,
          baselineMarginPct: -51.52,
          projectedMarginPct: 9.09,
        },
      ],
      disclaimer: `Disclaimer ${xssPayload}`,
    };
    const hostileHtml = new HtmlReplayRenderer().render(hostileReport);
    expect(hostileHtml).not.toContain("<script>");
    expect(hostileHtml).not.toMatch(/https?:\/\//i);
    expect(hostileHtml).toContain("tenant-&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;");
    expect(hostileHtml).toContain("model-&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;");
    expect(hostileHtml).toContain("Disclaimer &lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;");
  });

  it("LogRecordNormalizerChain isolates OpenAiUsageParser inclusive cached-token subtraction from AnthropicUsageParser disjoint fields and parses LangfuseObservationParser JSONL", async () => {
    const chain = new LogRecordNormalizerChain();

    // 1) OpenAI legacy Usage CSV row (n_context_tokens_total includes n_cached_context_tokens_total)
    const openaiLegacyRaw = {
      aggregation_timestamp: "1764547200",
      organization_id: "org_123",
      project_id: "proj_openai_1",
      snapshot_id: "gpt-5.2-2026-12-01",
      n_context_tokens_total: "100000",
      n_cached_context_tokens_total: "80000",
      n_generated_tokens_total: "2000",
    };
    expect(chain.selectParser(openaiLegacyRaw)?.name).toBe("openai-usage");
    const openaiLegacy = chain.normalize(openaiLegacyRaw, DEFAULT_RATE_CARD);
    expect(openaiLegacy).toMatchObject({
      tenantId: "proj_openai_1",
      model: "gpt-5.2",
      inputTokens: 20_000,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 0,
      outputTokens: 2_000,
    });

    // 2) OpenAI Organization Usage API v1 row (input_tokens includes input_cached_tokens)
    const openaiApiRaw = {
      object: "organization.usage.completions.result",
      start_time: 1764547200,
      project_id: "proj_openai_2",
      model: "gpt-5.2",
      input_tokens: 100_000,
      input_cached_tokens: 80_000,
      output_tokens: 2_000,
    };
    expect(chain.selectParser(openaiApiRaw)?.name).toBe("openai-usage");
    const openaiApi = chain.normalize(openaiApiRaw, DEFAULT_RATE_CARD);
    expect(openaiApi).toMatchObject({
      tenantId: "proj_openai_2",
      model: "gpt-5.2",
      inputTokens: 20_000,
      cacheReadTokens: 80_000,
      outputTokens: 2_000,
    });

    // 3) OpenAI Chat Completions JSONL row (prompt_tokens includes prompt_tokens_details.cached_tokens)
    const openaiChatRaw = {
      created: 1764547200,
      user: "user_openai_3",
      model: "gpt-5.2",
      prompt_tokens: 100_000,
      prompt_tokens_details: { cached_tokens: 80_000 },
      completion_tokens: 2_000,
    };
    expect(chain.selectParser(openaiChatRaw)?.name).toBe("openai-usage");
    const openaiChat = chain.normalize(openaiChatRaw, DEFAULT_RATE_CARD);
    expect(openaiChat).toMatchObject({
      tenantId: "user_openai_3",
      model: "gpt-5.2",
      inputTokens: 20_000,
      cacheReadTokens: 80_000,
      outputTokens: 2_000,
    });

    // 4) Anthropic Usage row (input_tokens, cache_read_input_tokens, cache_creation_input_tokens are strictly disjoint)
    const anthropicRaw = {
      bucket_start_time: "2026-12-01T00:00:00Z",
      workspace_id: "ws_anthropic",
      model: "claude-sonnet-4-5-20250929",
      input_tokens: 20_000,
      cache_read_input_tokens: 80_000,
      cache_creation_input_tokens: 110_000,
      output_tokens: 2_000,
    };
    expect(chain.selectParser(anthropicRaw)?.name).toBe("anthropic-usage");
    const anthropicNorm = chain.normalize(anthropicRaw, DEFAULT_RATE_CARD);
    expect(anthropicNorm).toMatchObject({
      tenantId: "ws_anthropic",
      model: "claude-sonnet-4-5",
      inputTokens: 20_000,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 110_000,
      outputTokens: 2_000,
    });

    // 5) Langfuse Observation JSONL row (with prompt/completion payloads on raw.input / raw.output)
    const langfuseRaw = {
      observationId: "obs_01",
      traceId: "trace_agent_77",
      type: "TOOL",
      name: "search_knowledge_base",
      userId: "tenant_langfuse",
      startTime: "2026-12-04T09:30:00Z",
      model: "claude-sonnet-4-5",
      input: [{ role: "user", content: "find contract clause" }],
      output: { hits: 3 },
      usageDetails: {
        input: 12_000,
        output: 800,
        cache_read_input_tokens: 4_000,
        reasoningTokens: 200,
      },
      calculatedTotalCost: 0.0522,
    };
    expect(chain.selectParser(langfuseRaw)?.name).toBe("langfuse-observation");
    const langfuseNorm = chain.normalize(langfuseRaw, DEFAULT_RATE_CARD);
    expect(langfuseNorm).toMatchObject({
      tenantId: "tenant_langfuse",
      model: "claude-sonnet-4-5",
      runId: "trace_agent_77",
      inputTokens: 12_000,
      outputTokens: 800,
      cacheReadTokens: 4_000,
      reasoningTokens: 200,
      explicitMicroUsd: 52_200,
    });
    expect(langfuseNorm?.stepFingerprint).toMatch(/^[0-9a-f]{32}$/);

    // 6) Custom Open/Closed parser injection + end-to-end replay over mixed OpenAI CSV & Langfuse JSONL
    const customParser: LogFormatParser = {
      name: "custom-vendor",
      canParse: (raw) => raw.vendor === "custom-x",
      parse: () => ({
        timestamp: new Date("2026-12-05T00:00:00Z"),
        tenantId: "custom-tenant",
        model: "gpt-5.2-mini",
        inputTokens: 1_000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        hasTokens: true,
      }),
    };
    const extendedChain = new LogRecordNormalizerChain([customParser, ...chain.parsers]);
    expect(extendedChain.normalize({ vendor: "custom-x" }, DEFAULT_RATE_CARD)?.tenantId).toBe(
      "custom-tenant",
    );

    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-replay-parsers-"));
    const openaiCsvPath = path.join(dir, "openai-usage.csv");
    await writeFile(
      openaiCsvPath,
      [
        "aggregation_timestamp,organization_id,project_id,snapshot_id,n_context_tokens_total,n_cached_context_tokens_total,n_generated_tokens_total",
        "1764547200,org_1,proj_1,gpt-5.2-2026-12-01,100000,80000,2000",
      ].join("\n"),
      "utf8",
    );
    const openaiReplay = await replay({ file: openaiCsvPath, unitRevenueUsd: 99, capUsd: 99 });
    expect(openaiReplay.exitCode).toBe(0);
    // 20k * $2.50/1M (50,000) + 80k * $0.25/1M (20,000) + 2k * $10/1M (20,000) = 90,000 micro-USD
    // (Without inclusive subtraction it would have been 100k*$2.50 + 80k*$0.25 + 2k*$10 = 290,000!)
    expect(openaiReplay.report?.baseline.totalMicroUsd).toBe(90_000);

    const langfuseJsonlPath = path.join(dir, "langfuse-loop.jsonl");
    const lfRows = [1, 2, 3, 4].map((turn) =>
      JSON.stringify({
        observationId: `obs_${turn}`,
        traceId: "trace_retry_loop",
        type: "GENERATION",
        name: "retry_sql_agent",
        userId: "lf_customer",
        startTime: `2026-12-06T10:0${turn}:00Z`,
        model: "claude-sonnet-4-5",
        usageDetails: { input: 20_000, output: 2_000 },
        metadata: { costCategory: "COGS" },
      }),
    );
    await writeFile(langfuseJsonlPath, `${lfRows.join("\n")}\n`, "utf8");
    const lfReplay = await replay({ file: langfuseJsonlPath, unitRevenueUsd: 99, capUsd: 99 });
    expect(lfReplay.exitCode).toBe(0);
    expect(lfReplay.report?.loopObservability).toBe("observed");
    expect(lfReplay.report?.projected.salvagedLoops).toBe(1);
    expect(lfReplay.report?.projected.suppressedRetryCalls).toBe(1);
  });

  it("parses standard nested raw.usage Anthropic Messages API JSONL logs additively without workspace_id or bucket_start_time", async () => {
    const chain = new LogRecordNormalizerChain();
    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-replay-nested-anthropic-"));

    // Standard Anthropic Messages API JSONL log with nested usage (no workspace_id / bucket_start_time)
    const anthropicMessagesRecord = {
      id: "msg_01NestedAnthropic",
      type: "message",
      role: "assistant",
      timestamp: "2026-12-07T10:00:00Z",
      tenantId: "acme-anthropic-messages",
      model: "claude-sonnet-4-5-20250929",
      usage: {
        input_tokens: 20_000,
        cache_read_input_tokens: 80_000,
        cache_creation_input_tokens: 5_000,
        output_tokens: 1_000,
      },
    };
    expect(chain.selectParser(anthropicMessagesRecord)?.name).toBe("anthropic-usage");
    const anthropicNorm = chain.normalize(anthropicMessagesRecord, DEFAULT_RATE_CARD);
    expect(anthropicNorm).toMatchObject({
      tenantId: "acme-anthropic-messages",
      model: "claude-sonnet-4-5",
      inputTokens: 20_000,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 5_000,
      outputTokens: 1_000,
    });
    expect(
      totalContextInputTokens({
        input: anthropicNorm?.inputTokens ?? 0,
        cacheRead: anthropicNorm?.cacheReadTokens ?? 0,
        cacheWrite: anthropicNorm?.cacheWriteTokens ?? 0,
      }),
    ).toBe(105_000);

    // Plain nested Messages API usage without prompt-cache fields + ephemeral cache_creation breakdown
    const plainAnthropicMsg = {
      timestamp: "2026-12-07T10:05:00Z",
      metadata: { user_id: "acme-anthropic-plain" },
      model: "claude-sonnet-4-5-20250929",
      usage: {
        input_tokens: 15_000,
        output_tokens: 500,
      },
    };
    expect(chain.selectParser(plainAnthropicMsg)?.name).toBe("anthropic-usage");
    expect(chain.normalize(plainAnthropicMsg, DEFAULT_RATE_CARD)).toMatchObject({
      tenantId: "acme-anthropic-plain",
      model: "claude-sonnet-4-5",
      inputTokens: 15_000,
      outputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });

    const ephemeralCacheMsg = {
      timestamp: "2026-12-07T10:06:00Z",
      tenantId: "acme-anthropic-ephemeral",
      model: "claude-sonnet-4-5-20250929",
      usage: {
        input_tokens: 10_000,
        cache_creation: {
          ephemeral_5m_input_tokens: 4_000,
          ephemeral_1h_input_tokens: 1_000,
        },
        output_tokens: 500,
      },
    };
    expect(chain.selectParser(ephemeralCacheMsg)?.name).toBe("anthropic-usage");
    expect(chain.normalize(ephemeralCacheMsg, DEFAULT_RATE_CARD)).toMatchObject({
      inputTokens: 10_000,
      cacheWriteTokens: 5_000,
      outputTokens: 500,
    });

    const anthropicJsonlPath = path.join(dir, "anthropic-messages.jsonl");
    await writeFile(
      anthropicJsonlPath,
      `${JSON.stringify(anthropicMessagesRecord)}\n`,
      "utf8",
    );
    const anthropicReplay = await replay({
      file: anthropicJsonlPath,
      unitRevenueUsd: 99,
      capUsd: 99,
    });
    expect(anthropicReplay.exitCode).toBe(0);
    expect(anthropicReplay.report?.totalRecords).toBe(1);
    expect(anthropicReplay.report?.skippedLines).toBe(0);
    // 20k * $3/1M (60,000) + 80k * $0.30/1M (24,000) + 5k * $3.75/1M (18,750) + 1k * $15/1M (15,000) = 117,750 micro-USD
    expect(anthropicReplay.report?.baseline.totalMicroUsd).toBe(117_750);
  });

  it("claims CSV-exported OpenAI rows with stringified prompt_tokens_details and input_tokens_details and subtracts inclusive cached tokens", async () => {
    const chain = new LogRecordNormalizerChain();
    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-replay-csv-openai-details-"));

    const openaiCsvStringifiedRow = {
      timestamp: "2026-12-07T11:00:00Z",
      tenantId: "acme-openai-csv",
      model: "gpt-5.2",
      prompt_tokens: "100000",
      completion_tokens: "1000",
      prompt_tokens_details: '{"cached_tokens":80000}',
    };
    expect(chain.selectParser(openaiCsvStringifiedRow)?.name).toBe("openai-usage");
    expect(chain.normalize(openaiCsvStringifiedRow, DEFAULT_RATE_CARD)).toMatchObject({
      tenantId: "acme-openai-csv",
      model: "gpt-5.2",
      inputTokens: 20_000,
      cacheReadTokens: 80_000,
      outputTokens: 1_000,
    });

    const openaiResponsesCsvRow = {
      timestamp: "2026-12-07T11:05:00Z",
      tenantId: "acme-openai-responses-csv",
      model: "gpt-5.2",
      input_tokens: "100000",
      output_tokens: "1000",
      input_tokens_details: '{"cached_tokens":80000}',
    };
    expect(chain.selectParser(openaiResponsesCsvRow)?.name).toBe("openai-usage");
    expect(chain.normalize(openaiResponsesCsvRow, DEFAULT_RATE_CARD)).toMatchObject({
      tenantId: "acme-openai-responses-csv",
      model: "gpt-5.2",
      inputTokens: 20_000,
      cacheReadTokens: 80_000,
      outputTokens: 1_000,
    });

    const openaiDetailsCsvPath = path.join(dir, "openai-chat-details.csv");
    await writeFile(
      openaiDetailsCsvPath,
      [
        "timestamp,tenantId,model,prompt_tokens,completion_tokens,prompt_tokens_details",
        '2026-12-07T11:00:00Z,acme-openai-csv,gpt-5.2,100000,1000,"{""cached_tokens"":80000}"',
      ].join("\n"),
      "utf8",
    );
    const openaiCsvReplay = await replay({
      file: openaiDetailsCsvPath,
      unitRevenueUsd: 99,
      capUsd: 99,
    });
    expect(openaiCsvReplay.exitCode).toBe(0);
    expect(openaiCsvReplay.report?.totalRecords).toBe(1);
    expect(openaiCsvReplay.report?.skippedLines).toBe(0);
    // 20k * $2.50/1M (50,000) + 80k * $0.25/1M (20,000) + 1k * $10/1M (10,000) = 80,000 micro-USD
    // (Would wrongly be 100k * $2.50/1M + 1k * $10/1M = 260,000 if prompt_tokens_details fell through!)
    expect(openaiCsvReplay.report?.baseline.totalMicroUsd).toBe(80_000);
  });

  it("maintains >=180px right-edge SVG label headroom across inline charts in renderReplayHtml", async () => {
    const sampleRes = await replay({ sample: true });
    expect(sampleRes.report).toBeDefined();
    if (!sampleRes.report) return;
    const html = renderReplayHtml(sampleRes.report);
    const svgBlocks = [...html.matchAll(/<svg\s+viewBox="0 0 (\d+) \d+"[\s\S]*?<\/svg>/g)];
    expect(svgBlocks.length).toBe(2);
    for (const block of svgBlocks) {
      const viewBoxWidth = Number(block[1]);
      const valueLabels = [...block[0].matchAll(/<text\s+x="([\d.]+)"[^>]*class="svg-value"/g)];
      expect(valueLabels.length).toBeGreaterThan(0);
      for (const lbl of valueLabels) {
        const textX = Number(lbl[1]);
        expect(viewBoxWidth - textX).toBeGreaterThanOrEqual(180);
      }
    }
  });
});
