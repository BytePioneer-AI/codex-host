/** Tunnel-safe Blob/URL download helper routed through the unified download manager. */
import { startUnifiedUrlDownload } from "./download-dispatch.ts";

export async function downloadViaBlobFetch(url: string, fileName?: string): Promise<void> {
  const settled = await startUnifiedUrlDownload({
    url,
    ...(fileName !== undefined ? { fileName } : {}),
  });
  if (settled?.phase === "failed") {
    throw new Error(settled.errorDetail || settled.errorCode || "Download failed");
  }
}
