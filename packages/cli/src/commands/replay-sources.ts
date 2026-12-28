import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import type { RateCard } from "@meterhold/core";
import {
  LogRecordNormalizerChain,
  isRecord,
  parseCsvLine,
  type NormalizedRecord,
} from "./replay-parsers.js";
import { buildSampleReplayRecords } from "./replay-sample.js";

export const MAX_JSON_ARRAY_BYTES = 64 * 1024 * 1024;

export type ReplaySourceOutcome = { ok: true } | { ok: false; error: string };

export interface ReplayRecordSource {
  readonly kind: "sample" | "jsonl" | "csv" | "json-array";
  stream(
    rateCard: RateCard,
    onRecord: (record: NormalizedRecord) => void,
    onSkip: () => void,
    normalizer?: LogRecordNormalizerChain,
  ): Promise<ReplaySourceOutcome>;
}

export class SampleRecordSource implements ReplayRecordSource {
  readonly kind = "sample" as const;
  readonly #lines: readonly string[];

  constructor(lines?: readonly string[]) {
    this.#lines = lines ?? buildSampleReplayRecords();
  }

  async stream(
    rateCard: RateCard,
    onRecord: (record: NormalizedRecord) => void,
    onSkip: () => void,
    normalizer = new LogRecordNormalizerChain(),
  ): Promise<ReplaySourceOutcome> {
    for (const rawLine of this.#lines) {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed) as unknown;
      } catch {
        onSkip();
        continue;
      }
      const normalized = normalizer.normalize(parsed, rateCard);
      if (!normalized) {
        onSkip();
        continue;
      }
      onRecord(normalized);
    }
    return { ok: true };
  }
}

export class JsonlRecordSource implements ReplayRecordSource {
  readonly kind = "jsonl" as const;
  readonly #filePath: string;

  constructor(filePath: string) {
    this.#filePath = filePath;
  }

  async stream(
    rateCard: RateCard,
    onRecord: (record: NormalizedRecord) => void,
    onSkip: () => void,
    normalizer = new LogRecordNormalizerChain(),
  ): Promise<ReplaySourceOutcome> {
    const rl = createInterface({
      input: createReadStream(this.#filePath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const rawLine of rl) {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed) as unknown;
      } catch {
        onSkip();
        continue;
      }
      const normalized = normalizer.normalize(parsed, rateCard);
      if (!normalized) {
        onSkip();
        continue;
      }
      onRecord(normalized);
    }
    return { ok: true };
  }
}

const FORBIDDEN_ROW_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export class CsvRecordSource implements ReplayRecordSource {
  readonly kind = "csv" as const;
  readonly #filePath: string;

  constructor(filePath: string) {
    this.#filePath = filePath;
  }

  async stream(
    rateCard: RateCard,
    onRecord: (record: NormalizedRecord) => void,
    onSkip: () => void,
    normalizer = new LogRecordNormalizerChain(),
  ): Promise<ReplaySourceOutcome> {
    const rl = createInterface({
      input: createReadStream(this.#filePath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    let headers: string[] | undefined;
    let isFirstLine = true;
    for await (const rawLine of rl) {
      const line = isFirstLine ? rawLine.replace(/^\uFEFF/, "") : rawLine;
      isFirstLine = false;
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const cols = parseCsvLine(line);
      if (!cols) {
        onSkip();
        continue;
      }
      if (!headers) {
        headers = cols.map((col) => col.trim());
        continue;
      }
      const rowObj: Record<string, unknown> = {};
      for (let i = 0; i < headers.length; i += 1) {
        const key = headers[i];
        if (key && key.length > 0 && !FORBIDDEN_ROW_KEYS.has(key)) {
          rowObj[key] = cols[i] ?? "";
        }
      }
      const normalized = normalizer.normalize(rowObj, rateCard);
      if (!normalized) {
        onSkip();
        continue;
      }
      onRecord(normalized);
    }
    return { ok: true };
  }
}

export class JsonArrayRecordSource implements ReplayRecordSource {
  readonly kind = "json-array" as const;
  readonly #filePath: string;
  readonly #maxBytes: number;

  constructor(filePath: string, maxBytes = MAX_JSON_ARRAY_BYTES) {
    this.#filePath = filePath;
    this.#maxBytes = maxBytes;
  }

  async stream(
    rateCard: RateCard,
    onRecord: (record: NormalizedRecord) => void,
    onSkip: () => void,
    normalizer = new LogRecordNormalizerChain(),
  ): Promise<ReplaySourceOutcome> {
    const st = await stat(this.#filePath);
    if (st.size > this.#maxBytes) {
      return {
        ok: false,
        error: `JSON array replay file exceeds 64 MB limit (${st.size} bytes); stream .jsonl or .csv instead\n`,
      };
    }

    const raw = await readFile(this.#filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return { ok: false, error: `Invalid JSON file: ${this.#filePath}\n` };
    }
    const items: unknown[] = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.records)
        ? parsed.records
        : isRecord(parsed) && Array.isArray(parsed.logs)
          ? parsed.logs
          : [parsed];

    for (const item of items) {
      const normalized = normalizer.normalize(item, rateCard);
      if (!normalized) {
        onSkip();
        continue;
      }
      onRecord(normalized);
    }
    return { ok: true };
  }
}

export async function createFileRecordSource(
  filePath: string,
): Promise<{ ok: true; source: ReplayRecordSource } | { ok: false; error: string }> {
  let fileSize = 0;
  try {
    const st = await stat(filePath);
    if (!st.isFile()) {
      return { ok: false, error: `Replay input is not a file: ${filePath}\n` };
    }
    fileSize = st.size;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `Failed to read replay file ${filePath}: ${msg}\n` };
  }

  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".json" && fileSize > MAX_JSON_ARRAY_BYTES) {
    return {
      ok: false,
      error: `JSON array replay file exceeds 64 MB limit (${fileSize} bytes); stream .jsonl or .csv instead\n`,
    };
  }

  if (ext === ".csv") {
    return { ok: true, source: new CsvRecordSource(filePath) };
  }
  if (ext === ".json") {
    return { ok: true, source: new JsonArrayRecordSource(filePath) };
  }
  return { ok: true, source: new JsonlRecordSource(filePath) };
}
