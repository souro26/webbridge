export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'AUTH_FAILED'
  | 'TRANSPORT_DISCONNECTED'
  | 'TRANSPORT_ERROR'
  | 'TIMEOUT'
  | 'EXTENSION_ERROR'
  | 'TAB_NOT_FOUND'
  | 'ELEMENT_NOT_FOUND'
  | 'SENSITIVE_FIELD_BLOCKED'
  | 'CONFIRMATION_REQUIRED'
  | 'PERMISSION_DENIED'
  | 'DATABASE_ERROR'
  | 'NOT_FOUND'
  | 'NOT_IMPLEMENTED'
  | 'INTERNAL_ERROR';

export interface StructuredError {
  code: ErrorCode;
  message: string;
  correlationId?: string;
  details?: Record<string, unknown>;
}

export class WebBridgeError extends Error {
  public readonly code: ErrorCode;
  public readonly correlationId?: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    options?: {
      correlationId?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options?.cause });
    this.name = 'WebBridgeError';
    this.code = code;
    this.correlationId = options?.correlationId;
    this.details = options?.details;
  }

  toJSON(): StructuredError {
    return {
      code: this.code,
      message: this.message,
      ...(this.correlationId ? { correlationId: this.correlationId } : {}),
      ...(this.details ? { details: this.details } : {}),
    };
  }
}
