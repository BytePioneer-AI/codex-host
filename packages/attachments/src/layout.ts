import { join } from "node:path";
import { ATTACHMENT_DATA_DIRECTORY, ATTACHMENT_UPLOAD_DIRECTORY } from "./constants.js";

/** `<web-data>/attachments` is the default shared Host/Web layout. */
export function attachmentsDirectory(webDataDirectory: string): string {
  return join(webDataDirectory, ATTACHMENT_DATA_DIRECTORY);
}

export function attachmentUploadsDirectory(webDataDirectory: string): string {
  return join(attachmentsDirectory(webDataDirectory), ATTACHMENT_UPLOAD_DIRECTORY);
}
