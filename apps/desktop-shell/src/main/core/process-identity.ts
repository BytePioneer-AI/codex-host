import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { ProcessIdentityResult } from "../../shared/contracts.js";

const execFileAsync = promisify(execFile);

const PROCESS_IDENTITY_TIMEOUT_MS = 2_000;
const SELF_STARTED_AT_MICROS = Math.max(
  1,
  Math.round((Date.now() - process.uptime() * 1000) * 1000),
);

export interface ProcessIdentityProvider {
  getIdentity(pid: number): Promise<ProcessIdentityResult | null>;
  isSameInstance(pid: number, startedAtMicros: number): Promise<boolean>;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

export function parseProcessIdentityJson(raw: string): ProcessIdentityResult | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ProcessIdentityResult>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.parentPid === "number" &&
      Number.isInteger(parsed.parentPid) &&
      parsed.parentPid >= 0 &&
      typeof parsed.startedAtMicros === "number" &&
      Number.isFinite(parsed.startedAtMicros) &&
      parsed.startedAtMicros > 0 &&
      typeof parsed.executable === "string"
    ) {
      return {
        pid: parsed.pid,
        parentPid: parsed.parentPid,
        startedAtMicros: parsed.startedAtMicros,
        executable: parsed.executable,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function queryLauncherProcessIdentity(
  launcherExecutable: string,
  pid: number,
): Promise<ProcessIdentityResult | null> {
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const { stdout } = await execFileAsync(
      launcherExecutable,
      ["internal", "process-identity", "--pid", String(pid)],
      {
        env,
        timeout: PROCESS_IDENTITY_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      },
    );
    return parseProcessIdentityJson(stdout);
  } catch {
    return null;
  }
}

/**
 * Resolves process identity via `codexhost internal process-identity --pid <pid>` when available,
 * falling back cleanly when the launcher binary is unavailable or predates Track C.
 */
export function createProcessIdentityProvider(
  getLauncherExecutable: () => string | null,
): ProcessIdentityProvider {
  let launcherSubcommandSupported: boolean | null = null;
  let cachedSelfIdentity: ProcessIdentityResult | null = null;

  const queryViaLauncher = async (pid: number): Promise<ProcessIdentityResult | null> => {
    if (launcherSubcommandSupported === false) {
      return null;
    }
    const launcher = getLauncherExecutable();
    if (!launcher) {
      return null;
    }
    const result = await queryLauncherProcessIdentity(launcher, pid);
    if (result) {
      launcherSubcommandSupported = true;
      return result;
    }
    if (pid === process.pid) {
      launcherSubcommandSupported = false;
    }
    return null;
  };

  return {
    async getIdentity(pid: number): Promise<ProcessIdentityResult | null> {
      if (!Number.isInteger(pid) || pid <= 0) {
        return null;
      }
      if (pid === process.pid && cachedSelfIdentity !== null) {
        return cachedSelfIdentity;
      }
      const fromLauncher = await queryViaLauncher(pid);
      if (fromLauncher) {
        if (pid === process.pid) {
          cachedSelfIdentity = fromLauncher;
        }
        return fromLauncher;
      }
      if (pid === process.pid) {
        cachedSelfIdentity = {
          pid: process.pid,
          parentPid: process.ppid,
          startedAtMicros: SELF_STARTED_AT_MICROS,
          executable: process.execPath,
        };
        return cachedSelfIdentity;
      }
      if (!isProcessAlive(pid)) {
        return null;
      }
      return {
        pid,
        parentPid: 0,
        startedAtMicros: 0,
        executable: "",
      };
    },

    async isSameInstance(pid: number, startedAtMicros: number): Promise<boolean> {
      if (
        !Number.isInteger(pid) ||
        pid <= 0 ||
        !Number.isFinite(startedAtMicros) ||
        startedAtMicros <= 0
      ) {
        return false;
      }
      const identity = await this.getIdentity(pid);
      if (!identity) {
        return false;
      }
      if (identity.startedAtMicros > 0) {
        return identity.startedAtMicros === startedAtMicros;
      }
      return isProcessAlive(pid);
    },
  };
}
