/** Structured, machine-readable plugin errors. @module errors */

/** Base error. `code` is stable for callers; `details` has no stack traces. */
export class SharedMemoryError extends Error {
  /**
   * Accept both the canonical options form and the legacy positional context.
   * @param {string} code
   * @param {string} message
   * @param {{cause?:unknown,details?:Record<string,unknown>}|Record<string,unknown>} [options]
   * @param {{cause?:unknown}} [nativeOptions]
   */
  constructor(code, message, options = {}, nativeOptions) {
    // Subclasses accept (message, {cause}) while legacy callers use context.
    if (new.target === SharedMemoryError && typeof code === 'string' && !code.startsWith('ERR_') && typeof options === 'object' && options && ('cause' in options || 'details' in options)) {
      nativeOptions = options;
      options = {};
    }
    const canonical = options && typeof options === 'object' && ('details' in options || 'cause' in options);
    const details = canonical ? (options.details ?? {}) : options;
    const cause = canonical ? options.cause : nativeOptions?.cause;
    super(message, cause === undefined ? nativeOptions : { cause });
    this.name = new.target.name;
    this.code = code;
    this.details = details ?? {};
    this.context = this.details;
  }

  toJSON() {
    return { name: this.name, code: this.code, message: this.message, details: this.details, context: this.context };
  }
}

export class ConfigError extends SharedMemoryError {
  constructor(message, options = {}) { super('ERR_CONFIG', message, options); }
}

/** Backwards-compatible validation name, with its original stable code. */
export class ConfigValidationError extends SharedMemoryError {
  constructor(message, field) {
    super('ERR_CONFIG_VALIDATION', message, { field });
    this.name = 'ConfigValidationError';
  }
}

export class MemoryPathError extends SharedMemoryError {
  constructor(message, value) {
    super('ERR_MEMORY_PATH', message, { value });
    this.name = 'MemoryPathError';
  }
}

export class MetadataError extends SharedMemoryError {
  constructor(message, options = {}) { super('ERR_METADATA', message, options); }
}

export class ConflictError extends SharedMemoryError {
  constructor(message, conflict) {
    super('ERR_CONFLICT', message, { details: { conflict } });
    this.conflict = conflict;
  }
}

export class DiscoveryError extends SharedMemoryError {
  constructor(message, options = {}) { super('ERR_DISCOVERY', message, options); }
}

export class SyncError extends SharedMemoryError {
  constructor(message, options = {}) { super('ERR_SYNC', message, options); }
}

/** Convert arbitrary thrown values without losing their cause. */
export function normalizeError(error, Type = SharedMemoryError) {
  if (error instanceof SharedMemoryError) return error;
  const message = error instanceof Error ? error.message : String(error);
  // SharedMemoryError itself takes (code, message, options); subclasses take
  // (message, options). Keep that distinction at this one boundary.
  return Type === SharedMemoryError
    ? new Type('ERR_UNKNOWN', message, { cause: error })
    : new Type(message, { cause: error });
}

/** Safe JSON representation for structured logs and tool reports. */
export function serializeError(error) {
  if (error instanceof SharedMemoryError) return error.toJSON();
  if (error instanceof Error) {
    return { name: error.name, code: 'ERR_UNKNOWN', message: error.message, details: typeof error.code === 'string' ? { systemCode: error.code } : {} };
  }
  return { name: 'Error', code: 'ERR_UNKNOWN', message: String(error), details: {} };
}
