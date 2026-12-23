import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

export interface BrowserLaunchCandidate {
  readonly channel?: string;
  readonly executablePath?: string;
}

export interface BrowserCandidateInput {
  readonly platform?: NodeJS.Platform;
  readonly executable?: string;
  readonly envPath?: string;
  readonly isExecutableFile?: (file: string) => boolean;
}

/** Fixed install locations checked on Linux before looking for Chromium on PATH. */
const LINUX_BROWSER_PATHS = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
];

const LINUX_PATH_BINARIES = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
];

function isExecutableFile(file: string): boolean {
  try {
    return statSync(file).isFile() && (accessSync(file, constants.X_OK), true);
  } catch {
    return false;
  }
}

/**
 * Candidates for `chromium.launchPersistentContext`, in preference order. On Linux, system
 * Chromium installs are probed between the branded channels and the Playwright-managed build.
 */
export function sidebarBrowserCandidates({
  platform = process.platform,
  executable = process.env.CODEXHOST_BROWSER_EXECUTABLE,
  envPath = process.env.PATH ?? "",
  isExecutableFile: exists = isExecutableFile,
}: BrowserCandidateInput = {}): BrowserLaunchCandidate[] {
  if (executable !== undefined && executable !== "") return [{ executablePath: executable }];
  const candidates: BrowserLaunchCandidate[] = [{ channel: "chrome" }, { channel: "msedge" }];
  if (platform === "linux") {
    const seen = new Set<string>();
    const add = (file: string) => {
      if (seen.has(file) || !exists(file)) return;
      seen.add(file);
      candidates.push({ executablePath: file });
    };
    for (const file of LINUX_BROWSER_PATHS) add(file);
    for (const directory of envPath.split(":")) {
      if (directory === "") continue;
      for (const name of LINUX_PATH_BINARIES) add(path.posix.join(directory, name));
    }
  }
  candidates.push({});
  return candidates;
}
