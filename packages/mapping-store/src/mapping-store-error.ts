export type MappingStoreErrorCode =
  | "STORE_LOCKED"
  | "STORE_NOT_INITIALIZED"
  | "THREAD_NOT_FOUND"
  | "DELEGATION_NOT_FOUND"
  | "DUPLICATE_THREAD_ID"
  | "DUPLICATE_DELEGATION_ID"
  | "DUPLICATE_CREATE_REQUEST"
  | "DUPLICATE_NATIVE_SESSION"
  | "MAPPING_CONFLICT"
  | "INVALID_RECORD"
  | "IO_ERROR";

export class MappingStoreError extends Error {
  constructor(
    readonly code: MappingStoreErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "MappingStoreError";
  }
}
