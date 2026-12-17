/** Storage-level attachment failures shared by Web and Host callers. */
export class AttachmentStoreError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly reason?: string,
  ) {
    super(message);
    this.name = "AttachmentStoreError";
  }
}
