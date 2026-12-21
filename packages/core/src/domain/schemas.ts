import { z } from "zod";
import { canonicalizeJson } from "./canonicalize.js";
import { planDedupe } from "./dedupe-key.js";

export const IDENTIFIER_PATTERN = /^[a-zA-Z0-9_.:-]{1,128}$/;
export const STEP_FINGERPRINT_PATTERN = /^[a-fA-F0-9]{16,64}$/;
export const PERIOD_PATTERN = /^\d{4}-\d{2}$/;
export const MAX_TOKEN_COUNT = 100_000_000;
export const MIN_RESERVATION_LEASE_TTL_SECONDS = 60;
export const MAX_RESERVATION_LEASE_TTL_SECONDS = 900;
export const DEFAULT_RESERVATION_LEASE_TTL_SECONDS = 900;

export const IdentifierSchema = z.string().regex(IDENTIFIER_PATTERN);
export const StepFingerprintSchema = z.string().regex(STEP_FINGERPRINT_PATTERN);
export const TokenCountSchema = z.number().int().nonnegative().max(MAX_TOKEN_COUNT);
export const CostCategorySchema = z.enum(["COGS", "R_AND_D", "EVAL"]);

export const RateCardEntrySchema = z.object({
  inputMicroUsdPer1M: z.number().int().nonnegative(),
  outputMicroUsdPer1M: z.number().int().nonnegative(),
  cacheReadMicroUsdPer1M: z.number().int().nonnegative(),
  cacheWriteMicroUsdPer1M: z.number().int().nonnegative(),
  reasoningMicroUsdPer1M: z.number().int().nonnegative(),
  fallbackModel: IdentifierSchema.optional(),
  longContextThresholdTokens: z.number().int().positive().optional(),
  longContextInputMultiplierBps: z.number().int().positive().optional(),
  longContextOutputMultiplierBps: z.number().int().positive().optional(),
});

export const RateCardSchema = z.record(IdentifierSchema, RateCardEntrySchema);

const reserveObject = z.object({
  tenantId: IdentifierSchema,
  kind: z.enum(["llm", "action"]).optional(),
  actionName: IdentifierSchema.optional(),
  model: IdentifierSchema.optional(),
  maxOutputTokens: TokenCountSchema.optional(),
  maxTokens: TokenCountSchema.optional(),
  estimatedInputTokens: TokenCountSchema.optional().default(0),
  cacheReadTokens: TokenCountSchema.optional().default(0),
  cacheWriteTokens: TokenCountSchema.optional().default(0),
  reasoningTokens: TokenCountSchema.optional().default(0),
  estMicroUsd: z.number().int().nonnegative().optional(),
  idempotencyKey: IdentifierSchema.optional(),
  runId: IdentifierSchema.optional(),
  runHardCapMicroUsd: z.number().int().nonnegative().optional(),
  stepFingerprint: StepFingerprintSchema.optional(),
  maxIdenticalStepRepeats: z.number().int().min(2).max(10).optional().default(3),
  rootRunId: IdentifierSchema.optional(),
  maxRootRunMicroUsd: z.number().int().nonnegative().optional(),
  actionId: IdentifierSchema.optional(),
  toolVendor: IdentifierSchema.optional(),
  args: z.unknown().optional(),
  costCategory: CostCategorySchema.optional(),
  leaseTtlSeconds: z
    .number()
    .int()
    .min(MIN_RESERVATION_LEASE_TTL_SECONDS)
    .max(MAX_RESERVATION_LEASE_TTL_SECONDS)
    .optional(),
  idempotency: z
    .object({
      mode: z.enum(["off", "step", "run"]).optional(),
      stepKey: IdentifierSchema.optional(),
      leaseTtlSeconds: z.number().int().min(1).max(3_600).optional(),
      receiptTtlSeconds: z.number().int().min(60).max(604_800).optional(),
    })
    .optional(),
});

export const ReserveRequestSchema = reserveObject
  .superRefine((val, ctx) => {
    const kind = val.kind ?? "llm";
    if (kind === "action") {
      if (val.actionName === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "actionName is required for an action hold",
          path: ["actionName"],
        });
      }
      if (val.estMicroUsd === undefined || val.estMicroUsd <= 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "estMicroUsd is required for an action hold",
          path: ["estMicroUsd"],
        });
      }
    } else if (val.model === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "model is required",
        path: ["model"],
      });
    } else if (val.maxOutputTokens === undefined && val.maxTokens === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "maxOutputTokens or maxTokens is required",
        path: ["maxOutputTokens"],
      });
    }
    if (
      val.maxOutputTokens !== undefined &&
      val.maxTokens !== undefined &&
      val.maxOutputTokens !== val.maxTokens
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "maxTokens conflicts with maxOutputTokens",
        path: ["maxTokens"],
      });
    }
    const hasRun = val.runId !== undefined;
    const hasRunCap = val.runHardCapMicroUsd !== undefined;
    if (hasRun !== hasRunCap) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "runId and runHardCapMicroUsd must both be set or both omitted",
        path: ["runId"],
      });
    }
    const hasRoot = val.rootRunId !== undefined;
    const hasRootCap = val.maxRootRunMicroUsd !== undefined;
    if (hasRoot !== hasRootCap) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "rootRunId and maxRootRunMicroUsd must both be set or both omitted",
        path: ["rootRunId"],
      });
    }
    if (val.stepFingerprint !== undefined && val.runId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "stepFingerprint requires runId",
        path: ["stepFingerprint"],
      });
    }
    if (val.args !== undefined) {
      try {
        canonicalizeJson(val.args);
      } catch (error) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: error instanceof Error ? error.message : "invalid args",
          path: ["args"],
        });
      }
    }
  })
  .transform((val) => {
    const kind = val.kind ?? "llm";
    const actionName = val.actionName;
    const model = kind === "action" ? (val.model ?? `action:${actionName ?? "unknown"}`) : val.model;
    const maxOutputTokens = val.maxOutputTokens ?? val.maxTokens ?? (kind === "action" ? 0 : undefined);
    if (model === undefined || maxOutputTokens === undefined) {
      throw new Error("reserve fields missing after validation");
    }
    const dedupe = planDedupe({
      tenantId: val.tenantId,
      rootRunId: val.rootRunId,
      toolVendor: val.toolVendor,
      toolName: actionName,
      actionId: val.actionId,
      args: val.args,
      mode: val.idempotency?.mode,
      stepKey: val.idempotency?.stepKey,
      leaseTtlSeconds: val.idempotency?.leaseTtlSeconds,
      receiptTtlSeconds: val.idempotency?.receiptTtlSeconds,
    });
    return {
      tenantId: val.tenantId,
      ...(kind === "llm" ? {} : { kind }),
      ...(actionName === undefined ? {} : { actionName }),
      model,
      maxOutputTokens,
      estimatedInputTokens: val.estimatedInputTokens,
      cacheReadTokens: val.cacheReadTokens,
      cacheWriteTokens: val.cacheWriteTokens,
      reasoningTokens: val.reasoningTokens,
      maxIdenticalStepRepeats: val.maxIdenticalStepRepeats,
      ...(val.estMicroUsd === undefined ? {} : { estMicroUsd: val.estMicroUsd }),
      ...(val.idempotencyKey === undefined ? {} : { idempotencyKey: val.idempotencyKey }),
      ...(val.runId === undefined ? {} : { runId: val.runId }),
      ...(val.runHardCapMicroUsd === undefined ? {} : { runHardCapMicroUsd: val.runHardCapMicroUsd }),
      ...(val.stepFingerprint === undefined ? {} : { stepFingerprint: val.stepFingerprint }),
      ...(val.rootRunId === undefined ? {} : { rootRunId: val.rootRunId }),
      ...(val.maxRootRunMicroUsd === undefined ? {} : { maxRootRunMicroUsd: val.maxRootRunMicroUsd }),
      ...(val.costCategory === undefined ? {} : { costCategory: val.costCategory }),
      ...(val.leaseTtlSeconds === undefined ? {} : { reservationLeaseTtlSeconds: val.leaseTtlSeconds }),
      ...(dedupe === undefined ? {} : dedupe),
    };
  });

export type ReserveRequest = z.output<typeof ReserveRequestSchema>;

export const SettleRequestSchema = z.object({
  reservationId: IdentifierSchema,
  inputTokens: TokenCountSchema.optional().default(0),
  outputTokens: TokenCountSchema.optional().default(0),
  cacheReadTokens: TokenCountSchema.optional().default(0),
  cacheWriteTokens: TokenCountSchema.optional().default(0),
  reasoningTokens: TokenCountSchema.optional().default(0),
  actualMicroUsd: z.number().int().nonnegative().optional(),
  outcome: z.enum(["COMPLETED", "CANCELLED", "FAILED_RETRYABLE"]).optional().default("COMPLETED"),
  receiptSummary: z.string().max(65_536).optional(),
  isSalvageTurn: z.boolean().optional(),
  maxExpectedLoopSteps: z.number().int().min(1).max(100).optional(),
  salvageTriggerStep: z.number().int().min(1).max(100).optional(),
  preSalvageStepEstMicroUsd: z.number().int().nonnegative().optional(),
});

export type SettleRequest = z.output<typeof SettleRequestSchema>;

export const SettlementReceiptSchema = z.object({
  reservationId: IdentifierSchema,
  tenantId: IdentifierSchema,
  period: z.string().regex(PERIOD_PATTERN),
  requestedModel: IdentifierSchema,
  approvedModel: IdentifierSchema,
  actualMicroUsd: z.number().int().nonnegative(),
  settledAt: z.string().datetime(),
  costCategory: CostCategorySchema.optional(),
  settledAfterExpiry: z.boolean().optional(),
});

export function applyRunCapDefault(
  input: unknown,
  defaultRunHardCapMicroUsd: number | undefined,
): unknown {
  if (defaultRunHardCapMicroUsd === undefined) return input;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  if (record.runId !== undefined && record.runHardCapMicroUsd === undefined) {
    return { ...record, runHardCapMicroUsd: defaultRunHardCapMicroUsd };
  }
  return input;
}
