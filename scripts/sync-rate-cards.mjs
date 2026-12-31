import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const IDENTIFIER_PATTERN = /^[a-zA-Z0-9_.:-]{1,128}$/;
const AS_OF_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const REQUIRED_RATE_FIELDS = [
  "inputMicroUsdPer1M",
  "outputMicroUsdPer1M",
  "cacheReadMicroUsdPer1M",
  "cacheWriteMicroUsdPer1M",
  "reasoningMicroUsdPer1M",
];

const OPTIONAL_POSITIVE_INT_FIELDS = [
  "longContextThresholdTokens",
  "longContextInputMultiplierBps",
  "longContextOutputMultiplierBps",
];

const ALLOWED_ENTRY_KEYS = new Set([
  ...REQUIRED_RATE_FIELDS,
  "fallbackModel",
  ...OPTIONAL_POSITIVE_INT_FIELDS,
]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNonNegativeInt(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
}

function assertPositiveInt(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
}

export function validateSpec(spec) {
  if (!isPlainObject(spec)) {
    throw new Error("spec/default-rate-card.json root must be a JSON object");
  }
  const rootKeys = Object.keys(spec);
  for (const key of rootKeys) {
    if (key !== "asOf" && key !== "models") {
      throw new Error(`unexpected top-level key in spec/default-rate-card.json: ${key}`);
    }
  }
  if (typeof spec.asOf !== "string" || !AS_OF_PATTERN.test(spec.asOf)) {
    throw new Error("spec.asOf must be a YYYY-MM-DD date string");
  }
  if (!isPlainObject(spec.models) || Object.keys(spec.models).length === 0) {
    throw new Error("spec.models must be a non-empty object");
  }

  for (const [modelId, entry] of Object.entries(spec.models)) {
    if (!IDENTIFIER_PATTERN.test(modelId)) {
      throw new Error(`invalid model identifier: ${modelId}`);
    }
    if (!isPlainObject(entry)) {
      throw new Error(`models[${modelId}] must be an object`);
    }
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_ENTRY_KEYS.has(key)) {
        throw new Error(`unexpected field models[${modelId}].${key}`);
      }
    }
    for (const field of REQUIRED_RATE_FIELDS) {
      assertNonNegativeInt(entry[field], `models[${modelId}].${field}`);
    }
    if (entry.fallbackModel !== undefined) {
      if (typeof entry.fallbackModel !== "string" || !IDENTIFIER_PATTERN.test(entry.fallbackModel)) {
        throw new Error(`models[${modelId}].fallbackModel must be a valid identifier`);
      }
      if (entry.fallbackModel === modelId) {
        throw new Error(`models[${modelId}].fallbackModel must not reference itself`);
      }
      if (!Object.hasOwn(spec.models, entry.fallbackModel)) {
        throw new Error(
          `models[${modelId}].fallbackModel references unknown default model ${entry.fallbackModel}`,
        );
      }
    }
    for (const field of OPTIONAL_POSITIVE_INT_FIELDS) {
      if (entry[field] !== undefined) {
        assertPositiveInt(entry[field], `models[${modelId}].${field}`);
      }
    }

    const hasMultiplier =
      entry.longContextInputMultiplierBps !== undefined ||
      entry.longContextOutputMultiplierBps !== undefined;
    if (hasMultiplier && entry.longContextThresholdTokens === undefined) {
      throw new Error(
        `models[${modelId}].longContextThresholdTokens is required when long-context multipliers are set`,
      );
    }
    if (entry.longContextThresholdTokens !== undefined) {
      const hasEffectiveInputMultiplier =
        entry.longContextInputMultiplierBps !== undefined &&
        entry.longContextInputMultiplierBps !== 10_000;
      const hasEffectiveOutputMultiplier =
        entry.longContextOutputMultiplierBps !== undefined &&
        entry.longContextOutputMultiplierBps !== 10_000;
      if (!hasEffectiveInputMultiplier && !hasEffectiveOutputMultiplier) {
        throw new Error(
          `models[${modelId}].longContextThresholdTokens requires at least one multiplier !== 10000`,
        );
      }
    }

    const input = entry.inputMicroUsdPer1M;
    const output = entry.outputMicroUsdPer1M;
    if (input % 10 !== 0 || input % 4 !== 0) {
      throw new Error(
        `models[${modelId}].inputMicroUsdPer1M (${input}) must divide evenly into 10% cache read and 125% cache write`,
      );
    }
    if (entry.cacheReadMicroUsdPer1M * 10 !== input) {
      throw new Error(`models[${modelId}].cacheReadMicroUsdPer1M must equal 10% of inputMicroUsdPer1M`);
    }
    if (entry.cacheWriteMicroUsdPer1M * 4 !== input * 5) {
      throw new Error(`models[${modelId}].cacheWriteMicroUsdPer1M must equal 125% of inputMicroUsdPer1M`);
    }
    if (entry.reasoningMicroUsdPer1M !== output) {
      throw new Error(`models[${modelId}].reasoningMicroUsdPer1M must equal outputMicroUsdPer1M`);
    }
  }
}

function renderTsEntry(entry) {
  const lines = [
    `    inputMicroUsdPer1M: ${entry.inputMicroUsdPer1M},`,
    `    outputMicroUsdPer1M: ${entry.outputMicroUsdPer1M},`,
    `    cacheReadMicroUsdPer1M: ${entry.cacheReadMicroUsdPer1M},`,
    `    cacheWriteMicroUsdPer1M: ${entry.cacheWriteMicroUsdPer1M},`,
    `    reasoningMicroUsdPer1M: ${entry.reasoningMicroUsdPer1M},`,
  ];
  if (entry.fallbackModel !== undefined) {
    lines.push(`    fallbackModel: ${JSON.stringify(entry.fallbackModel)},`);
  }
  if (entry.longContextThresholdTokens !== undefined) {
    lines.push(`    longContextThresholdTokens: ${entry.longContextThresholdTokens},`);
  }
  if (entry.longContextInputMultiplierBps !== undefined) {
    lines.push(`    longContextInputMultiplierBps: ${entry.longContextInputMultiplierBps},`);
  }
  if (entry.longContextOutputMultiplierBps !== undefined) {
    lines.push(`    longContextOutputMultiplierBps: ${entry.longContextOutputMultiplierBps},`);
  }
  return lines.join("\n");
}

export function renderCoreTypeScript(spec) {
  const modelBlocks = Object.entries(spec.models).map(
    ([modelId, entry]) => `  ${JSON.stringify(modelId)}: {\n${renderTsEntry(entry)}\n  },`,
  );
  return [
    "// Generated by scripts/sync-rate-cards.mjs from spec/default-rate-card.json. Do not edit by hand.",
    'import type { RateCard } from "./types.js";',
    "",
    "/** List-price date for the defaults below. */",
    `export const RATE_CARD_AS_OF = ${JSON.stringify(spec.asOf)} as const;`,
    "",
    "/** List-price-shaped December 2026 defaults. microUsd per 1M tokens. Override with RATE_CARD_JSON. */",
    "export const DEFAULT_RATE_CARD: RateCard = {",
    ...modelBlocks,
    "};",
    "",
  ].join("\n");
}

export function renderSdkTypeScript(spec) {
  const modelBlocks = Object.entries(spec.models).map(
    ([modelId, entry]) => `  ${JSON.stringify(modelId)}: {\n${renderTsEntry(entry)}\n  },`,
  );
  return [
    "// Generated by scripts/sync-rate-cards.mjs from spec/default-rate-card.json. Do not edit by hand.",
    "",
    "export interface SdkRateCardEntry {",
    "  inputMicroUsdPer1M: number;",
    "  outputMicroUsdPer1M: number;",
    "  cacheReadMicroUsdPer1M: number;",
    "  cacheWriteMicroUsdPer1M: number;",
    "  reasoningMicroUsdPer1M: number;",
    "  fallbackModel?: string;",
    "  longContextThresholdTokens?: number;",
    "  longContextInputMultiplierBps?: number;",
    "  longContextOutputMultiplierBps?: number;",
    "}",
    "",
    "export type SdkRateCard = Record<string, SdkRateCardEntry>;",
    "",
    "/** List-price date for the defaults below. */",
    `export const RATE_CARD_AS_OF = ${JSON.stringify(spec.asOf)} as const;`,
    "",
    "/** List-price-shaped December 2026 defaults. microUsd per 1M tokens. */",
    "export const DEFAULT_RATE_CARD: SdkRateCard = {",
    ...modelBlocks,
    "};",
    "",
  ].join("\n");
}

function renderPythonEntry(entry) {
  const lines = [
    `        "inputMicroUsdPer1M": ${entry.inputMicroUsdPer1M},`,
    `        "outputMicroUsdPer1M": ${entry.outputMicroUsdPer1M},`,
    `        "cacheReadMicroUsdPer1M": ${entry.cacheReadMicroUsdPer1M},`,
    `        "cacheWriteMicroUsdPer1M": ${entry.cacheWriteMicroUsdPer1M},`,
    `        "reasoningMicroUsdPer1M": ${entry.reasoningMicroUsdPer1M},`,
  ];
  if (entry.fallbackModel !== undefined) {
    lines.push(`        "fallbackModel": ${JSON.stringify(entry.fallbackModel)},`);
  }
  if (entry.longContextThresholdTokens !== undefined) {
    lines.push(`        "longContextThresholdTokens": ${entry.longContextThresholdTokens},`);
  }
  if (entry.longContextInputMultiplierBps !== undefined) {
    lines.push(`        "longContextInputMultiplierBps": ${entry.longContextInputMultiplierBps},`);
  }
  if (entry.longContextOutputMultiplierBps !== undefined) {
    lines.push(`        "longContextOutputMultiplierBps": ${entry.longContextOutputMultiplierBps},`);
  }
  return lines.join("\n");
}

export function renderPython(spec) {
  const modelBlocks = Object.entries(spec.models).map(
    ([modelId, entry]) => `    ${JSON.stringify(modelId)}: {\n${renderPythonEntry(entry)}\n    },`,
  );
  return [
    "# Generated by scripts/sync-rate-cards.mjs from spec/default-rate-card.json.",
    "# Do not edit by hand.",
    '"""Default model rate card (micro-USD per 1M tokens)."""',
    "",
    "from __future__ import annotations",
    "",
    `RATE_CARD_AS_OF: str = ${JSON.stringify(spec.asOf)}`,
    "",
    "DEFAULT_RATE_CARD: dict[str, dict[str, object]] = {",
    ...modelBlocks,
    "}",
    "",
  ].join("\n");
}

function renderCSharpEntry(entry) {
  const lines = [
    `            InputMicroUsdPer1M: ${entry.inputMicroUsdPer1M}L,`,
    `            OutputMicroUsdPer1M: ${entry.outputMicroUsdPer1M}L,`,
    `            CacheReadMicroUsdPer1M: ${entry.cacheReadMicroUsdPer1M}L,`,
    `            CacheWriteMicroUsdPer1M: ${entry.cacheWriteMicroUsdPer1M}L,`,
    `            ReasoningMicroUsdPer1M: ${entry.reasoningMicroUsdPer1M}L`,
  ];
  if (entry.fallbackModel !== undefined) {
    lines[lines.length - 1] += ",";
    lines.push(`            FallbackModel: ${JSON.stringify(entry.fallbackModel)}`);
  }
  if (entry.longContextThresholdTokens !== undefined) {
    lines[lines.length - 1] += ",";
    lines.push(`            LongContextThresholdTokens: ${entry.longContextThresholdTokens}L`);
  }
  if (entry.longContextInputMultiplierBps !== undefined) {
    lines[lines.length - 1] += ",";
    lines.push(`            LongContextInputMultiplierBps: ${entry.longContextInputMultiplierBps}L`);
  }
  if (entry.longContextOutputMultiplierBps !== undefined) {
    lines[lines.length - 1] += ",";
    lines.push(`            LongContextOutputMultiplierBps: ${entry.longContextOutputMultiplierBps}L`);
  }
  return lines.join("\n");
}

export function renderCSharp(spec) {
  const modelBlocks = Object.entries(spec.models).map(
    ([modelId, entry]) =>
      `        [${JSON.stringify(modelId)}] = new RateCardEntry(\n${renderCSharpEntry(entry)}),\n`,
  );
  return [
    "// <auto-generated>",
    "// Generated by scripts/sync-rate-cards.mjs from spec/default-rate-card.json. Do not edit by hand.",
    "// </auto-generated>",
    "#nullable enable",
    "",
    "using System;",
    "using System.Collections.Frozen;",
    "using System.Collections.Generic;",
    "",
    "namespace MeterHold.Sdk;",
    "",
    "/// <summary>",
    "/// Per-model list pricing expressed in integer micro-USD per 1,000,000 tokens.",
    "/// </summary>",
    "/// <param name=\"InputMicroUsdPer1M\">Input token price in micro-USD per 1M tokens.</param>",
    "/// <param name=\"OutputMicroUsdPer1M\">Output token price in micro-USD per 1M tokens.</param>",
    "/// <param name=\"CacheReadMicroUsdPer1M\">Prompt cache-read token price in micro-USD per 1M tokens.</param>",
    "/// <param name=\"CacheWriteMicroUsdPer1M\">Prompt cache-write token price in micro-USD per 1M tokens.</param>",
    "/// <param name=\"ReasoningMicroUsdPer1M\">Reasoning token price in micro-USD per 1M tokens.</param>",
    "/// <param name=\"FallbackModel\">Optional lower-cost fallback model used on throttle or cap overflow.</param>",
    "/// <param name=\"LongContextThresholdTokens\">Optional context token threshold triggering long-context multipliers.</param>",
    "/// <param name=\"LongContextInputMultiplierBps\">Optional input/cache multiplier in basis points (10000 = 1.0x).</param>",
    "/// <param name=\"LongContextOutputMultiplierBps\">Optional output/reasoning multiplier in basis points (10000 = 1.0x).</param>",
    "public sealed record RateCardEntry(",
    "    long InputMicroUsdPer1M,",
    "    long OutputMicroUsdPer1M,",
    "    long CacheReadMicroUsdPer1M,",
    "    long CacheWriteMicroUsdPer1M,",
    "    long ReasoningMicroUsdPer1M,",
    "    string? FallbackModel = null,",
    "    long? LongContextThresholdTokens = null,",
    "    long? LongContextInputMultiplierBps = null,",
    "    long? LongContextOutputMultiplierBps = null);",
    "",
    "/// <summary>",
    "/// Default MeterHold model rate card synchronized from <c>spec/default-rate-card.json</c>.",
    "/// </summary>",
    "public static class DefaultRateCard",
    "{",
    "    /// <summary>",
    "    /// List-price effective date (<c>YYYY-MM-DD</c>) for <see cref=\"Models\"/>.",
    "    /// </summary>",
    `    public const string AsOf = ${JSON.stringify(spec.asOf)};`,
    "",
    "    /// <summary>",
    "    /// Immutable default rate card keyed by canonical model identifier.",
    "    /// </summary>",
    "    public static IReadOnlyDictionary<string, RateCardEntry> Models { get; } =",
    "        new Dictionary<string, RateCardEntry>(StringComparer.Ordinal)",
    "        {",
    ...modelBlocks.map((b) => b.trimEnd()),
    "        }.ToFrozenDictionary(StringComparer.Ordinal);",
    "}",
    "",
  ].join("\n");
}

function normalizeLf(content) {
  return content.replace(/\r\n/g, "\n");
}

function runCli() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check");
  if (args.some((arg) => arg !== "--check")) {
    console.error(`unknown argument(s): ${args.filter((arg) => arg !== "--check").join(" ")}`);
    process.exit(1);
  }

  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const specPath = path.join(rootDir, "spec", "default-rate-card.json");
  const spec = JSON.parse(readFileSync(specPath, "utf8"));
  validateSpec(spec);

  const targets = [
    {
      relPath: "packages/core/src/domain/default-rate-card.generated.ts",
      absPath: path.join(rootDir, "packages", "core", "src", "domain", "default-rate-card.generated.ts"),
      expected: renderCoreTypeScript(spec),
    },
    {
      relPath: "packages/sdk/src/default-rate-card.generated.ts",
      absPath: path.join(rootDir, "packages", "sdk", "src", "default-rate-card.generated.ts"),
      expected: renderSdkTypeScript(spec),
    },
    {
      relPath: "packages/python/src/meterhold/_default_rate_card.py",
      absPath: path.join(rootDir, "packages", "python", "src", "meterhold", "_default_rate_card.py"),
      expected: renderPython(spec),
    },
    {
      relPath: "packages/dotnet/src/MeterHold.Sdk/DefaultRateCard.Generated.cs",
      absPath: path.join(
        rootDir,
        "packages",
        "dotnet",
        "src",
        "MeterHold.Sdk",
        "DefaultRateCard.Generated.cs",
      ),
      expected: renderCSharp(spec),
    },
  ];

  if (checkOnly) {
    let drifted = false;
    for (const target of targets) {
      if (!existsSync(target.absPath)) {
        console.error(`rate-card drift: ${target.relPath} is missing`);
        drifted = true;
        continue;
      }
      const current = normalizeLf(readFileSync(target.absPath, "utf8"));
      if (current !== target.expected) {
        console.error(
          `rate-card drift: ${target.relPath} is out of sync with spec/default-rate-card.json (run \`pnpm sync:rate-cards\`)`,
        );
        drifted = true;
      }
    }
    if (drifted) {
      process.exit(1);
    }
    console.log("rate cards in sync");
  } else {
    for (const target of targets) {
      mkdirSync(path.dirname(target.absPath), { recursive: true });
      writeFileSync(target.absPath, target.expected, "utf8");
      console.log(`wrote ${target.relPath}`);
    }
  }
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli();
}
