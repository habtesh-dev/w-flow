export type WFlowDomainErrorCode =
  | 'NUMERIC_PRECISION_ERROR'
  | 'INVALID_ADDRESS'
  | 'INVALID_STATE_TRANSITION'
  | 'EVENT_DECODE_ERROR'
  | 'INVARIANT_VIOLATION'
  | 'WASM_MANIFEST_ERROR'
  | 'IDEMPOTENCY_CONFLICT'
  | 'VAULT_CONTRACT_ERROR';

export class WFlowDomainError extends Error {
  readonly code: WFlowDomainErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: WFlowDomainErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'WFlowDomainError';
    this.code = code;
    this.details = details;
  }
}

export class NumericPrecisionError extends WFlowDomainError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super('NUMERIC_PRECISION_ERROR', message, details);
    this.name = 'NumericPrecisionError';
  }
}

export class InvalidAddressError extends WFlowDomainError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super('INVALID_ADDRESS', message, details);
    this.name = 'InvalidAddressError';
  }
}

export class InvalidStateTransitionError extends WFlowDomainError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super('INVALID_STATE_TRANSITION', message, details);
    this.name = 'InvalidStateTransitionError';
  }
}

export class EventDecodeError extends WFlowDomainError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super('EVENT_DECODE_ERROR', message, details);
    this.name = 'EventDecodeError';
  }
}

export class InvariantViolationError extends WFlowDomainError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super('INVARIANT_VIOLATION', message, details);
    this.name = 'InvariantViolationError';
  }
}

export class WasmManifestError extends WFlowDomainError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super('WASM_MANIFEST_ERROR', message, details);
    this.name = 'WasmManifestError';
  }
}

export class IdempotencyConflictError extends WFlowDomainError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super('IDEMPOTENCY_CONFLICT', message, details);
    this.name = 'IdempotencyConflictError';
  }
}
