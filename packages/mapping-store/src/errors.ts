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
  | "IO_ERROR"
  | "UI_CARD_NOT_FOUND"
  | "UI_CARD_DUPLICATE_ID"
  | "UI_CARD_NOT_PENDING"
  | "UI_CARD_INVALID_SUBMISSION"
  | "UI_CARD_INVALID_ASSET";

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
