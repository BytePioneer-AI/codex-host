import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { powerSaveBlocker } from "electron";

import { DEFAULT_KEEP_AWAKE_ENABLED, SHELL_KEEP_AWAKE_FILE } from "../../shared/contracts.js";
import { writeJsonAtomicSync } from "./fs-atomic.js";
import { validateLoginUrl } from "./readiness.js";

export const SHELL_ACTIVE_WORK_PATH = "/api/shell/active-work";
export const KEEP_AWAKE_POLL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 1_024;

/** Asks the local Web service whether any task is running; any failure counts as no. */
export function readActiveWork(loginUrl: string): Promise<boolean> {
  const login = validateLoginUrl(loginUrl);
  if (!login.ok) return Promise.resolve(false);
  return new Promise((resolve) => {
    const request = http.get(
      new URL(SHELL_ACTIVE_WORK_PATH, login.url.origin),
      {
        agent: false,
        headers: { Authorization: `Bearer ${login.url.searchParams.get("token") ?? ""}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > MAX_RESPONSE_BYTES) request.destroy();
        });
        response.on("error", () => resolve(false));
        response.on("close", () => resolve(false));
        response.on("end", () => {
          try {
            const parsed = JSON.parse(body) as { active?: unknown } | null;
            resolve(response.statusCode === 200 && parsed?.active === true);
          } catch {
            resolve(false);
          }
        });
      },
    );
    request.on("error", () => resolve(false));
  });
}

/**
 * Keeps the computer from idle sleep while a local task runs. The main process polls because the
 * page is destroyed after the window stays hidden, which is exactly when nobody is at the computer.
 * The display may still turn off and lock.
 */
export class KeepAwakeController {
  private blockerId: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private generation = 0;

  private constructor(
    private readonly dataDir: string,
    private readonly getHomeLogin: () => string | null,
    private enabled: boolean,
  ) {}

  static start(dataDir: string, getHomeLogin: () => string | null): KeepAwakeController {
    let enabled = DEFAULT_KEEP_AWAKE_ENABLED;
    try {
      const raw = JSON.parse(
        fs.readFileSync(path.join(dataDir, SHELL_KEEP_AWAKE_FILE), "utf8"),
      ) as {
        enabled?: unknown;
      } | null;
      if (typeof raw?.enabled === "boolean") enabled = raw.enabled;
    } catch {
      // A missing or corrupt file keeps the default.
    }
    const controller = new KeepAwakeController(dataDir, getHomeLogin, enabled);
    if (enabled) void controller.poll();
    return controller;
  }

  getEnabled(): boolean {
    return this.enabled;
  }

  /** Saves first, so a failed write leaves both the setting and the blocker unchanged. */
  setEnabled(enabled: boolean): boolean {
    if (enabled === this.enabled) return enabled;
    writeJsonAtomicSync(path.join(this.dataDir, SHELL_KEEP_AWAKE_FILE), { enabled }, 0o600);
    this.enabled = enabled;
    this.stop();
    if (enabled) void this.poll();
    return enabled;
  }

  dispose(): void {
    this.enabled = false;
    this.stop();
  }

  private stop(): void {
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.setBlocked(false);
  }

  private async poll(): Promise<void> {
    const generation = this.generation;
    const login = this.getHomeLogin();
    const active = login !== null && (await readActiveWork(login));
    if (generation !== this.generation) return;
    this.setBlocked(active);
    this.timer = setTimeout(() => void this.poll(), KEEP_AWAKE_POLL_MS);
    this.timer.unref();
  }

  private setBlocked(blocked: boolean): void {
    if (blocked === (this.blockerId !== null)) return;
    if (this.blockerId === null) {
      this.blockerId = powerSaveBlocker.start("prevent-app-suspension");
    } else {
      powerSaveBlocker.stop(this.blockerId);
      this.blockerId = null;
    }
  }
}
