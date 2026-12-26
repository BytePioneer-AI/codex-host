import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  isPositiveU64Decimal,
  parseJsonObjectWithRawIntegers,
  stringifyJsonWithRawU64Fields,
} from "../../src/main/core/fs-atomic.js";
import {
  InstanceServer,
  forwardActivationToExistingInstance,
  readLiveInstanceRecord,
} from "../../src/main/core/instance.js";
import {
  createProcessIdentityProvider,
  parseProcessIdentityJson,
  type ProcessIdentityProvider,
} from "../../src/main/core/process-identity.js";
import { ShellReadyFile, parseWebReadyRecord } from "../../src/main/core/readiness.js";
import { SHELL_INSTANCE_FILE, SHELL_READY_FILE } from "../../src/shared/contracts.js";

// Real Windows FILETIME-derived process start time in microseconds (> Number.MAX_SAFE_INTEGER).
// In IEEE-754 double precision, 13411000000000001 rounds to 13411000000000000.
const WINDOWS_FILETIME_ODD = "13411000000000001";
const WINDOWS_FILETIME_NEXT = "13411000000000002";
const WINDOWS_FILETIME_ROUNDED = "13411000000000000";

const tempDirs: string[] = [];
const activeServers: InstanceServer[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-pid-u64-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.shutdown();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("lossless u64 process start time contract (Windows FILETIME > 2^53)", () => {
  it("validates canonical positive u64 decimal strings and rejects unsafe values", () => {
    expect(isPositiveU64Decimal(WINDOWS_FILETIME_ODD)).toBe(true);
    expect(isPositiveU64Decimal("18446744073709551615")).toBe(true); // u64::MAX
    expect(isPositiveU64Decimal("18446744073709551616")).toBe(false); // u64::MAX + 1
    expect(isPositiveU64Decimal("0")).toBe(false);
    expect(isPositiveU64Decimal("01")).toBe(false);
    expect(isPositiveU64Decimal("-1")).toBe(false);
    expect(isPositiveU64Decimal("1.5")).toBe(false);
    expect(isPositiveU64Decimal("1e16")).toBe(false);
    expect(isPositiveU64Decimal(13411000000000001)).toBe(false);

    expect(() =>
      stringifyJsonWithRawU64Fields({ started_at_micros: "123;evil" }, ["started_at_micros"]),
    ).toThrow(/Invalid unsigned 64-bit integer/);
  });

  it("parses both startedAtMicrosStr and legacy raw numeric startedAtMicros without precision loss", () => {
    const withStr = `{"pid":4242,"parentPid":100,"startedAtMicros":${WINDOWS_FILETIME_ODD},"startedAtMicrosStr":"${WINDOWS_FILETIME_ODD}","executable":"C:\\\\codexhost\\\\shell.exe"}`;
    const parsedNew = parseProcessIdentityJson(withStr);
    expect(parsedNew).toEqual({
      pid: 4242,
      parentPid: 100,
      startedAtMicros: WINDOWS_FILETIME_ODD,
      executable: "C:\\codexhost\\shell.exe",
    });

    // Legacy Rust launcher output without startedAtMicrosStr still extracts exact raw digits
    const legacy = `{"pid":4242,"parentPid":100,"startedAtMicros":${WINDOWS_FILETIME_ODD},"executable":"C:\\\\codexhost\\\\shell.exe"}`;
    const parsedLegacy = parseProcessIdentityJson(legacy);
    expect(parsedLegacy?.startedAtMicros).toBe(WINDOWS_FILETIME_ODD);
    expect(parsedLegacy?.startedAtMicros).not.toBe(WINDOWS_FILETIME_ROUNDED);

    // Nested fields with the same key name must not override the top-level value
    const nested = parseJsonObjectWithRawIntegers(
      `{"nested":{"started_at_micros":999},"started_at_micros":${WINDOWS_FILETIME_ODD}}`,
      ["started_at_micros"],
    );
    expect(nested?.rawIntegers.get("started_at_micros")).toBe(WINDOWS_FILETIME_ODD);
  });

  it("round-trips odd Windows FILETIME values through ShellReadyFile, parseWebReadyRecord, InstanceServer, and isSameInstance", async () => {
    const dir = makeTempDir();

    // 1. ShellReadyFile writes unquoted raw integer literal and distinguishes 1-microsecond difference
    const readyA = ShellReadyFile.write(dir, {
      pid: process.pid,
      started_at_micros: WINDOWS_FILETIME_ODD,
      executable: process.execPath,
      version: "0.57.0",
    });
    const rawReady = fs.readFileSync(path.join(dir, SHELL_READY_FILE), "utf8");
    expect(rawReady).toContain(`"started_at_micros":${WINDOWS_FILETIME_ODD}`);
    expect(rawReady).not.toContain(`"started_at_micros":"${WINDOWS_FILETIME_ODD}"`);
    expect(rawReady).not.toContain(WINDOWS_FILETIME_ROUNDED);

    const readyB = ShellReadyFile.write(dir, {
      pid: process.pid,
      started_at_micros: WINDOWS_FILETIME_NEXT,
      executable: process.execPath,
      version: "0.57.0",
    });
    readyA.removeIfOwned();
    expect(fs.existsSync(path.join(dir, SHELL_READY_FILE))).toBe(true);
    readyB.removeIfOwned();
    expect(fs.existsSync(path.join(dir, SHELL_READY_FILE))).toBe(false);

    // 2. parseWebReadyRecord preserves odd FILETIME value from Rust JSON output
    const webRaw = `{"pid":42,"started_at_micros":${WINDOWS_FILETIME_ODD},"web_pid":43,"loginUrl":"http://127.0.0.1:4400/?token=abc"}`;
    const webParsed = parseWebReadyRecord(webRaw);
    expect(webParsed.ok).toBe(true);
    if (webParsed.ok) {
      expect(webParsed.ready.startedAtMicros).toBe(WINDOWS_FILETIME_ODD);
    }

    // 3. InstanceServer writes unquoted raw integer literal and matches/distinguishes 1 microsecond
    const identity: ProcessIdentityProvider = {
      async getIdentity(pid: number) {
        if (pid === process.pid) {
          return {
            pid: process.pid,
            parentPid: process.ppid,
            startedAtMicros: WINDOWS_FILETIME_ODD,
            executable: process.execPath,
          };
        }
        return null;
      },
      async isSameInstance(pid: number, startedAtMicros: string) {
        return pid === process.pid && startedAtMicros === WINDOWS_FILETIME_ODD;
      },
    };

    const received: unknown[] = [];
    const server = new InstanceServer({
      dataDir: dir,
      processIdentity: identity,
      onActivation: (action) => received.push(action),
    });
    activeServers.push(server);
    const record = await server.start();
    expect(record.started_at_micros).toBe(WINDOWS_FILETIME_ODD);

    const instancePath = path.join(dir, SHELL_INSTANCE_FILE);
    const rawInstance = fs.readFileSync(instancePath, "utf8");
    expect(rawInstance).toContain(`"started_at_micros":${WINDOWS_FILETIME_ODD}`);
    expect(rawInstance).not.toContain(`"started_at_micros":"${WINDOWS_FILETIME_ODD}"`);
    expect(rawInstance).not.toContain(WINDOWS_FILETIME_ROUNDED);

    const live = await readLiveInstanceRecord(dir, identity);
    expect(live?.started_at_micros).toBe(WINDOWS_FILETIME_ODD);
    expect(await forwardActivationToExistingInstance(dir, "show", identity)).toBe(true);
    expect(received).toEqual(["show"]);

    // Overwrite on disk with +1 microsecond (would collide under JS Number) -> not live, not removed by owner A
    const shiftedRaw = rawInstance.replace(
      `"started_at_micros":${WINDOWS_FILETIME_ODD}`,
      `"started_at_micros":${WINDOWS_FILETIME_NEXT}`,
    );
    fs.writeFileSync(instancePath, shiftedRaw, "utf8");
    expect(await readLiveInstanceRecord(dir, identity)).toBeNull();
    await server.shutdown();
    expect(fs.existsSync(instancePath)).toBe(true);
  });

  it("distinguishes 1-microsecond FILETIME difference in createProcessIdentityProvider.isSameInstance via launcher", async () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir();
    const fakeLauncher = path.join(dir, "fake-launcher");
    fs.writeFileSync(
      fakeLauncher,
      `#!/usr/bin/env node
process.stdout.write('{"pid":' + process.pid + ',"parentPid":1,"startedAtMicros":${WINDOWS_FILETIME_ODD},"startedAtMicrosStr":"${WINDOWS_FILETIME_ODD}","executable":"/bin/shell"}\\n');
`,
      { mode: 0o755 },
    );
    const provider = createProcessIdentityProvider(() => fakeLauncher);
    const reported = await provider.getIdentity(process.pid);
    expect(reported?.startedAtMicros).toBe(WINDOWS_FILETIME_ODD);
    expect(await provider.isSameInstance(process.pid, WINDOWS_FILETIME_ODD)).toBe(true);
    expect(await provider.isSameInstance(process.pid, WINDOWS_FILETIME_NEXT)).toBe(false);
    expect(await provider.isSameInstance(process.pid, WINDOWS_FILETIME_ROUNDED)).toBe(false);
  });
});
