/** Tunnel-safe Blob download helper for Relay v2 No-SW mode (used by lazy UI surfaces). */

const OBJECT_URL_REVOKE_DELAY_MS = 60_000;

export async function downloadViaBlobFetch(url: string, fileName?: string): Promise<void> {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const response = await fetch(url, { credentials: "same-origin" });
  if (!response.ok) {
    throw new Error(`HTTP ${String(response.status)}`);
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = objectUrl;
    if (fileName) link.download = fileName;
    link.rel = "noopener";
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
    }, OBJECT_URL_REVOKE_DELAY_MS);
  }
}
