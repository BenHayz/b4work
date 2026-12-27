export type CoreErrorCode =
  | "NOT_FOUND"
  | "CONFLICT"
  | "VALIDATION"
  | "MODULE_DISABLED"
  | "FORBIDDEN"
  | "PAYLOAD_TOO_LARGE"
  | "DATABASE_CORRUPT"
  | "DISK_FULL"
  | "STORAGE_ERROR";

const HTTP_STATUS_BY_CODE: Record<CoreErrorCode, number> = {
  NOT_FOUND: 404,
  CONFLICT: 409,
  VALIDATION: 422,
  MODULE_DISABLED: 403,
  FORBIDDEN: 403,
  PAYLOAD_TOO_LARGE: 413,
  DATABASE_CORRUPT: 500,
  DISK_FULL: 507,
  STORAGE_ERROR: 500,
};

export class B4WorkError extends Error {
  readonly code: CoreErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: CoreErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "B4WorkError";
    this.code = code;
    this.details = details;
  }

  get httpStatus(): number {
    return HTTP_STATUS_BY_CODE[this.code];
  }
}

export function isB4WorkError(err: unknown): err is B4WorkError {
  return err instanceof B4WorkError;
}

/** Keeps a change from replacing one that its author hasn't seen. */
export function assertStillVersion(
  { title, version }: { title: string; version: number },
  expected: number | undefined,
): void {
  if (expected === undefined || expected === version) return;
  throw new B4WorkError(
    "CONFLICT",
    `"${title}" has changed since you read it. Read it again, then make your change.`,
    { reason: "version_conflict", title, expectedVersion: expected, currentVersion: version },
  );
}
