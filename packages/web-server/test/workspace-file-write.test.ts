import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RpcRegistry } from "../src/transport.ts";
import {
  WORKSPACE_FILE_WRITE_MAX_BYTES,
  WORKSPACE_FILE_WRITE_METHOD,
  registerWorkspaceFileWrite,
  workspaceFileVersionOf,
  writeConfinedWorkspaceFile,
  type WorkspaceFileWriteFsOps,
  type WorkspaceFileWriteResult,
} from "../src/workspace-file-write.ts";

function sha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

async function createTempWorkspace(): Promise<{
  root: string;
  outside: string;
  cleanup: () => Promise<void>;
}> {
  const base = await mkdtemp(join(tmpdir(), "ch-workspace-file-write-"));
  const root = join(base, "workspace");
  const outside = join(base, "outside");
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  return {
    root,
    outside,
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

test("saves UTF-8 text atomically, preserves mode, and advances optimistic lock version", async () => {
  const { root, cleanup } = await createTempWorkspace();
  try {
    await mkdir(join(root, "docs"), { recursive: true });
    const filePath = join(root, "docs", "notes.md");
    await writeFile(filePath, "# Initial\n", "utf8");
    if (process.platform !== "win32") {
      await chmod(filePath, 0o640);
    }

    const beforeStat = await lstat(filePath, { bigint: true });
    const initialVersion = workspaceFileVersionOf(beforeStat);

    const first = await writeConfinedWorkspaceFile({
      workspaceRoot: root,
      path: "docs/notes.md",
      content: "# Updated\n\nHello 世界\n",
      expectedVersion: initialVersion,
      expectedSha256: sha256("# Initial\n"),
    });

    assert.equal(first.ok, true);
    assert.equal(first.sha256, sha256("# Updated\n\nHello 世界\n"));
    assert.equal(first.bytes, Buffer.byteLength("# Updated\n\nHello 世界\n", "utf8"));
    assert.equal(typeof first.mtimeMs, "number");
    assert.notEqual(first.version, initialVersion);
    assert.equal(await readFile(filePath, "utf8"), "# Updated\n\nHello 世界\n");

    if (process.platform !== "win32") {
      const afterStat = await lstat(filePath);
      assert.equal(afterStat.mode & 0o777, 0o640);
    }

    // Subsequent save using the newly returned version and absolute path within workspace succeeds.
    const second = await writeConfinedWorkspaceFile({
      workspaceRoot: root,
      path: filePath,
      content: "# Second\n",
      expectedVersion: first.version,
    });
    assert.equal(second.ok, true);
    assert.equal(await readFile(filePath, "utf8"), "# Second\n");
  } finally {
    await cleanup();
  }
});

test("allows writing regular files outside workspace and through symlinks while rejecting directories, broken symlinks, and UNC paths", async () => {
  const { root, outside, cleanup } = await createTempWorkspace();
  try {
    const outsideFile = join(outside, "notes.txt");
    await writeFile(outsideFile, "initial outside\n", "utf8");
    const insideFile = join(root, "inside.md");
    await writeFile(insideFile, "inside\n", "utf8");

    const relWrite = await writeConfinedWorkspaceFile({
      workspaceRoot: root,
      path: "../outside/notes.txt",
      content: "updated via relative ..\n",
    });
    assert.equal(relWrite.ok, true);
    assert.equal(await readFile(outsideFile, "utf8"), "updated via relative ..\n");

    const absWrite = await writeConfinedWorkspaceFile({
      workspaceRoot: root,
      path: outsideFile,
      content: "updated via absolute\n",
      expectedVersion: relWrite.version,
    });
    assert.equal(absWrite.ok, true);
    assert.equal(await readFile(outsideFile, "utf8"), "updated via absolute\n");

    if (process.platform !== "win32") {
      const outsideLink = join(root, "escape.md");
      await symlink(outsideFile, outsideLink);
      const outsideDirLink = join(root, "escape-dir");
      await symlink(outside, outsideDirLink);
      const internalLink = join(root, "internal-link.md");
      await symlink(insideFile, internalLink);
      const brokenLink = join(root, "broken.md");
      await symlink(join(outside, "missing.txt"), brokenLink);

      const viaFileLink = await writeConfinedWorkspaceFile({
        workspaceRoot: root,
        path: "escape.md",
        content: "updated via file symlink\n",
      });
      assert.equal(viaFileLink.ok, true);
      assert.equal(await readFile(outsideFile, "utf8"), "updated via file symlink\n");
      assert.equal((await lstat(outsideLink)).isSymbolicLink(), true);

      const viaDirLink = await writeConfinedWorkspaceFile({
        workspaceRoot: root,
        path: "escape-dir/notes.txt",
        content: "updated via dir symlink\n",
      });
      assert.equal(viaDirLink.ok, true);
      assert.equal(await readFile(outsideFile, "utf8"), "updated via dir symlink\n");

      const viaInternalLink = await writeConfinedWorkspaceFile({
        workspaceRoot: root,
        path: "internal-link.md",
        content: "via internal symlink\n",
      });
      assert.equal(viaInternalLink.ok, true);
      assert.equal(await readFile(insideFile, "utf8"), "via internal symlink\n");
      assert.equal((await lstat(internalLink)).isSymbolicLink(), true);

      await assert.rejects(
        writeConfinedWorkspaceFile({
          workspaceRoot: root,
          path: "broken.md",
          content: "should fail",
        }),
        { code: "workspace-file/not-found" },
      );

      await assert.rejects(
        writeConfinedWorkspaceFile({
          workspaceRoot: root,
          path: "escape-dir",
          content: "dir write",
        }),
        { code: "workspace-file/not-regular-file" },
      );
    }

    await assert.rejects(
      writeConfinedWorkspaceFile({
        workspaceRoot: root,
        path: outside,
        content: "dir write",
      }),
      { code: "workspace-file/not-regular-file" },
    );

    await assert.rejects(
      writeConfinedWorkspaceFile({
        workspaceRoot: root,
        path: "//server/share/file.txt",
        content: "unc",
      }),
      { code: "gateway/bad-request" },
    );

    // Absolute paths succeed even when workspaceRoot is empty (projectless) or deleted
    const deletedRoot = join(outside, "deleted-worktree");
    for (const missingRoot of ["", deletedRoot] as const) {
      const absNoRoot = await writeConfinedWorkspaceFile({
        workspaceRoot: missingRoot,
        path: outsideFile,
        content: `written with root=${missingRoot}\n`,
      });
      assert.equal(absNoRoot.ok, true);
      assert.equal(await readFile(outsideFile, "utf8"), `written with root=${missingRoot}\n`);

      await assert.rejects(
        writeConfinedWorkspaceFile({
          workspaceRoot: missingRoot,
          path: "relative.txt",
          content: "needs root",
        }),
        { code: "workspace-file/not-found" },
      );
    }

    // RPC registration allows known projectless sessions ("") for absolute paths while rejecting unknown sessions (undefined)
    const rpc = new RpcRegistry();
    registerWorkspaceFileWrite(rpc, (sessionId) => (sessionId === "projectless" ? "" : undefined));
    const projectlessRpc = await rpc.dispatch(WORKSPACE_FILE_WRITE_METHOD, {
      args: { sessionId: "projectless", path: outsideFile, content: "projectless rpc\n" },
    });
    assert.equal(projectlessRpc.ok, true);
    assert.equal(await readFile(outsideFile, "utf8"), "projectless rpc\n");

    const unknownRpc = await rpc.dispatch(WORKSPACE_FILE_WRITE_METHOD, {
      args: { sessionId: "unknown", path: outsideFile, content: "blocked\n" },
    });
    assert.equal(unknownRpc.ok, false);
    assert.equal(unknownRpc.error.code, "workspace-file/not-found");
  } finally {
    await cleanup();
  }
});

test("rejects oversized payloads (> 2 MiB) and binary NUL byte content", async () => {
  const { root, cleanup } = await createTempWorkspace();
  try {
    const filePath = join(root, "doc.txt");
    await writeFile(filePath, "clean\n", "utf8");

    await assert.rejects(
      writeConfinedWorkspaceFile({
        workspaceRoot: root,
        path: "doc.txt",
        content: "a".repeat(WORKSPACE_FILE_WRITE_MAX_BYTES + 1),
      }),
      { code: "workspace-file/too-large" },
    );

    await assert.rejects(
      writeConfinedWorkspaceFile({
        workspaceRoot: root,
        path: "doc.txt",
        content: "hello\0world",
      }),
      { code: "workspace-file/not-text" },
    );

    assert.equal(await readFile(filePath, "utf8"), "clean\n");
  } finally {
    await cleanup();
  }
});

test("detects external modifications, returns latest disk snapshot on conflict, and allows force overwrite", async () => {
  const { root, cleanup } = await createTempWorkspace();
  try {
    const filePath = join(root, "plan.md");
    await writeFile(filePath, "# V1\n", "utf8");
    const v1Stat = await lstat(filePath, { bigint: true });
    const v1Version = workspaceFileVersionOf(v1Stat);

    // Simulate an Agent editing the file externally while the user edits in the browser.
    await writeFile(filePath, "# V2 from Agent\n", "utf8");
    const v2Stat = await lstat(filePath, { bigint: true });
    const v2Version = workspaceFileVersionOf(v2Stat);

    const conflict = await writeConfinedWorkspaceFile({
      workspaceRoot: root,
      path: "plan.md",
      content: "# User Draft\n",
      expectedVersion: v1Version,
    });

    assert.equal(conflict.ok, false);
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.currentVersion, v2Version);
    assert.equal(conflict.currentSha256, sha256("# V2 from Agent\n"));
    assert.equal(conflict.currentContent, "# V2 from Agent\n");
    assert.equal(conflict.bytes, Buffer.byteLength("# V2 from Agent\n", "utf8"));
    assert.equal(typeof conflict.mtimeMs, "number");
    // Disk must remain untouched on conflict.
    assert.equal(await readFile(filePath, "utf8"), "# V2 from Agent\n");

    // Stale expectedSha256 alone also triggers conflict.
    const shaConflict = await writeConfinedWorkspaceFile({
      workspaceRoot: root,
      path: "plan.md",
      content: "# User Draft\n",
      expectedSha256: sha256("# V1\n"),
    });
    assert.equal(shaConflict.ok, false);
    assert.equal(shaConflict.conflict, true);

    // Explicit force: true overwrites despite stale expectedVersion.
    const forced = await writeConfinedWorkspaceFile({
      workspaceRoot: root,
      path: "plan.md",
      content: "# User Draft Forced\n",
      expectedVersion: v1Version,
      force: true,
    });
    assert.equal(forced.ok, true);
    assert.equal(forced.sha256, sha256("# User Draft Forced\n"));
    assert.equal(await readFile(filePath, "utf8"), "# User Draft Forced\n");

    const fsPromises = await import("node:fs/promises");
    const raced = await writeConfinedWorkspaceFile({
      workspaceRoot: root,
      path: "plan.md",
      content: "# User Draft\n",
      fsOps: {
        ...fsPromises,
        platform: process.platform,
        beforeWrite: async (realPath) => writeFile(realPath, "# External during save\n"),
      },
    });
    assert.equal(raced.ok, false);
    assert.equal(raced.currentContent, "# External during save\n");
    assert.equal(await readFile(filePath, "utf8"), "# External during save\n");
  } finally {
    await cleanup();
  }
});

test("RPC handler rejects remote sessions with remote/write-unsupported and serves local writes", async () => {
  const { root, cleanup } = await createTempWorkspace();
  try {
    const filePath = join(root, "README.md");
    await writeFile(filePath, "# Hello\n", "utf8");

    const rpc = new RpcRegistry();
    registerWorkspaceFileWrite(rpc, (sessionId) =>
      sessionId === "local-session-1" ? root : undefined,
    );

    const remoteRes = await rpc.dispatch(WORKSPACE_FILE_WRITE_METHOD, {
      args: {
        sessionId: "web-remote:peer-1:thread-1",
        path: "README.md",
        content: "# Blocked\n",
      },
    });
    assert.equal(remoteRes.ok, false);
    assert.equal(remoteRes.error.code, "remote/write-unsupported");

    const remoteControlRes = await rpc.dispatch(WORKSPACE_FILE_WRITE_METHOD, {
      args: {
        sessionId: "remote-control:thread-1",
        path: "README.md",
        content: "# Blocked\n",
      },
    });
    assert.equal(remoteControlRes.ok, false);
    assert.equal(remoteControlRes.error.code, "remote/write-unsupported");

    const localRes = await rpc.dispatch(WORKSPACE_FILE_WRITE_METHOD, {
      args: {
        sessionId: "local-session-1",
        path: "README.md",
        content: "# Saved via RPC\n",
      },
    });
    assert.equal(localRes.ok, true);
    const value = localRes.value as WorkspaceFileWriteResult;
    assert.equal(value.ok, true);
    assert.equal(await readFile(filePath, "utf8"), "# Saved via RPC\n");
  } finally {
    await cleanup();
  }
});

test(
  "concurrent RPC saves share the real file version across sessions and path forms",
  { timeout: 10_000 },
  async () => {
    const { root, cleanup } = await createTempWorkspace();
    try {
      const fsPromises = await import("node:fs/promises");
      const directory = join(root, "docs");
      await mkdir(directory);
      const filePath = join(directory, "notes.md");
      for (const withExpectedVersion of [true, false]) {
        await writeFile(filePath, "initial\n");
        const expectedVersion = workspaceFileVersionOf(await lstat(filePath, { bigint: true }));
        const ready = Promise.withResolvers<void>();
        let arrivals = 0;
        const rpc = new RpcRegistry();
        registerWorkspaceFileWrite(rpc, (id) => (id.endsWith("0") ? directory : root), {
          ...fsPromises,
          platform: process.platform,
          beforeWrite: async () => {
            if (++arrivals === 6) ready.resolve();
            await ready.promise;
          },
        });
        const results = await Promise.all(
          Array.from({ length: 6 }, async (_, index) => {
            const response = await rpc.dispatch(WORKSPACE_FILE_WRITE_METHOD, {
              args: {
                sessionId: `local-session-${index}`,
                path: index % 2 === 0 ? filePath : "./docs/notes.md",
                content: `save ${index}\n`,
                ...(withExpectedVersion
                  ? { expectedVersion, expectedSha256: sha256("initial\n") }
                  : {}),
              },
            });
            assert.equal(response.ok, true);
            return response.value as WorkspaceFileWriteResult;
          }),
        );
        const successes = results.filter((result) => result.ok);
        assert.equal(successes.length, 1);
        const [winner] = successes;
        assert.ok(winner);
        const currentContent = await readFile(filePath, "utf8");
        assert.equal(winner.sha256, sha256(currentContent));
        assert.equal(
          winner.version,
          workspaceFileVersionOf(await lstat(filePath, { bigint: true })),
        );
        for (const result of results) {
          if (result.ok) continue;
          assert.deepEqual(result, {
            ok: false,
            conflict: true,
            currentVersion: winner.version,
            currentSha256: winner.sha256,
            currentContent,
            bytes: winner.bytes,
            mtimeMs: winner.mtimeMs,
          });
        }
      }
    } finally {
      await cleanup();
    }
  },
);

test(
  "a failed save releases its file for later writes while other files and cancellation proceed",
  { timeout: 10_000 },
  async () => {
    const { root, cleanup } = await createTempWorkspace();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      const fsPromises = await import("node:fs/promises");
      const filePath = join(root, "notes.md");
      await writeFile(filePath, "original\n");
      await writeFile(join(root, "other.md"), "other\n");
      const input = { workspaceRoot: root, path: filePath, content: "updated\n" };
      const failed = assert.rejects(
        writeConfinedWorkspaceFile({
          ...input,
          fsOps: {
            ...fsPromises,
            platform: process.platform,
            rename: async () => {
              entered.resolve();
              await release.promise;
              throw Object.assign(new Error("I/O failure"), { code: "EIO" });
            },
          },
        }),
        { code: "EIO" },
      );
      await entered.promise;

      const controller = new AbortController();
      const cancelled = assert.rejects(
        writeConfinedWorkspaceFile({ ...input, content: "cancelled\n", signal: controller.signal }),
        { code: "gateway/cancelled" },
      );
      const next = writeConfinedWorkspaceFile({ ...input, force: true });
      const other = await writeConfinedWorkspaceFile({ ...input, path: "other.md" });
      assert.equal(other.ok, true);
      assert.equal(await readFile(filePath, "utf8"), "original\n");
      controller.abort();
      release.resolve();

      await Promise.all([failed, cancelled]);
      const saved = await next;
      assert.equal(saved.ok, true);
      assert.equal(await readFile(filePath, "utf8"), input.content);
      assert.deepEqual((await readdir(root)).sort(), ["notes.md", "other.md"]);
    } finally {
      release.resolve();
      await cleanup();
    }
  },
);

test("preserves UTF-8 BOM and CRLF bytes on conflict snapshots and successful saves", async () => {
  const { root, cleanup } = await createTempWorkspace();
  try {
    const filePath = join(root, "bom-crlf.md");
    const initialRaw = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("# Heading\r\nLine 1\r\n", "utf8"),
    ]);
    await writeFile(filePath, initialRaw);

    const v1Stat = await lstat(filePath, { bigint: true });
    const v1Version = workspaceFileVersionOf(v1Stat);
    const v1Sha = createHash("sha256").update(initialRaw).digest("hex");

    // External update also starts with UTF-8 BOM and CRLF.
    const externalRaw = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("# Heading\r\nExternal\r\n", "utf8"),
    ]);
    await writeFile(filePath, externalRaw);
    const v2Sha = createHash("sha256").update(externalRaw).digest("hex");

    const conflict = await writeConfinedWorkspaceFile({
      workspaceRoot: root,
      path: "bom-crlf.md",
      content: "\uFEFF# Heading\r\nMine\r\n",
      expectedVersion: v1Version,
      expectedSha256: v1Sha,
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.currentSha256, v2Sha);
    assert.equal(conflict.currentContent, "\uFEFF# Heading\r\nExternal\r\n");

    const saved = await writeConfinedWorkspaceFile({
      workspaceRoot: root,
      path: "bom-crlf.md",
      content: "\uFEFF# Heading\r\nSaved\r\n",
      expectedVersion: conflict.currentVersion,
      expectedSha256: conflict.currentSha256,
    });
    assert.equal(saved.ok, true);
    const writtenBytes = await readFile(filePath);
    assert.deepEqual(writtenBytes.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    assert.equal(writtenBytes.toString("utf8"), "\uFEFF# Heading\r\nSaved\r\n");
  } finally {
    await cleanup();
  }
});

test("propagates real datasync/sync failures, falls back only on unsupported errnos, and cleans temp files", async () => {
  const { root, cleanup } = await createTempWorkspace();
  try {
    const filePath = join(root, "sync.md");
    await writeFile(filePath, "original\n", "utf8");
    const fsPromises = await import("node:fs/promises");

    // 1. Real EIO from datasync() must abort before rename and clean temp files.
    let renameCalled = false;
    const eioFsOps: WorkspaceFileWriteFsOps = {
      lstat: fsPromises.lstat,
      realpath: fsPromises.realpath,
      unlink: fsPromises.unlink,
      platform: process.platform,
      rename: async (from, to) => {
        renameCalled = true;
        return fsPromises.rename(from, to);
      },
      open: async (path, flags, mode) => {
        const handle = await fsPromises.open(path, flags, mode);
        if (String(path).includes(".codexhost-write-")) {
          handle.datasync = async () => {
            throw Object.assign(new Error("I/O failure"), { code: "EIO" });
          };
          handle.sync = async () => {
            throw new Error("sync should not be called after EIO");
          };
        }
        return handle;
      },
    };

    await assert.rejects(
      writeConfinedWorkspaceFile({
        workspaceRoot: root,
        path: "sync.md",
        content: "should not land\n",
        fsOps: eioFsOps,
      }),
      { code: "EIO" },
    );
    assert.equal(renameCalled, false);
    assert.equal(await readFile(filePath, "utf8"), "original\n");
    assert.deepEqual(await readdir(root), ["sync.md"]);

    // 2. ENOSYS from datasync() falls back to sync(); ENOSPC from sync() must abort before rename.
    let syncCalled = false;
    const enospcFallbackOps: WorkspaceFileWriteFsOps = {
      ...eioFsOps,
      rename: async (from, to) => {
        renameCalled = true;
        return fsPromises.rename(from, to);
      },
      open: async (path, flags, mode) => {
        const handle = await fsPromises.open(path, flags, mode);
        if (String(path).includes(".codexhost-write-")) {
          handle.datasync = async () => {
            throw Object.assign(new Error("not implemented"), { code: "ENOSYS" });
          };
          handle.sync = async () => {
            syncCalled = true;
            throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
          };
        }
        return handle;
      },
    };

    await assert.rejects(
      writeConfinedWorkspaceFile({
        workspaceRoot: root,
        path: "sync.md",
        content: "should not land either\n",
        fsOps: enospcFallbackOps,
      }),
      { code: "ENOSPC" },
    );
    assert.equal(syncCalled, true);
    assert.equal(renameCalled, false);
    assert.equal(await readFile(filePath, "utf8"), "original\n");
    assert.deepEqual(await readdir(root), ["sync.md"]);

    // 3. ENOTSUP from datasync() with succeeding sync() commits atomically.
    syncCalled = false;
    const supportedFallbackOps: WorkspaceFileWriteFsOps = {
      ...eioFsOps,
      rename: fsPromises.rename,
      open: async (path, flags, mode) => {
        const handle = await fsPromises.open(path, flags, mode);
        if (String(path).includes(".codexhost-write-")) {
          handle.datasync = async () => {
            throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
          };
          handle.sync = async () => {
            syncCalled = true;
          };
        }
        return handle;
      },
    };

    const ok = await writeConfinedWorkspaceFile({
      workspaceRoot: root,
      path: "sync.md",
      content: "synced via fallback\n",
      fsOps: supportedFallbackOps,
    });
    assert.equal(ok.ok, true);
    assert.equal(syncCalled, true);
    assert.equal(await readFile(filePath, "utf8"), "synced via fallback\n");
  } finally {
    await cleanup();
  }
});

test("stops reading oversized files at the 2 MiB cap and blocks force overwrite on oversized or non-UTF-8 targets", async () => {
  const { root, cleanup } = await createTempWorkspace();
  try {
    const fsPromises = await import("node:fs/promises");

    // 1. Streaming read must break as soon as bytes read exceed WORKSPACE_FILE_WRITE_MAX_BYTES.
    const streamedPath = join(root, "growing.txt");
    await writeFile(streamedPath, "seed\n", "utf8");
    const seedStat = await lstat(streamedPath, { bigint: true });
    let readCalls = 0;
    const boundedReadOps: WorkspaceFileWriteFsOps = {
      lstat: fsPromises.lstat,
      realpath: fsPromises.realpath,
      rename: fsPromises.rename,
      unlink: fsPromises.unlink,
      platform: process.platform,
      open: async (path, flags, mode) => {
        const handle = await fsPromises.open(path, flags, mode);
        if (path === (await fsPromises.realpath(streamedPath))) {
          const origStat = handle.stat.bind(handle);
          handle.stat = (async (opts?: unknown) => {
            const st = await origStat(opts as never);
            // Report small stat size to exercise the read-loop cap break.
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
              size: typeof st.size === "bigint" ? 128n : 128,
            });
          }) as typeof handle.stat;
          handle.read = (async (buffer: Buffer) => {
            readCalls += 1;
            buffer.fill(0x61);
            return { bytesRead: buffer.length, buffer };
          }) as typeof handle.read;
        }
        return handle;
      },
    };

    const maxExpectedReads = Math.floor(WORKSPACE_FILE_WRITE_MAX_BYTES / (64 * 1024)) + 1;
    const conflict = await writeConfinedWorkspaceFile({
      workspaceRoot: root,
      path: "growing.txt",
      content: "mine\n",
      expectedVersion: "stale-version",
      fsOps: boundedReadOps,
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.currentContent, undefined);
    assert.equal(readCalls, maxExpectedReads);

    // 2. Real oversized file on disk rejects force overwrite with workspace-file/too-large.
    const hugePath = join(root, "huge.txt");
    const hugePayload = Buffer.alloc(WORKSPACE_FILE_WRITE_MAX_BYTES + 16, 0x41);
    await writeFile(hugePath, hugePayload);
    await assert.rejects(
      writeConfinedWorkspaceFile({
        workspaceRoot: root,
        path: "huge.txt",
        content: "overwrite\n",
        force: true,
      }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === "workspace-file/too-large" && err.details?.reason === "too_large",
    );
    assert.equal((await lstat(hugePath)).size, hugePayload.byteLength);

    // 3. Binary NUL and invalid UTF-8 targets (including mid-save replacement) reject force overwrite.
    const binPath = join(root, "blob.dat");
    const nulBytes = Buffer.from([0x41, 0x00, 0x42]);
    await writeFile(binPath, nulBytes);
    await assert.rejects(
      writeConfinedWorkspaceFile({
        workspaceRoot: root,
        path: "blob.dat",
        content: "overwrite\n",
        force: true,
      }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === "workspace-file/not-text" && err.details?.reason === "binary_or_non_utf8",
    );
    assert.deepEqual(await readFile(binPath), nulBytes);

    const racePath = join(root, "raced.txt");
    await writeFile(racePath, "initial utf8\n", "utf8");
    const v1 = workspaceFileVersionOf(await lstat(racePath, { bigint: true }));
    const invalidUtf8 = Buffer.from([0xff, 0xfe, 0x80, 0x81]);
    await assert.rejects(
      writeConfinedWorkspaceFile({
        workspaceRoot: root,
        path: "raced.txt",
        content: "forced edit\n",
        expectedVersion: v1,
        force: true,
        fsOps: {
          lstat: fsPromises.lstat,
          open: fsPromises.open,
          realpath: fsPromises.realpath,
          rename: fsPromises.rename,
          unlink: fsPromises.unlink,
          platform: process.platform,
          beforeWrite: async (realPath) => {
            await writeFile(realPath, invalidUtf8);
          },
        },
      }),
      (err: { code?: string; details?: { reason?: string } }) =>
        err.code === "workspace-file/not-text" && err.details?.reason === "binary_or_non_utf8",
    );
    assert.deepEqual(await readFile(racePath), invalidUtf8);
  } finally {
    await cleanup();
  }
});
