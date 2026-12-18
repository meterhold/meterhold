export class MeterHoldError extends Error {
  readonly code: string;
  readonly status: number;
  readonly body: Record<string, unknown>;

  constructor(code: string, status: number, body: Record<string, unknown> = {}) {
    super(code);
    this.name = "MeterHoldError";
    this.code = code;
    this.status = status;
    this.body = body;
  }
}

export class MeterHoldDeniedError extends MeterHoldError {
  constructor(code: string, status: number, body: Record<string, unknown> = {}) {
    super(code, status, body);
    this.name = "MeterHoldDeniedError";
  }
}

export class MeterHoldUnavailableError extends MeterHoldError {
  constructor(code: string, status: number, body: Record<string, unknown> = {}) {
    super(code, status, body);
    this.name = "MeterHoldUnavailableError";
  }
}

export function isLoopOrRunCap(error: unknown): error is MeterHoldDeniedError {
  return (
    error instanceof MeterHoldDeniedError &&
    (error.code === "LOOP_DETECTED" || error.code === "RUN_BUDGET_EXCEEDED")
  );
}
