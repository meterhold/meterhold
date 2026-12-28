import {
  CostCategorySchema,
  STEP_FINGERPRINT_PATTERN,
  lookupRate,
  sha256Hex,
  type CostCategory,
  type RateCard,
} from "@meterhold/core";

export interface NormalizedRecord {
  timestamp: Date;
  tenantId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  explicitMicroUsd?: number;
  hasTokens: boolean;
  runId?: string;
  runHardCapMicroUsd?: number;
  stepFingerprint?: string;
  costCategory?: CostCategory;
}

export interface LogFormatParser {
  readonly name: string;
  canParse(raw: Record<string, unknown>): boolean;
  parse(raw: Record<string, unknown>, rateCard: RateCard): NormalizedRecord | null;
}

function hasDefinedProp(obj: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(obj, key) && obj[key] !== undefined;
}

function hasNonEmptyProp(obj: Record<string, unknown>, key: string): boolean {
  if (!Object.hasOwn(obj, key)) return false;
  const val = obj[key];
  return val !== undefined && val !== null && val !== "";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringifiedJsonRecord(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    return isRecord(JSON.parse(trimmed));
  } catch {
    return false;
  }
}

function extractRecord(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isRecord(parsed)) return parsed;
      } catch {
        return {};
      }
    }
  }
  return {};
}

function firstDefined(values: readonly unknown[]): unknown {
  for (const val of values) {
    if (val !== undefined && val !== null && val !== "") return val;
  }
  return undefined;
}

function firstNonEmptyString(values: readonly unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function parseOptionalInt(raw: unknown): number | undefined | "invalid" {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return "invalid";
    return Math.round(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) return "invalid";
    return Math.round(num);
  }
  return "invalid";
}

function parseOptionalFloat(raw: unknown): number | undefined | "invalid" {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return "invalid";
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) return "invalid";
    return num;
  }
  return "invalid";
}

function normalizeStepFingerprint(rawStep: string | undefined): string | undefined {
  if (rawStep === undefined) return undefined;
  return STEP_FINGERPRINT_PATTERN.test(rawStep) ? rawStep : sha256Hex(rawStep).slice(0, 32);
}

function parseCostCategory(
  raw: Record<string, unknown>,
  metadata: Record<string, unknown>,
): CostCategory | undefined {
  const rawCategory = firstNonEmptyString([
    raw.costCategory,
    raw.cost_category,
    metadata.costCategory,
    metadata.cost_category,
  ]);
  if (rawCategory === undefined) return undefined;
  const parsed = CostCategorySchema.safeParse(rawCategory.toUpperCase());
  return parsed.success ? parsed.data : undefined;
}

interface AssembleParams {
  timestamp: Date | null;
  tenantId: string | undefined;
  rawModel: string | undefined;
  rateCard: RateCard;
  inTok: number | undefined | "invalid";
  outTok: number | undefined | "invalid";
  cacheRead: number | undefined | "invalid";
  cacheWrite: number | undefined | "invalid";
  reasoning: number | undefined | "invalid";
  actualMicroCandidates: readonly unknown[];
  spendUsdCandidates: readonly unknown[];
  runId: string | undefined;
  rawRunCapCandidates: readonly unknown[];
  rawStep: string | undefined;
  costCategory: CostCategory | undefined;
}

function assembleNormalizedRecord(params: AssembleParams): NormalizedRecord | null {
  if (!params.timestamp || !params.tenantId || !params.rawModel) return null;
  if (
    params.inTok === "invalid" ||
    params.outTok === "invalid" ||
    params.cacheRead === "invalid" ||
    params.cacheWrite === "invalid" ||
    params.reasoning === "invalid"
  ) {
    return null;
  }

  const actualMicro = parseOptionalInt(firstDefined(params.actualMicroCandidates));
  const spendFloat = parseOptionalFloat(firstDefined(params.spendUsdCandidates));
  if (actualMicro === "invalid" || spendFloat === "invalid") return null;

  const explicitMicroUsd =
    actualMicro !== undefined
      ? actualMicro
      : spendFloat !== undefined
        ? Math.round(spendFloat * 1_000_000)
        : undefined;

  const model = normalizeModelId(params.rawModel, params.rateCard);
  const hasKnownRate = lookupRate(params.rateCard, model) !== undefined;
  const hasAnyTokenField =
    params.inTok !== undefined ||
    params.outTok !== undefined ||
    params.cacheRead !== undefined ||
    params.cacheWrite !== undefined ||
    params.reasoning !== undefined;

  if (!hasKnownRate && explicitMicroUsd === undefined) {
    return null;
  }
  if (hasKnownRate && !hasAnyTokenField && explicitMicroUsd === undefined) {
    return null;
  }

  const rawRunCap = parseOptionalInt(firstDefined(params.rawRunCapCandidates));
  if (rawRunCap === "invalid") return null;

  const stepFingerprint = normalizeStepFingerprint(params.rawStep);

  return {
    timestamp: params.timestamp,
    tenantId: params.tenantId,
    model,
    inputTokens: params.inTok ?? 0,
    outputTokens: params.outTok ?? 0,
    cacheReadTokens: params.cacheRead ?? 0,
    cacheWriteTokens: params.cacheWrite ?? 0,
    reasoningTokens: params.reasoning ?? 0,
    hasTokens: hasAnyTokenField,
    ...(explicitMicroUsd === undefined ? {} : { explicitMicroUsd }),
    ...(params.runId === undefined ? {} : { runId: params.runId }),
    ...(rawRunCap !== undefined && rawRunCap > 0 ? { runHardCapMicroUsd: rawRunCap } : {}),
    ...(stepFingerprint === undefined ? {} : { stepFingerprint }),
    ...(params.costCategory === undefined ? {} : { costCategory: params.costCategory }),
  };
}

/**
 * Parses OpenAI Usage CSV exports, Organization Usage API completions objects,
 * and Chat Completions / Responses JSONL logs, subtracting inclusive cached tokens
 * (`Math.max(0, rawInput - cachedRead)`) so uncached + cached tokens stay disjoint.
 */
export class OpenAiUsageParser implements LogFormatParser {
  readonly name = "openai-usage";

  canParse(raw: Record<string, unknown>): boolean {
    if (
      isRecord(raw.usageDetails) ||
      isStringifiedJsonRecord(raw.usageDetails) ||
      isRecord(raw.usage_details) ||
      isStringifiedJsonRecord(raw.usage_details) ||
      hasNonEmptyProp(raw, "observationId") ||
      hasNonEmptyProp(raw, "observation_id")
    ) {
      return false;
    }

    if (
      raw.object === "organization.usage.completions.result" ||
      hasNonEmptyProp(raw, "snapshot_id") ||
      hasNonEmptyProp(raw, "n_context_tokens_total") ||
      hasNonEmptyProp(raw, "n_generated_tokens_total") ||
      hasNonEmptyProp(raw, "n_cached_context_tokens_total") ||
      hasNonEmptyProp(raw, "input_cached_tokens") ||
      hasNonEmptyProp(raw, "input_uncached_tokens") ||
      hasNonEmptyProp(raw, "aggregation_timestamp")
    ) {
      return true;
    }

    const usage = extractRecord(raw.usage);
    const promptDetails = extractRecord(
      firstDefined([raw.prompt_tokens_details, usage.prompt_tokens_details]),
    );
    const inputDetails = extractRecord(
      firstDefined([raw.input_tokens_details, usage.input_tokens_details]),
    );
    if (
      hasNonEmptyProp(promptDetails, "cached_tokens") ||
      hasNonEmptyProp(inputDetails, "cached_tokens") ||
      hasNonEmptyProp(usage, "input_cached_tokens") ||
      hasNonEmptyProp(usage, "input_uncached_tokens") ||
      hasNonEmptyProp(usage, "prompt_tokens")
    ) {
      return true;
    }

    const cacheCreation = extractRecord(firstDefined([raw.cache_creation, usage.cache_creation]));
    const hasOpenAiOrgFields =
      hasNonEmptyProp(raw, "organization_id") || hasNonEmptyProp(raw, "num_model_requests");
    const hasAnthropicDisjointFields =
      hasNonEmptyProp(raw, "workspace_id") ||
      hasNonEmptyProp(raw, "workspaceId") ||
      hasNonEmptyProp(raw, "bucket_start_time") ||
      hasNonEmptyProp(raw, "bucket_end_time") ||
      hasNonEmptyProp(raw, "cache_creation_input_tokens") ||
      hasNonEmptyProp(raw, "cache_read_input_tokens") ||
      hasNonEmptyProp(usage, "cache_creation_input_tokens") ||
      hasNonEmptyProp(usage, "cache_read_input_tokens") ||
      hasNonEmptyProp(cacheCreation, "ephemeral_5m_input_tokens") ||
      hasNonEmptyProp(cacheCreation, "ephemeral_1h_input_tokens");

    return hasOpenAiOrgFields && !hasAnthropicDisjointFields;
  }

  parse(raw: Record<string, unknown>, rateCard: RateCard): NormalizedRecord | null {
    const metadata = extractRecord(raw.metadata);
    const usageObj = extractRecord(raw.usage);
    const promptDetails = extractRecord(
      firstDefined([raw.prompt_tokens_details, usageObj.prompt_tokens_details]),
    );
    const inputDetails = extractRecord(
      firstDefined([raw.input_tokens_details, usageObj.input_tokens_details]),
    );
    const completionDetails = extractRecord(
      firstDefined([raw.completion_tokens_details, usageObj.completion_tokens_details]),
    );
    const outputDetails = extractRecord(
      firstDefined([raw.output_tokens_details, usageObj.output_tokens_details]),
    );
    const amountObj = extractRecord(raw.amount);

    const timestamp = parseUtcTimestamp(
      raw.timestamp ??
        raw.aggregation_timestamp ??
        raw.start_time ??
        raw.startTime ??
        raw.created_at ??
        raw.created ??
        raw.date ??
        raw.time,
    );

    const hasUngroupedExportEnvelope =
      raw.object === "organization.usage.completions.result" ||
      hasDefinedProp(raw, "aggregation_timestamp") ||
      hasDefinedProp(raw, "project_id") ||
      hasDefinedProp(raw, "organization_id");

    const tenantId =
      firstNonEmptyString([
        raw.tenantId,
        raw.tenant_id,
        raw.project_id,
        raw.projectId,
        raw.team_id,
        metadata.tenantId,
        metadata.tenant_id,
        metadata.user_api_key_team_id,
        raw.user_id,
        raw.userId,
        raw.end_user,
        raw.user,
        raw.api_key_id,
        raw.apiKeyId,
        raw.organization_id,
        raw.org_id,
      ]) ?? (hasUngroupedExportEnvelope ? "openai-default" : undefined);

    const rawModel = firstNonEmptyString([
      raw.model,
      raw.snapshot_id,
      raw.model_id,
      raw.modelId,
    ]);

    let inTok: number | undefined | "invalid";
    let cacheRead: number | undefined | "invalid";

    if (firstDefined([raw.n_context_tokens_total]) !== undefined) {
      const rawIn = parseOptionalInt(raw.n_context_tokens_total);
      const rawCached = parseOptionalInt(raw.n_cached_context_tokens_total);
      if (rawIn === "invalid" || rawCached === "invalid") return null;
      inTok = rawIn !== undefined ? Math.max(0, rawIn - (rawCached ?? 0)) : undefined;
      cacheRead = rawCached;
    } else if (
      firstDefined([raw.input_uncached_tokens, usageObj.input_uncached_tokens]) !== undefined &&
      firstDefined([raw.input_tokens, usageObj.input_tokens]) === undefined
    ) {
      inTok = parseOptionalInt(
        firstDefined([raw.input_uncached_tokens, usageObj.input_uncached_tokens]),
      );
      cacheRead = parseOptionalInt(
        firstDefined([
          raw.input_cached_tokens,
          usageObj.input_cached_tokens,
          inputDetails.cached_tokens,
        ]),
      );
    } else if (firstDefined([raw.input_tokens, usageObj.input_tokens]) !== undefined) {
      const rawIn = parseOptionalInt(firstDefined([raw.input_tokens, usageObj.input_tokens]));
      const inclusiveCached = parseOptionalInt(
        firstDefined([
          raw.input_cached_tokens,
          usageObj.input_cached_tokens,
          inputDetails.cached_tokens,
        ]),
      );
      if (rawIn === "invalid" || inclusiveCached === "invalid") return null;
      if (inclusiveCached !== undefined) {
        inTok = rawIn !== undefined ? Math.max(0, rawIn - inclusiveCached) : undefined;
        cacheRead = inclusiveCached;
      } else {
        inTok = rawIn;
        cacheRead = parseOptionalInt(
          firstDefined([raw.cacheReadTokens, raw.cache_read_input_tokens]),
        );
      }
    } else if (firstDefined([raw.prompt_tokens, usageObj.prompt_tokens]) !== undefined) {
      const rawIn = parseOptionalInt(firstDefined([raw.prompt_tokens, usageObj.prompt_tokens]));
      const inclusiveCached = parseOptionalInt(
        firstDefined([
          promptDetails.cached_tokens,
          raw.input_cached_tokens,
          raw.n_cached_context_tokens_total,
        ]),
      );
      if (rawIn === "invalid" || inclusiveCached === "invalid") return null;
      if (inclusiveCached !== undefined) {
        inTok = rawIn !== undefined ? Math.max(0, rawIn - inclusiveCached) : undefined;
        cacheRead = inclusiveCached;
      } else {
        inTok = rawIn;
        cacheRead = parseOptionalInt(
          firstDefined([raw.cacheReadTokens, raw.cache_read_input_tokens]),
        );
      }
    } else {
      inTok = parseOptionalInt(raw.inputTokens);
      cacheRead = parseOptionalInt(
        firstDefined([
          raw.cacheReadTokens,
          raw.input_cached_tokens,
          raw.n_cached_context_tokens_total,
          promptDetails.cached_tokens,
          inputDetails.cached_tokens,
        ]),
      );
    }

    const outTok = parseOptionalInt(
      firstDefined([
        raw.outputTokens,
        raw.n_generated_tokens_total,
        raw.output_tokens,
        raw.completion_tokens,
        usageObj.output_tokens,
        usageObj.completion_tokens,
      ]),
    );
    const cacheWrite = parseOptionalInt(
      firstDefined([
        raw.cacheWriteTokens,
        raw.cache_creation_input_tokens,
        raw.cache_write_input_tokens,
      ]),
    );
    const reasoning = parseOptionalInt(
      firstDefined([
        raw.reasoningTokens,
        raw.reasoning_tokens,
        completionDetails.reasoning_tokens,
        outputDetails.reasoning_tokens,
      ]),
    );

    const runId = firstNonEmptyString([
      raw.runId,
      raw.run_id,
      raw.session_id,
      metadata.runId,
      metadata.run_id,
      metadata.session_id,
    ]);
    const rawStep = firstNonEmptyString([
      raw.stepFingerprint,
      raw.step_fingerprint,
      metadata.stepFingerprint,
      metadata.step_fingerprint,
      metadata.tool_call_fingerprint,
      raw.toolName,
      metadata.tool_name,
    ]);

    return assembleNormalizedRecord({
      timestamp,
      tenantId,
      rawModel,
      rateCard,
      inTok,
      outTok,
      cacheRead,
      cacheWrite,
      reasoning,
      actualMicroCandidates: [raw.actualMicroUsd, raw.actual_micro_usd],
      spendUsdCandidates: [
        raw.spendUsd,
        raw.spend_usd,
        raw.cost_usd,
        raw.amount_value,
        amountObj.value,
        raw.spend,
      ],
      runId,
      rawRunCapCandidates: [raw.runHardCapMicroUsd, metadata.runHardCapMicroUsd],
      rawStep,
      costCategory: parseCostCategory(raw, metadata),
    });
  }
}

/**
 * Parses Langfuse observation JSONL/CSV exports (`GENERATION` and `TOOL` spans),
 * mapping `usageDetails` / `usage`, `calculatedTotalCost`, `traceId -> runId`,
 * and observation `name -> stepFingerprint` without misinterpreting prompt/output
 * payloads on `raw.input` / `raw.output` as token counts.
 */
export class LangfuseObservationParser implements LogFormatParser {
  readonly name = "langfuse-observation";

  canParse(raw: Record<string, unknown>): boolean {
    if (
      isRecord(raw.usageDetails) ||
      isStringifiedJsonRecord(raw.usageDetails) ||
      isRecord(raw.usage_details) ||
      isStringifiedJsonRecord(raw.usage_details) ||
      hasDefinedProp(raw, "calculatedTotalCost") ||
      hasDefinedProp(raw, "calculated_total_cost") ||
      hasDefinedProp(raw, "observationId") ||
      hasDefinedProp(raw, "observation_id")
    ) {
      return true;
    }

    const hasTraceId = hasDefinedProp(raw, "traceId") || hasDefinedProp(raw, "trace_id");
    if (!hasTraceId) return false;
    return (
      raw.type === "GENERATION" ||
      raw.type === "TOOL" ||
      raw.type === "AGENT" ||
      raw.type === "SPAN" ||
      hasDefinedProp(raw, "parentObservationId") ||
      hasDefinedProp(raw, "parent_observation_id")
    );
  }

  parse(raw: Record<string, unknown>, rateCard: RateCard): NormalizedRecord | null {
    const metadata = extractRecord(raw.metadata);
    const usageDetails = extractRecord(raw.usageDetails ?? raw.usage_details);
    const usage = extractRecord(raw.usage);

    const timestamp = parseUtcTimestamp(
      raw.startTime ??
        raw.start_time ??
        raw.timestamp ??
        raw.createdAt ??
        raw.created_at ??
        raw.time,
    );

    const tenantId = firstNonEmptyString([
      raw.tenantId,
      raw.tenant_id,
      metadata.tenantId,
      metadata.tenant_id,
      raw.userId,
      raw.user_id,
      raw.sessionId,
      raw.session_id,
      raw.projectId,
      raw.project_id,
      metadata.userId,
      metadata.user_id,
      metadata.team_id,
    ]);

    const rawModel = firstNonEmptyString([
      raw.model,
      raw.providedModelName,
      raw.provided_model_name,
      raw.modelId,
      raw.model_id,
      raw.type === "TOOL" ? raw.name : undefined,
    ]);

    const inTok = parseOptionalInt(
      firstDefined([
        usageDetails.input,
        usageDetails.input_tokens,
        usageDetails.promptTokens,
        usageDetails.prompt_tokens,
        usageDetails.inputTokens,
        usage.input,
        usage.promptTokens,
        usage.input_tokens,
        raw.inputTokens,
        raw.prompt_tokens,
        raw.input_tokens,
      ]),
    );
    const outTok = parseOptionalInt(
      firstDefined([
        usageDetails.output,
        usageDetails.output_tokens,
        usageDetails.completionTokens,
        usageDetails.completion_tokens,
        usageDetails.outputTokens,
        usage.output,
        usage.completionTokens,
        usage.output_tokens,
        raw.outputTokens,
        raw.completion_tokens,
        raw.output_tokens,
      ]),
    );
    const cacheRead = parseOptionalInt(
      firstDefined([
        usageDetails.cache_read_input_tokens,
        usageDetails.cacheReadTokens,
        usageDetails.cachedTokens,
        usageDetails.cached_tokens,
        usageDetails.input_cached_tokens,
        usage.cache_read_input_tokens,
        usage.cachedTokens,
        raw.cacheReadTokens,
        raw.cache_read_input_tokens,
      ]),
    );
    const cacheWrite = parseOptionalInt(
      firstDefined([
        usageDetails.cache_creation_input_tokens,
        usageDetails.cacheWriteTokens,
        usageDetails.cache_write_input_tokens,
        usage.cache_creation_input_tokens,
        raw.cacheWriteTokens,
        raw.cache_creation_input_tokens,
      ]),
    );
    const reasoning = parseOptionalInt(
      firstDefined([
        usageDetails.reasoningTokens,
        usageDetails.reasoning_tokens,
        usageDetails.reasoning,
        usage.reasoningTokens,
        raw.reasoningTokens,
        raw.reasoning_tokens,
      ]),
    );

    const runId = firstNonEmptyString([
      raw.runId,
      raw.run_id,
      raw.traceId,
      raw.trace_id,
      raw.sessionId,
      raw.session_id,
      metadata.runId,
      metadata.run_id,
    ]);

    const observationStepName =
      raw.type === "TOOL" || raw.type === "GENERATION" ? raw.name : undefined;
    const rawStep = firstNonEmptyString([
      raw.stepFingerprint,
      raw.step_fingerprint,
      metadata.stepFingerprint,
      metadata.step_fingerprint,
      metadata.tool_call_fingerprint,
      raw.toolName,
      metadata.tool_name,
      observationStepName,
    ]);

    return assembleNormalizedRecord({
      timestamp,
      tenantId,
      rawModel,
      rateCard,
      inTok,
      outTok,
      cacheRead,
      cacheWrite,
      reasoning,
      actualMicroCandidates: [raw.actualMicroUsd, raw.actual_micro_usd],
      spendUsdCandidates: [
        raw.calculatedTotalCost,
        raw.calculated_total_cost,
        raw.totalCost,
        raw.total_cost,
        usage.totalCost,
        raw.spendUsd,
        raw.spend_usd,
        raw.spend,
      ],
      runId,
      rawRunCapCandidates: [raw.runHardCapMicroUsd, metadata.runHardCapMicroUsd],
      rawStep,
      costCategory: parseCostCategory(raw, metadata),
    });
  }
}

/**
 * Parses Anthropic Console / Admin Usage API exports and Messages API logs,
 * keeping `input_tokens`, `cache_read_input_tokens`, and `cache_creation_input_tokens`
 * strictly disjoint and additive.
 */
export class AnthropicUsageParser implements LogFormatParser {
  readonly name = "anthropic-usage";

  canParse(raw: Record<string, unknown>): boolean {
    if (
      isRecord(raw.usageDetails) ||
      isStringifiedJsonRecord(raw.usageDetails) ||
      isRecord(raw.usage_details) ||
      isStringifiedJsonRecord(raw.usage_details) ||
      hasNonEmptyProp(raw, "calculatedTotalCost") ||
      hasNonEmptyProp(raw, "calculated_total_cost") ||
      hasNonEmptyProp(raw, "observationId") ||
      hasNonEmptyProp(raw, "observation_id")
    ) {
      return false;
    }

    const hasLangfuseTraceSpan =
      (hasNonEmptyProp(raw, "traceId") || hasNonEmptyProp(raw, "trace_id")) &&
      (raw.type === "GENERATION" ||
        raw.type === "TOOL" ||
        raw.type === "AGENT" ||
        raw.type === "SPAN" ||
        hasNonEmptyProp(raw, "parentObservationId") ||
        hasNonEmptyProp(raw, "parent_observation_id"));
    if (hasLangfuseTraceSpan) {
      return false;
    }

    if (
      hasNonEmptyProp(raw, "workspace_id") ||
      hasNonEmptyProp(raw, "workspaceId") ||
      hasNonEmptyProp(raw, "bucket_start_time") ||
      hasNonEmptyProp(raw, "bucket_end_time")
    ) {
      return true;
    }

    const usage = extractRecord(raw.usage);
    const promptDetails = extractRecord(
      firstDefined([raw.prompt_tokens_details, usage.prompt_tokens_details]),
    );
    const inputDetails = extractRecord(
      firstDefined([raw.input_tokens_details, usage.input_tokens_details]),
    );
    const hasOpenAiDiscriminators =
      raw.object === "organization.usage.completions.result" ||
      hasNonEmptyProp(raw, "snapshot_id") ||
      hasNonEmptyProp(raw, "n_context_tokens_total") ||
      hasNonEmptyProp(raw, "n_generated_tokens_total") ||
      hasNonEmptyProp(raw, "n_cached_context_tokens_total") ||
      hasNonEmptyProp(raw, "input_cached_tokens") ||
      hasNonEmptyProp(raw, "input_uncached_tokens") ||
      hasNonEmptyProp(raw, "aggregation_timestamp") ||
      hasNonEmptyProp(usage, "input_cached_tokens") ||
      hasNonEmptyProp(usage, "input_uncached_tokens") ||
      hasNonEmptyProp(usage, "prompt_tokens") ||
      hasNonEmptyProp(promptDetails, "cached_tokens") ||
      hasNonEmptyProp(inputDetails, "cached_tokens");
    if (hasOpenAiDiscriminators) {
      return false;
    }

    const cacheCreation = extractRecord(firstDefined([raw.cache_creation, usage.cache_creation]));
    if (
      hasNonEmptyProp(raw, "cache_creation_input_tokens") ||
      hasNonEmptyProp(usage, "cache_creation_input_tokens") ||
      hasNonEmptyProp(usage, "cache_read_input_tokens") ||
      hasNonEmptyProp(cacheCreation, "ephemeral_5m_input_tokens") ||
      hasNonEmptyProp(cacheCreation, "ephemeral_1h_input_tokens")
    ) {
      return true;
    }

    return hasNonEmptyProp(usage, "input_tokens") && hasNonEmptyProp(usage, "output_tokens");
  }

  parse(raw: Record<string, unknown>, rateCard: RateCard): NormalizedRecord | null {
    const metadata = extractRecord(raw.metadata);
    const usage = extractRecord(raw.usage);
    const cacheCreationObj = extractRecord(
      firstDefined([raw.cache_creation, usage.cache_creation]),
    );

    const timestamp = parseUtcTimestamp(
      raw.timestamp ??
        raw.bucket_start_time ??
        raw.start_time ??
        raw.startTime ??
        raw.created_at ??
        raw.createdAt ??
        raw.created ??
        raw.date ??
        raw.time,
    );

    const hasAnthropicBucketEnvelope =
      hasNonEmptyProp(raw, "workspace_id") || hasNonEmptyProp(raw, "bucket_start_time");

    const tenantId =
      firstNonEmptyString([
        raw.tenantId,
        raw.tenant_id,
        raw.team_id,
        raw.workspace_id,
        raw.workspaceId,
        metadata.user_api_key_team_id,
        metadata.tenantId,
        metadata.tenant_id,
        raw.api_key_id,
        raw.apiKeyId,
        raw.end_user,
        raw.user_id,
        raw.userId,
        raw.user,
        metadata.user_api_key_user_id,
        metadata.user_id,
        metadata.userId,
        raw.organization_id,
      ]) ?? (hasAnthropicBucketEnvelope ? "anthropic-default" : undefined);

    const rawModel = firstNonEmptyString([raw.model, raw.model_id, raw.modelId]);

    const inTok = parseOptionalInt(
      firstDefined([raw.inputTokens, raw.input_tokens, usage.input_tokens, raw.prompt_tokens]),
    );
    const outTok = parseOptionalInt(
      firstDefined([
        raw.outputTokens,
        raw.output_tokens,
        usage.output_tokens,
        raw.completion_tokens,
      ]),
    );
    const cacheRead = parseOptionalInt(
      firstDefined([
        raw.cacheReadTokens,
        raw.cache_read_input_tokens,
        usage.cache_read_input_tokens,
        metadata.cache_read_input_tokens,
      ]),
    );

    let cacheWrite = parseOptionalInt(
      firstDefined([
        raw.cacheWriteTokens,
        raw.cache_creation_input_tokens,
        usage.cache_creation_input_tokens,
        raw.cache_write_input_tokens,
        metadata.cache_creation_input_tokens,
      ]),
    );
    if (
      cacheWrite === undefined &&
      (firstDefined([cacheCreationObj.ephemeral_5m_input_tokens]) !== undefined ||
        firstDefined([cacheCreationObj.ephemeral_1h_input_tokens]) !== undefined)
    ) {
      const eph5m = parseOptionalInt(cacheCreationObj.ephemeral_5m_input_tokens);
      const eph1h = parseOptionalInt(cacheCreationObj.ephemeral_1h_input_tokens);
      if (eph5m === "invalid" || eph1h === "invalid") return null;
      cacheWrite = (eph5m ?? 0) + (eph1h ?? 0);
    }

    const reasoning = parseOptionalInt(
      firstDefined([raw.reasoningTokens, raw.reasoning_tokens, usage.reasoning_tokens]),
    );

    const runId = firstNonEmptyString([
      raw.runId,
      raw.run_id,
      raw.session_id,
      metadata.runId,
      metadata.run_id,
      metadata.session_id,
    ]);
    const rawStep = firstNonEmptyString([
      raw.stepFingerprint,
      raw.step_fingerprint,
      metadata.stepFingerprint,
      metadata.step_fingerprint,
      metadata.tool_call_fingerprint,
      raw.toolName,
      metadata.tool_name,
    ]);

    return assembleNormalizedRecord({
      timestamp,
      tenantId,
      rawModel,
      rateCard,
      inTok,
      outTok,
      cacheRead,
      cacheWrite,
      reasoning,
      actualMicroCandidates: [raw.actualMicroUsd, raw.actual_micro_usd],
      spendUsdCandidates: [
        raw.cost_usd,
        raw.amount_usd,
        raw.spendUsd,
        raw.spend_usd,
        raw.spend,
      ],
      runId,
      rawRunCapCandidates: [raw.runHardCapMicroUsd, metadata.runHardCapMicroUsd],
      rawStep,
      costCategory: parseCostCategory(raw, metadata),
    });
  }
}

/**
 * Fallback spend-log parser preserving LiteLLM, AWS Bedrock Model Invocation Log,
 * and MeterHold ledger normalization behavior.
 */
export class GenericSpendLogParser implements LogFormatParser {
  readonly name = "generic-spend-log";

  canParse(_raw: Record<string, unknown>): boolean {
    return true;
  }

  parse(raw: Record<string, unknown>, rateCard: RateCard): NormalizedRecord | null {
    const metadata = extractRecord(raw.metadata);
    const timestamp = parseUtcTimestamp(
      raw.timestamp ?? raw.startTime ?? raw.start_time ?? raw.created_at ?? raw.time,
    );

    const identityObj = isRecord(raw.identity) ? raw.identity : undefined;
    const tenantId = firstNonEmptyString([
      raw.tenantId,
      raw.tenant_id,
      raw.team_id,
      metadata.user_api_key_team_id,
      metadata.tenantId,
      metadata.tenant_id,
      raw.end_user,
      raw.user,
      metadata.user_api_key_user_id,
      typeof raw.identity === "string" ? raw.identity : identityObj?.arn,
      raw.accountId,
      raw.account_id,
    ]);

    const rawModel = firstNonEmptyString([raw.model, raw.modelId, raw.model_id]);
    const inputObj = isRecord(raw.input) ? raw.input : undefined;
    const outputObj = isRecord(raw.output) ? raw.output : undefined;
    const detailsObj = isRecord(raw.completion_tokens_details)
      ? raw.completion_tokens_details
      : undefined;

    const inTok = parseOptionalInt(
      firstDefined([
        raw.inputTokens,
        raw.prompt_tokens,
        raw.input_tokens,
        inputObj?.inputTokenCount,
      ]),
    );
    const outTok = parseOptionalInt(
      firstDefined([
        raw.outputTokens,
        raw.completion_tokens,
        raw.output_tokens,
        outputObj?.outputTokenCount,
      ]),
    );
    const cacheRead = parseOptionalInt(
      firstDefined([
        raw.cacheReadTokens,
        raw.cache_read_input_tokens,
        inputObj?.cacheReadInputTokenCount,
        metadata.cache_read_input_tokens,
      ]),
    );
    const cacheWrite = parseOptionalInt(
      firstDefined([
        raw.cacheWriteTokens,
        raw.cache_creation_input_tokens,
        raw.cache_write_input_tokens,
        inputObj?.cacheWriteInputTokenCount,
        metadata.cache_creation_input_tokens,
      ]),
    );
    const reasoning = parseOptionalInt(
      firstDefined([raw.reasoningTokens, raw.reasoning_tokens, detailsObj?.reasoning_tokens]),
    );

    const runId = firstNonEmptyString([
      raw.runId,
      raw.run_id,
      raw.session_id,
      metadata.runId,
      metadata.run_id,
      metadata.session_id,
    ]);
    const rawStep = firstNonEmptyString([
      raw.stepFingerprint,
      raw.step_fingerprint,
      metadata.stepFingerprint,
      metadata.step_fingerprint,
      metadata.tool_call_fingerprint,
      raw.toolName,
      metadata.tool_name,
    ]);

    return assembleNormalizedRecord({
      timestamp,
      tenantId,
      rawModel,
      rateCard,
      inTok,
      outTok,
      cacheRead,
      cacheWrite,
      reasoning,
      actualMicroCandidates: [raw.actualMicroUsd, raw.actual_micro_usd],
      spendUsdCandidates: [raw.spendUsd, raw.spend_usd, raw.spend],
      runId,
      rawRunCapCandidates: [raw.runHardCapMicroUsd, metadata.runHardCapMicroUsd],
      rawStep,
      costCategory: parseCostCategory(raw, metadata),
    });
  }
}

export class LogRecordNormalizerChain {
  readonly #parsers: readonly LogFormatParser[];

  constructor(parsers?: readonly LogFormatParser[]) {
    this.#parsers =
      parsers ?? [
        new OpenAiUsageParser(),
        new LangfuseObservationParser(),
        new AnthropicUsageParser(),
        new GenericSpendLogParser(),
      ];
  }

  get parsers(): readonly LogFormatParser[] {
    return this.#parsers;
  }

  selectParser(raw: Record<string, unknown>): LogFormatParser | undefined {
    for (const parser of this.#parsers) {
      if (parser.canParse(raw)) {
        return parser;
      }
    }
    return undefined;
  }

  normalize(raw: unknown, rateCard: RateCard): NormalizedRecord | null {
    if (!isRecord(raw)) return null;
    const parser = this.selectParser(raw);
    if (!parser) return null;
    return parser.parse(raw, rateCard);
  }
}

function hasOwnRate(rateCard: RateCard, model: string): boolean {
  return Object.hasOwn(rateCard, model) && rateCard[model] !== undefined;
}

export function normalizeModelId(rawModel: string, rateCard: RateCard): string {
  const trimmed = rawModel.trim();
  if (hasOwnRate(rateCard, trimmed)) return trimmed;

  let candidate = trimmed;
  if (candidate.startsWith("arn:aws:") && candidate.includes("/")) {
    candidate = candidate.slice(candidate.lastIndexOf("/") + 1);
    if (hasOwnRate(rateCard, candidate)) return candidate;
  }

  let slashCandidate = candidate;
  while (slashCandidate.includes("/")) {
    slashCandidate = slashCandidate.slice(slashCandidate.indexOf("/") + 1);
    if (slashCandidate.length === 0) break;
    if (hasOwnRate(rateCard, slashCandidate)) return slashCandidate;
    const nextAttempt = resolveBedrockCandidate(slashCandidate, rateCard);
    if (nextAttempt !== undefined) return nextAttempt;
  }

  const resolved = resolveBedrockCandidate(candidate, rateCard);
  return resolved ?? trimmed;
}

function resolveBedrockCandidate(candidate: string, rateCard: RateCard): string | undefined {
  let current = candidate.replace(/^(?:us|eu|apac|global)\./, "");
  if (hasOwnRate(rateCard, current)) return current;

  current = current.replace(/-v\d+:\d+$/, "").replace(/:\d+$/, "");
  if (hasOwnRate(rateCard, current)) return current;

  current = current.replace(/-\d{4}-\d{2}-\d{2}$/, "").replace(/-\d{8}$/, "");
  if (hasOwnRate(rateCard, current)) return current;

  const dotIdx = current.indexOf(".");
  if (dotIdx > 0) {
    const withoutVendor = current.slice(dotIdx + 1);
    if (hasOwnRate(rateCard, withoutVendor)) return withoutVendor;
  }
  return undefined;
}

export function parseUtcTimestamp(raw: unknown): Date | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw < 1e11 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return null;
    const ms = num < 1e11 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  let normalized = trimmed;
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/i.test(normalized)) {
    normalized = normalized.replace(/^(\d{4}-\d{2}-\d{2})[T ]/i, "$1T");
    if (!/(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(normalized)) {
      normalized = `${normalized}Z`;
    }
  }
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function parseCsvLine(line: string): string[] | null {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
    } else {
      if (ch === '"' && current.length === 0) {
        inQuotes = true;
        i += 1;
        continue;
      }
      if (ch === ",") {
        result.push(current);
        current = "";
        i += 1;
        continue;
      }
      if (ch === "\r") {
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
    }
  }
  if (inQuotes) return null;
  result.push(current);
  return result;
}
