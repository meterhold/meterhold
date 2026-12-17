export class SpendGateError extends Error {
  readonly code: string;
  readonly status: number;
  readonly body: Record<string, unknown>;

  constructor(code: string, status: number, body: Record<string, unknown> = {}) {
    super(code);
    this.name = "SpendGateError";
    this.code = code;
    this.status = status;
    this.body = body;
  }
}

export class SpendGateDeniedError extends SpendGateError {
  constructor(code: string, status: number, body: Record<string, unknown> = {}) {
    super(code, status, body);
    this.name = "SpendGateDeniedError";
  }
}

export class SpendGateUnavailableError extends SpendGateError {
  constructor(code: string, status: number, body: Record<string, unknown> = {}) {
    super(code, status, body);
    this.name = "SpendGateUnavailableError";
  }
}

export function isLoopOrRunCap(error: unknown): error is SpendGateDeniedError {
  return (
    error instanceof SpendGateDeniedError &&
    (error.code === "LOOP_DETECTED" || error.code === "RUN_BUDGET_EXCEEDED")
  );
}
