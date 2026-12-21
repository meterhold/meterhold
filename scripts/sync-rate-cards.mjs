import { existsSync, readFileSync, writeFileSync } from "node:fs";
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

function validateSpec(spec) {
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

function renderEntry(entry) {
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

function renderTypeScript(spec) {
  const modelBlocks = Object.entries(spec.models).map(
    ([modelId, entry]) => `  ${JSON.stringify(modelId)}: {\n${renderEntry(entry)}\n  },`,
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

function normalizeLf(content) {
  return content.replace(/\r\n/g, "\n");
}

const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
if (args.some((arg) => arg !== "--check")) {
  console.error(`unknown argument(s): ${args.filter((arg) => arg !== "--check").join(" ")}`);
  process.exit(1);
}

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const specPath = path.join(rootDir, "spec", "default-rate-card.json");
const tsOutPath = path.join(rootDir, "packages", "core", "src", "domain", "default-rate-card.generated.ts");

const spec = JSON.parse(readFileSync(specPath, "utf8"));
validateSpec(spec);
const expectedTs = renderTypeScript(spec);

if (checkOnly) {
  if (!existsSync(tsOutPath)) {
    console.error("rate-card drift: packages/core/src/domain/default-rate-card.generated.ts is missing");
    process.exit(1);
  }
  const currentTs = normalizeLf(readFileSync(tsOutPath, "utf8"));
  if (currentTs !== expectedTs) {
    console.error(
      "rate-card drift: packages/core/src/domain/default-rate-card.generated.ts is out of sync with spec/default-rate-card.json (run `pnpm sync:rate-cards`)",
    );
    process.exit(1);
  }
  console.log("rate cards in sync");
} else {
  writeFileSync(tsOutPath, expectedTs, "utf8");
  console.log("wrote packages/core/src/domain/default-rate-card.generated.ts");
}
