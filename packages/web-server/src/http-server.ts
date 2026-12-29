import { createServer, type RequestListener } from "node:http";
import type { Duplex } from "node:stream";

// Allow minute-scale browser idle reuse (Chrome/Safari may evict sooner), while
// bounding how long an unused connection occupies a relay slot.
export const HTTP_KEEP_ALIVE_TIMEOUT = 120_000;

export function createWebServer(listener: RequestListener) {
  return createServer({ keepAliveTimeout: HTTP_KEEP_ALIVE_TIMEOUT }, listener);
}

export function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (socket.destroyed) return;
  // Node detaches its HTTP error handler before emitting upgrade. The peer
  // can disconnect while the rejection is still being written.
  socket.once("error", () => socket.destroy());
  socket.end(`HTTP/1.1 ${String(status)} ${reason}\r\nConnection: close\r\n\r\n`);
}
