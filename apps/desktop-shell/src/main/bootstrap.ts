import fs from "node:fs";
import path from "node:path";

import { ENV_SHELL_APP_DIR } from "../shared/contracts.js";

function isAbsoluteForPlatform(targetPath: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return path.win32.isAbsolute(targetPath);
  }
  return path.posix.isAbsolute(targetPath);
}

function isWorldWritable(mode: number): boolean {
  return (mode & 0o002) !== 0;
}

function assertRegularFile(filePath: string, label: string): fs.Stats {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    throw new Error(`${label} is missing or unreadable: ${filePath}`, { cause: error });
  }
  if (!stat.isFile()) {
    throw new Error(`${label} must be a regular file: ${filePath}`);
  }
  return stat;
}

/**
 * Resolves and validates the Electron desktop shell entry script (`main.cjs`).
 * When `CODEXHOST_SHELL_APP_DIR` is set (npm runtime cache mode), enforces:
 * - absolute path with no NUL bytes
 * - existing real directory (not world-writable on Unix)
 * - `main.cjs` resolves inside that directory via `realpathSync` (no symlink escape)
 * - `main.cjs` is a regular file (not world-writable on Unix)
 */
export function resolveShellEntry(
  env: NodeJS.ProcessEnv = process.env,
  defaultEntry: string = path.join(__dirname, "main.cjs"),
  platform: NodeJS.Platform = process.platform,
): string {
  const rawAppDir = env[ENV_SHELL_APP_DIR];
  if (typeof rawAppDir !== "string" || rawAppDir.trim() === "") {
    if (fs.existsSync(defaultEntry)) {
      assertRegularFile(defaultEntry, "Bundled shell entry");
      return fs.realpathSync(defaultEntry);
    }
    const baseDir = path.dirname(defaultEntry);
    const bundledFallback = path.join(baseDir, "shell", "main.cjs");
    if (fs.existsSync(bundledFallback)) {
      assertRegularFile(bundledFallback, "Packaged shell entry");
      return fs.realpathSync(bundledFallback);
    }
    throw new Error(
      `Cannot locate bundled CodexHost desktop shell entry at ${defaultEntry} or ${bundledFallback}`,
    );
  }

  const trimmedDir = rawAppDir.trim();
  if (trimmedDir.includes("\0")) {
    throw new Error(`${ENV_SHELL_APP_DIR} must not contain NUL bytes`);
  }
  if (!isAbsoluteForPlatform(trimmedDir, platform)) {
    throw new Error(`${ENV_SHELL_APP_DIR} must be an absolute path: ${trimmedDir}`);
  }

  let realDir: string;
  try {
    realDir = fs.realpathSync(trimmedDir);
  } catch (error) {
    throw new Error(`${ENV_SHELL_APP_DIR} does not exist or cannot be resolved: ${trimmedDir}`, {
      cause: error,
    });
  }

  let dirStat: fs.Stats;
  try {
    dirStat = fs.statSync(realDir);
  } catch (error) {
    throw new Error(`Cannot inspect ${ENV_SHELL_APP_DIR}: ${realDir}`, { cause: error });
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`${ENV_SHELL_APP_DIR} must be a directory: ${realDir}`);
  }
  if (platform !== "win32" && isWorldWritable(dirStat.mode)) {
    throw new Error(
      `Refusing to load desktop shell from world-writable directory (${ENV_SHELL_APP_DIR}): ${realDir}`,
    );
  }

  const candidateEntry = path.join(realDir, "main.cjs");
  let realEntry: string;
  try {
    realEntry = fs.realpathSync(candidateEntry);
  } catch (error) {
    throw new Error(`Shell entry main.cjs not found in ${realDir}`, { cause: error });
  }

  const relative = path.relative(realDir, realEntry);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    relative.startsWith("../") ||
    path.isAbsolute(relative)
  ) {
    throw new Error(
      `Refusing to load shell entry outside ${ENV_SHELL_APP_DIR}: ${realEntry} escapes ${realDir}`,
    );
  }

  const fileStat = assertRegularFile(realEntry, "External shell entry");
  if (platform !== "win32" && isWorldWritable(fileStat.mode)) {
    throw new Error(`Refusing to load world-writable shell entry: ${realEntry}`);
  }

  return realEntry;
}

function runBootstrap(): void {
  try {
    (globalThis as { __codexhostBootstrapped?: boolean }).__codexhostBootstrapped = true;
    const entryPath = resolveShellEntry(
      process.env,
      path.join(__dirname, "main.cjs"),
      process.platform,
    );
    // Avoid static bundler resolution for external runtime-loaded entry paths.
    const dynamicRequire = require;
    const loaded = dynamicRequire(entryPath) as {
      startDesktopShell?: () => Promise<unknown>;
    } | null;
    if (typeof loaded?.startDesktopShell === "function") {
      loaded.startDesktopShell().catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`CodexHost desktop shell failed to start: ${message}`);
        process.exit(1);
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`CodexHost desktop shell bootstrap failed: ${message}`);
    process.exit(1);
  }
}

if (
  typeof process !== "undefined" &&
  typeof process.versions?.electron === "string" &&
  !process.env.VITEST
) {
  runBootstrap();
}
