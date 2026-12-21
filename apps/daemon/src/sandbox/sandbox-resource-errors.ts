class SandboxResourceError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = 'SandboxResourceError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class SandboxResourceValidationError extends SandboxResourceError {
  constructor(message: string, code = 'SANDBOX_RESOURCE_VALIDATION_ERROR') {
    super(code, message, 400);
    this.name = 'SandboxResourceValidationError';
  }
}

export class SandboxResourceNotFoundError extends SandboxResourceError {
  constructor(resourceId: string) {
    super('SANDBOX_RESOURCE_NOT_FOUND', `Sandbox resource ${resourceId} does not exist.`, 404);
    this.name = 'SandboxResourceNotFoundError';
  }
}

export class SandboxResourceSchemaError extends SandboxResourceError {
  constructor(message: string) {
    super('SANDBOX_RESOURCE_SCHEMA_ERROR', message, 500);
    this.name = 'SandboxResourceSchemaError';
  }
}

export class SandboxResourceConflictError extends SandboxResourceError {
  constructor(code: string, message: string) {
    super(code, message, 409);
    this.name = 'SandboxResourceConflictError';
  }
}

export class SandboxResourceLeaseLostError extends SandboxResourceError {
  readonly reason: string;

  constructor(reason: string, message = `Sandbox resource lease is no longer valid (${reason}).`) {
    super('SANDBOX_LEASE_LOST', message, 409);
    this.name = 'SandboxResourceLeaseLostError';
    this.reason = reason;
  }
}

export class SandboxResourceTombstoneError extends SandboxResourceConflictError {
  constructor(resourceId: string) {
    super('SANDBOX_RESOURCE_TOMBSTONED', `Sandbox resource ${resourceId} is tombstoned and cannot be reused.`);
    this.name = 'SandboxResourceTombstoneError';
  }
}
