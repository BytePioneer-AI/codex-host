import { join } from "node:path";
import { ATTACHMENT_DATA_DIRECTORY, ATTACHMENT_UPLOAD_DIRECTORY } from "./constants.js";

export function attachmentUploadsDirectory(webDataDirectory: string): string {
  return join(webDataDirectory, ATTACHMENT_DATA_DIRECTORY, ATTACHMENT_UPLOAD_DIRECTORY);
}
