import { z } from "zod";

export const IDENTIFIER_PATTERN = /^[a-zA-Z0-9_.:-]{1,128}$/;
export const STEP_FINGERPRINT_PATTERN = /^[a-fA-F0-9]{16,64}$/;
export const PERIOD_PATTERN = /^\d{4}-\d{2}$/;
export const MAX_TOKEN_COUNT = 100_000_000;

export const IdentifierSchema = z.string().regex(IDENTIFIER_PATTERN);
export const StepFingerprintSchema = z.string().regex(STEP_FINGERPRINT_PATTERN);
export const TokenCountSchema = z.number().int().nonnegative().max(MAX_TOKEN_COUNT);

export const RateCardEntrySchema = z.object({
  inputMicroUsdPer1M: z.number().int().nonnegative(),
  outputMicroUsdPer1M: z.number().int().nonnegative(),
  cacheReadMicroUsdPer1M: z.number().int().nonnegative(),
  cacheWriteMicroUsdPer1M: z.number().int().nonnegative(),
  reasoningMicroUsdPer1M: z.number().int().nonnegative(),
  fallbackModel: IdentifierSchema.optional(),
});

export const RateCardSchema = z.record(IdentifierSchema, RateCardEntrySchema);

const reserveObject = z.object({
  tenantId: IdentifierSchema,
  model: IdentifierSchema,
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
});

export const ReserveRequestSchema = reserveObject
  .superRefine((val, ctx) => {
    if (val.maxOutputTokens === undefined && val.maxTokens === undefined) {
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
    if (val.stepFingerprint !== undefined && val.runId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "stepFingerprint requires runId",
        path: ["stepFingerprint"],
      });
    }
  })
  .transform((val) => {
    const maxOutputTokens = val.maxOutputTokens ?? val.maxTokens;
    if (maxOutputTokens === undefined) {
      throw new Error("maxOutputTokens missing after validation");
    }
    return {
      tenantId: val.tenantId,
      model: val.model,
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
  outcome: z.enum(["COMPLETED", "CANCELLED"]).optional().default("COMPLETED"),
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
