/** Windows drive roots offered by the inline directory browser. */
import { execFile } from "node:child_process";
import { win32 } from "node:path";

const CACHE_TTL_MS = 5_000;
let cached: { readonly at: number; readonly drives: Promise<string[] | undefined> } | undefined;

/** Extract drive roots from `fsutil fsinfo drives`, whose label text is localized. */
export function parseWindowsDrives(output: string): string[] {
  const letters = [...output.matchAll(/\b([A-Z]):\\/giu)].map((match) => match[1]!.toUpperCase());
  return [...new Set(letters)].sort().map((letter) => `${letter}:\\`);
}

/**
 * List this Host's drive roots, or `undefined` off Windows and when they cannot be read.
 * The system is asked for its drive letters rather than probing each path: a stat on a
 * disconnected network drive blocks until the SMB timeout.
 */
export function listWindowsDrives(): Promise<string[] | undefined> {
  if (process.platform !== "win32") return Promise.resolve(undefined);
  const now = Date.now();
  if (cached !== undefined && now - cached.at < CACHE_TTL_MS) return cached.drives;
  const fsutil = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "fsutil.exe");
  const drives = new Promise<string[] | undefined>((done) => {
    execFile(
      fsutil,
      ["fsinfo", "drives"],
      { encoding: "latin1", timeout: 2_000, windowsHide: true },
      (error, stdout) => {
        const parsed = error === null ? parseWindowsDrives(stdout) : [];
        done(parsed.length > 0 ? parsed : undefined);
      },
    );
  });
  cached = { at: now, drives };
  return drives;
}
