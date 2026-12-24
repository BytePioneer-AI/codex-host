import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  CONNECTING_POLL_INTERVAL_MS,
  READY_TIMEOUT_MS,
  RECONNECT_GRACE_WINDOW_MS,
  STEADY_POLL_INTERVAL_MS,
  ShellReadyFile,
  WebReadinessStateMachine,
  displayWebUrl,
  parseWebReadyRecord,
  validateLoginUrl,
  watchPollIntervalMs,
  type WebReadyRecord,
} from "../../src/main/core/readiness.js";
import { SHELL_READY_FILE } from "../../src/shared/contracts.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-ready-"));
  tempDirs.push(dir);
  return dir;
}

function makeReady(
  webPid: number,
  loginUrl = "http://127.0.0.1:4400/?token=fixture",
  version: string | null = "1.0.0",
  runtime: string | null = "/app/server.mjs",
): WebReadyRecord {
  const parsed = parseWebReadyRecord(
    JSON.stringify({
      pid: 18,
      started_at_micros: 42,
      web_pid: webPid,
      loginUrl,
      ...(version ? { version } : {}),
      ...(runtime ? { runtime } : {}),
    }),
  );
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.ready;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("readiness records, loginUrl validation, and state machine", () => {
  it("publishes private 0o600 desktop-shell-ready.json and removes only when owned", () => {
    const dir = makeTempDir();
    const first = ShellReadyFile.write(dir, {
      pid: process.pid,
      started_at_micros: "1000",
      executable: process.execPath,
      version: "0.57.0",
    });

    expect(fs.existsSync(first.path)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(first.path).mode & 0o777).toBe(0o600);
    }

    const second = ShellReadyFile.write(dir, {
      pid: process.pid,
      started_at_micros: "1001",
      executable: process.execPath,
      version: "0.57.0",
    });
    first.removeIfOwned();
    expect(fs.existsSync(path.join(dir, SHELL_READY_FILE))).toBe(true);
    second.removeIfOwned();
    expect(fs.existsSync(path.join(dir, SHELL_READY_FILE))).toBe(false);
  });

  it("validates loopback loginUrl strictly", () => {
    for (const host of ["127.0.0.1", "[::1]", "localhost"]) {
      expect(validateLoginUrl(`http://${host}:4400/?token=fixture`).ok, host).toBe(true);
    }
    expect(displayWebUrl("http://127.0.0.1:4400/?token=secret")).toBe("http://127.0.0.1:4400");

    for (const invalid of [
      "https://localhost:4400/?token=fixture",
      "http://127.0.0.2:4400/?token=fixture",
      "http://user:pass@localhost:4400/?token=fixture",
      "http://localhost:4400/",
      "http://localhost:4400/?token=",
      "http://localhost:4400/?token=a&token=b",
      "http://localhost:4400/redirect?token=fixture",
      "http://localhost:4400/?token=fixture#hash",
    ]) {
      expect(validateLoginUrl(invalid).ok, invalid).toBe(false);
    }
  });

  it("backs off polling 600ms -> 8s and silently updates same-session restarts", () => {
    expect(watchPollIntervalMs(false)).toBe(CONNECTING_POLL_INTERVAL_MS);
    expect(watchPollIntervalMs(true)).toBe(STEADY_POLL_INTERVAL_MS);

    const sm = new WebReadinessStateMachine();
    const initial = makeReady(20);
    const restarted = makeReady(21);

    expect(sm.getPollIntervalMs()).toBe(600);
    expect(sm.observe({ ok: true, ready: initial }, 1_000)).toEqual({
      type: "connected",
      ready: initial,
    });
    expect(sm.getPollIntervalMs()).toBe(8_000);

    // Same loginUrl & version with new web_pid updates silently without bouncing to loading
    expect(sm.observe({ ok: true, ready: restarted }, 9_000)).toBeNull();
    expect(sm.getConnected()).toEqual(restarted);
    expect(sm.getPollIntervalMs()).toBe(8_000);
  });

  it("absorbs brief probe failures within 6s grace window and reconnects on sustained outage or version/token change", () => {
    const sm = new WebReadinessStateMachine();
    const initial = makeReady(20);
    const restarted = makeReady(21);

    expect(sm.observe({ ok: true, ready: initial }, 1_000)?.type).toBe("connected");

    // Brief outage (< 6s): switches to 600ms poll, no reconnecting event
    expect(sm.observe({ ok: false, error: "stopped" }, 9_000)).toBeNull();
    expect(sm.getPollIntervalMs()).toBe(600);
    expect(sm.observe({ ok: false, error: "stopped" }, 12_000)).toBeNull();
    // Recovers within grace window -> silent recovery, back to 8s poll
    expect(sm.observe({ ok: true, ready: restarted }, 14_000)).toBeNull();
    expect(sm.getPollIntervalMs()).toBe(8_000);

    // Sustained outage reaching 6s triggers reconnecting
    expect(sm.observe({ ok: false, error: "stopped" }, 20_000)).toBeNull();
    expect(
      sm.observe({ ok: false, error: "stopped" }, 20_000 + RECONNECT_GRACE_WINDOW_MS - 1),
    ).toBeNull();
    expect(sm.observe({ ok: false, error: "stopped" }, 20_000 + RECONNECT_GRACE_WINDOW_MS)).toEqual(
      { type: "reconnecting" },
    );

    // Timeout after READY_TIMEOUT_MS produces error event
    expect(
      sm.observe(
        { ok: false, error: "still down" },
        20_000 + RECONNECT_GRACE_WINDOW_MS + READY_TIMEOUT_MS,
      ),
    ).toEqual({
      type: "error",
      message: "Web service readiness timed out. still down",
    });

    // Version or token change immediately triggers reconnecting -> connected
    const sm2 = new WebReadinessStateMachine();
    expect(sm2.observe({ ok: true, ready: initial }, 1_000)?.type).toBe("connected");
    const upgraded = makeReady(25, "http://127.0.0.1:4400/?token=fixture", "1.0.1");
    expect(sm2.observe({ ok: true, ready: upgraded }, 9_000)).toEqual({ type: "reconnecting" });
    expect(sm2.observe({ ok: true, ready: upgraded }, 9_600)).toEqual({
      type: "connected",
      ready: upgraded,
    });
  });
});
