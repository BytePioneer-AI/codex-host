/**
 * System font families for the Settings font picker, enumerated by the Rust
 * launcher (`codexhost internal list-fonts`, JSON `string[]`) so no platform
 * font API or native addon runs inside Electron.
 */

import { execFile } from "node:child_process";

import { ENV_DATA_DIR, type ShellCoreHostContext } from "../../shared/contracts.js";

export const LIST_FONTS_ARGS = ["internal", "list-fonts"] as const;
export const LIST_FONTS_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * Splits comma-separated aliases, drops control-character and hidden (`.`-prefixed)
 * entries, trims, deduplicates case-insensitively and sorts case-insensitively.
 * Mirrors the launcher-side normalization so the result is safe for CSS `font-family`.
 */
export function normalizeFontFamilies(raw: Iterable<unknown>): string[] {
  const byKey = new Map<string, string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    for (const part of entry.split(",")) {
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f-\u009f]/.test(part)) continue;
      const trimmed = part.trim();
      if (trimmed.length === 0 || trimmed.startsWith(".")) continue;
      const key = trimmed.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, trimmed);
    }
  }
  return [...byKey.keys()]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((key) => byKey.get(key)!);
}

/** Parses launcher stdout; throws unless it is a JSON array. */
export function parseFontListOutput(stdout: string): string[] {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) throw new Error("list-fonts did not return a JSON array");
  return normalizeFontFamilies(parsed);
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
  callback: (error: Error | null, stdout: string) => void,
) => void;

const defaultExecFile: ExecFileLike = (file, args, options, callback) => {
  execFile(file, [...args], { ...options, encoding: "utf8" }, (error, stdout) =>
    callback(error, stdout),
  );
};

export interface ListSystemFontsOptions {
  launcherExecutable: string | null;
  dataDir?: string;
  timeoutMs?: number;
  execFile?: ExecFileLike;
}

/** Runs `codexhost internal list-fonts`; any failure (missing launcher, timeout, bad JSON) yields `[]`. */
export function listSystemFonts(options: ListSystemFontsOptions): Promise<string[]> {
  const executable = options.launcherExecutable;
  if (!executable) return Promise.resolve([]);
  const run = options.execFile ?? defaultExecFile;
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.dataDir) env[ENV_DATA_DIR] = options.dataDir;
  return new Promise((resolve) => {
    try {
      run(
        executable,
        LIST_FONTS_ARGS,
        {
          timeout: options.timeoutMs ?? LIST_FONTS_TIMEOUT_MS,
          maxBuffer: MAX_OUTPUT_BYTES,
          windowsHide: true,
          env,
        },
        (error, stdout) => {
          if (error) {
            resolve([]);
            return;
          }
          try {
            resolve(parseFontListOutput(stdout));
          } catch {
            resolve([]);
          }
        },
      );
    } catch {
      resolve([]);
    }
  });
}

/** Font lister bound to the shell context; concurrent callers share one launcher run. */
export function createSystemFontLister(
  ctx: Pick<ShellCoreHostContext, "getLauncherExecutable" | "dataDir">,
  options: Pick<ListSystemFontsOptions, "timeoutMs" | "execFile"> = {},
): () => Promise<string[]> {
  let inflight: Promise<string[]> | null = null;
  return () => {
    if (!inflight) {
      inflight = listSystemFonts({
        launcherExecutable: ctx.getLauncherExecutable(),
        dataDir: ctx.dataDir,
        ...options,
      }).finally(() => {
        inflight = null;
      });
    }
    return inflight;
  };
}
