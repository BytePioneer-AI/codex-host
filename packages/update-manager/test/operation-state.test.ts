import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  acquireUpdateOperationLock,
  cleanupTerminalUpdateState,
  discoverLatestUpdateStatus,
  discoverRecentCompletedUpdateStatus,
  isUpdateOperationActive,
  recoverUpdateOperationLock,
  type BackgroundUpdateInstallation,
} from "@codexhost/update-manager";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, link: vi.fn(actual.link), rm: vi.fn(actual.rm) };
});

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true }))));

async function status(
  root: string,
  name: string,
  phase: "prepared" | "waiting-for-exit" | "installing" | "restarting" | "succeeded" | "failed",
  updatedAt: number,
  serviceStopOutput?: string,
  installation: BackgroundUpdateInstallation = "npm",
): Promise<string> {
  const directory = path.join(root, name);
  await mkdir(directory, { recursive: true });
  const statusPath = path.join(directory, "status-v1.json");
  await writeFile(
    statusPath,
    JSON.stringify({
      schemaVersion: 1,
      version: "1.2.3",
      installation,
      phase,
      updatedAt,
      ...(serviceStopOutput === undefined ? {} : { serviceStopOutput }),
      ...(phase === "failed" ? { error: "permission denied" } : {}),
    }),
  );
  return statusPath;
}

describe("update operation state", () => {
  it("transfers the prepared operation to the updater without releasing its lock", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-transfer-"));
    roots.push(root);
    const operation = await acquireUpdateOperationLock(root);
    if (!operation) throw new Error("Missing operation lock");
    await expect(operation.transferTo(process.pid)).rejects.toThrow("not prepared");
    const statusPath = await status(root, "update-active", "prepared", 20);
    await operation.setStatusPath(statusPath);
    await expect(operation.transferTo(0)).rejects.toThrow("Invalid update owner PID");
    await operation.transferTo(process.ppid);
    expect(JSON.parse(await readFile(operation.path, "utf8"))).toEqual({
      ownerPid: process.ppid,
      statusPath,
    });
    await recoverUpdateOperationLock(root);
    expect(await acquireUpdateOperationLock(root)).toBeNull();
    await operation.release();
  });
  it.each([{}, { remoteUpdate: true }])(
    "recovers an unprepared lock only when its owner has exited: %j",
    async (extra) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-unprepared-"));
      roots.push(root);
      const lock = path.join(root, "active-update-v1.lock");
      await writeFile(lock, JSON.stringify({ ownerPid: process.pid, statusPath: null, ...extra }));
      await recoverUpdateOperationLock(root);
      expect(await isUpdateOperationActive(root)).toBe(true);

      await writeFile(lock, JSON.stringify({ ownerPid: 999_999_999, statusPath: null, ...extra }));
      await recoverUpdateOperationLock(root);
      expect(await isUpdateOperationActive(root)).toBe(false);
    },
  );

  it.each(["ENOTSUP", "EPERM"])(
    "keeps the update busy when hard links fail with %s",
    async (code) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-no-hardlink-"));
      roots.push(root);
      const lock = path.join(root, "active-update-v1.lock");
      const record = JSON.stringify({ ownerPid: 999_999_999, statusPath: null });
      await writeFile(lock, record);
      vi.mocked(link).mockRejectedValueOnce(
        Object.assign(new Error("cannot create hard link"), { code }),
      );

      await recoverUpdateOperationLock(root);

      expect(await readFile(lock, "utf8")).toBe(record);
      expect(await isUpdateOperationActive(root)).toBe(true);
      expect(await acquireUpdateOperationLock(root)).toBeNull();
    },
  );

  it.each(["EACCES", "EBUSY"])(
    "keeps the update busy until an abandoned recovery claim can be removed after %s",
    async (code) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-busy-claim-"));
      roots.push(root);
      const lock = path.join(root, "active-update-v1.lock");
      const claim = `${lock}.recover-999999999-interrupted`;
      const record = JSON.stringify({ ownerPid: 999_999_999, statusPath: null });
      await writeFile(lock, record);
      await link(lock, claim);
      vi.mocked(rm).mockRejectedValueOnce(
        Object.assign(new Error("cannot remove claim"), { code }),
      );

      await recoverUpdateOperationLock(root);
      expect(await readFile(lock, "utf8")).toBe(record);
      expect(await readFile(claim, "utf8")).toBe(record);
      expect(await acquireUpdateOperationLock(root)).toBeNull();

      await recoverUpdateOperationLock(root);
      expect(await isUpdateOperationActive(root)).toBe(false);
      await expect(readFile(claim)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("leaves a replacement lock with identical contents untouched", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-lock-replaced-"));
    roots.push(root);
    const lock = path.join(root, "active-update-v1.lock");
    const record = JSON.stringify({ ownerPid: 999_999_999, statusPath: null });
    await writeFile(lock, record);
    const fs = await vi.importActual<typeof FsPromises>("node:fs/promises");
    vi.mocked(link).mockImplementationOnce(async (source, claim) => {
      await writeFile(`${lock}.new`, record);
      await fs.rename(`${lock}.new`, lock);
      await fs.link(source, claim);
    });

    await recoverUpdateOperationLock(root);

    expect(await readFile(lock, "utf8")).toBe(record);
  });

  it("preserves a concurrent local recovery claim but removes one left by an exited contender", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-contended-"));
    roots.push(root);
    const lock = path.join(root, "active-update-v1.lock");
    await writeFile(lock, JSON.stringify({ ownerPid: 999_999_999, statusPath: null }));
    const peer = `${lock}.recover-${process.pid}-peer`;
    await link(lock, peer);
    await recoverUpdateOperationLock(root);
    expect(await acquireUpdateOperationLock(root)).toBeNull();

    await rm(peer);
    await link(lock, `${lock}.recover-999999999-peer`);
    await recoverUpdateOperationLock(root);
    const next = await acquireUpdateOperationLock(root);
    expect(next).not.toBeNull();
    await next?.release();
  });

  it("discovers the latest valid status and ignores malformed state", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-state-"));
    roots.push(root);
    await status(root, "update-old", "succeeded", 10);
    const latest = await status(root, "update-new", "failed", 20);
    await mkdir(path.join(root, "update-malformed"));
    await writeFile(path.join(root, "update-malformed", "status-v1.json"), "{}");
    await expect(discoverLatestUpdateStatus(root)).resolves.toMatchObject({
      statusPath: latest,
      status: { phase: "failed", error: "permission denied" },
    });
  });

  it.each([
    { phase: "succeeded", age: 0, output: "opaque\n", restore: true },
    { phase: "failed", age: 86_400, output: "opaque\n", restore: true },
    { phase: "succeeded", age: 86_401, output: "opaque\n", restore: false },
    { phase: "failed", age: 86_401, output: "opaque\n", restore: false },
    { phase: "succeeded", age: 0, output: "", restore: true },
    { phase: "failed", age: 0, output: undefined, restore: true },
    { phase: "prepared", age: 0, output: "opaque\n", restore: false },
  ] as const)(
    "restores the recent completed status with optional output: $phase/$age/$output",
    async ({ phase, age, output, restore }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-recent-update-"));
      roots.push(root);
      const now = 1_800_000_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
      try {
        const statusPath = await status(root, "update-result", phase, now - age, output);
        const result = await discoverRecentCompletedUpdateStatus(root);
        if (restore) {
          expect(result).toMatchObject({ statusPath, status: { phase } });
          expect(result?.status.serviceStopOutput).toBe(output);
        } else expect(result).toBeNull();
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("does not resurrect an older output when the latest update has none", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-recent-update-"));
    roots.push(root);
    const now = Math.floor(Date.now() / 1000);
    await status(root, "update-old", "failed", now - 10, "old failure output\n");
    await status(root, "update-latest", "succeeded", now, "");
    await expect(discoverRecentCompletedUpdateStatus(root)).resolves.toMatchObject({
      status: { phase: "succeeded", serviceStopOutput: "" },
    });
  });

  it("reports whether a live operation lock exists", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-active-"));
    roots.push(root);
    await expect(isUpdateOperationActive(root)).resolves.toBe(false);
    const lock = await acquireUpdateOperationLock(root);
    if (!lock) throw new Error("operation lock was not acquired");
    await expect(isUpdateOperationActive(root)).resolves.toBe(true);
    await lock.release();
    await expect(isUpdateOperationActive(root)).resolves.toBe(false);
  });

  it("allows only one atomic operation lock and recovers it after terminal status", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-lock-"));
    roots.push(root);
    const first = await acquireUpdateOperationLock(root);
    if (!first) throw new Error("first update operation lock was not acquired");
    await expect(acquireUpdateOperationLock(root)).resolves.toBeNull();
    const statusPath = await status(root, "update-one", "succeeded", 20);
    await first.setStatusPath(statusPath);
    await recoverUpdateOperationLock(root);
    const second = await acquireUpdateOperationLock(root);
    if (!second) throw new Error("recovered update operation lock was not acquired");
    await second.release();
  });

  it("recovers a nonterminal operation after its transferred owner exits", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-dead-owner-"));
    roots.push(root);
    const statusPath = await status(root, "update-dead", "prepared", 20);
    await writeFile(
      path.join(root, "active-update-v1.lock"),
      `${JSON.stringify({ ownerPid: 999_999_999, statusPath })}\n`,
    );

    await recoverUpdateOperationLock(root);
    const recovered = await acquireUpdateOperationLock(root);
    if (!recovered) throw new Error("dead owner operation lock was not recovered");
    await recovered.release();
  });

  it.each(["waiting-for-exit", "installing", "restarting"] as const)(
    "marks an interrupted %s status as failed with updater.log path when its owner is dead",
    async (phase) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-interrupted-"));
      roots.push(root);
      const updatedAt = Math.floor(Date.now() / 1000) - 30;
      const statusPath = await status(
        root,
        "update-interrupted",
        phase,
        updatedAt,
        "Shared Host stopped\n",
      );
      const logPath = path.join(path.dirname(statusPath), "updater.log");
      await writeFile(logPath, "codexhost updater: services stopped; starting installation\n");
      await writeFile(
        path.join(root, "active-update-v1.lock"),
        `${JSON.stringify({ ownerPid: 999_999_999, statusPath })}\n`,
      );

      await recoverUpdateOperationLock(root);

      expect(await isUpdateOperationActive(root)).toBe(false);
      await expect(discoverRecentCompletedUpdateStatus(root)).resolves.toMatchObject({
        statusPath,
        status: {
          phase: "failed",
          updatedAt,
          serviceStopOutput: "Shared Host stopped\n",
          error: `Background Updater stopped unexpectedly during ${phase}; retry the update; updater log: ${logPath}`,
        },
      });
      await cleanupTerminalUpdateState(root, {
        now: (updatedAt + 200) * 1000,
        retentionSeconds: 100,
      });
      await expect(discoverLatestUpdateStatus(root)).resolves.toBeNull();
    },
  );

  it("finalizes an orphaned lockless installing status without disturbing a live owner", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-orphan-"));
    roots.push(root);
    const liveStatusPath = await status(root, "update-live", "installing", 100);
    await writeFile(
      path.join(root, "active-update-v1.lock"),
      `${JSON.stringify({ ownerPid: process.pid, statusPath: liveStatusPath })}\n`,
    );

    await recoverUpdateOperationLock(root);
    expect(await isUpdateOperationActive(root)).toBe(true);
    expect(JSON.parse(await readFile(liveStatusPath, "utf8"))).toMatchObject({
      phase: "installing",
    });

    await rm(path.join(root, "active-update-v1.lock"));
    await recoverUpdateOperationLock(root);
    expect(JSON.parse(await readFile(liveStatusPath, "utf8"))).toMatchObject({
      phase: "failed",
      updatedAt: 100,
      error: "Background Updater stopped unexpectedly during installing; retry the update",
    });
  });

  it.each([
    ["windows-installer", "update.exe"],
    ["macos-dmg", "update.dmg"],
    ["linux-archive", "update.tar.gz"],
  ] as const)(
    "keeps only the latest completed %s package without losing diagnostics",
    async (kind, file) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-packages-"));
      roots.push(root);
      const previous = await status(root, "update-1.2.3-old", "succeeded", 10, undefined, kind);
      const log = path.join(path.dirname(previous), "updater.log");
      await writeFile(log, "diagnostics");
      const retry = await status(root, "update-1.2.3-retry", "failed", 20, undefined, kind);
      const latest = await status(root, "update-1.2.3-latest", "failed", 30, undefined, kind);
      const active = await status(root, "update-1.2.3-active", "installing", 5, undefined, kind);
      await status(root, "update-1.2.3-incomplete", "failed", 40, undefined, kind);
      const installer = (record: string) => path.join(path.dirname(record), file);
      for (const record of [previous, retry, latest, active])
        await writeFile(installer(record), "package");

      await cleanupTerminalUpdateState(root, { now: 50_000 });

      for (const record of [previous, retry]) {
        await expect(readFile(installer(record))).rejects.toMatchObject({ code: "ENOENT" });
        await expect(readFile(record, "utf8")).resolves.toContain("1.2.3");
      }
      await expect(readFile(log, "utf8")).resolves.toBe("diagnostics");
      for (const record of [latest, active]) {
        await expect(readFile(installer(record), "utf8")).resolves.toBe("package");
      }
    },
  );

  it("cleans only old terminal operation directories", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-update-clean-"));
    roots.push(root);
    await status(root, "update-old", "succeeded", 10);
    await status(root, "update-active", "prepared", 10);
    await cleanupTerminalUpdateState(root, { now: 20_000_000, retentionSeconds: 100 });
    await expect(discoverLatestUpdateStatus(root)).resolves.toMatchObject({
      status: { phase: "prepared" },
    });
  });
});
