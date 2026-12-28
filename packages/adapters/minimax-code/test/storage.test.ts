import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { historyLedger, withHistoryDatabase } from "../src/history-storage.js";
import { dataRoot, resolveMiniMaxCode } from "../src/installation.js";

test.skipIf(process.platform === "win32")(
  "canonicalizes the real ancestor when the configured data directory does not exist",
  async () => {
    const root = realpathSync(await mkdtemp(join(tmpdir(), "minimax-data-root-")));
    try {
      const actual = join(root, "actual");
      const alias = join(root, "alias");
      await mkdir(actual);
      await symlink(actual, alias, "dir");
      expect(dataRoot({ MINIMAX_DATA_DIR: join(alias, "missing", "data") }, root)).toBe(
        join(actual, "missing", "data"),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("opens a lone WAL read-only and reads rows not present in the main file", async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "minimax-history-wal-")));
  const source = join(root, "live.sqlite");
  const live = new DatabaseSync(source);
  const dir = join(root, "v2", "sqlite");
  const copy = join(dir, "runtime-state.sqlite");
  try {
    live.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE fixture (answer TEXT); PRAGMA wal_checkpoint(TRUNCATE);",
    );
    live.exec("INSERT INTO fixture VALUES ('in WAL only');");
    await mkdir(dir, { recursive: true });
    await copyFile(source, copy);
    await copyFile(source + "-wal", copy + "-wal");
    expect(await readdir(dir)).toEqual(["runtime-state.sqlite", "runtime-state.sqlite-wal"]);
    expect(
      withHistoryDatabase(root, (db) => db.prepare("SELECT answer FROM fixture").get()),
    ).toEqual({
      answer: "in WAL only",
    });
  } finally {
    live.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves official Windows install.json with UTF-8 BOM and npmExecutable", async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "minimax-win-install-")));
  try {
    const install = join(root, ".minimax-code");
    const runtime = join(install, "runtime", "node-v22");
    const pkg = join(install, "releases", "0.8.4", "node_modules", "@minimax-ai", "code");
    const nodeExe = join(runtime, "node.exe");
    const npmCmd = join(runtime, "npm.cmd");
    const mcodeCmd = join(install, "mcode.cmd");
    const cliJs = join(pkg, "cli.js");
    await Promise.all([mkdir(runtime, { recursive: true }), mkdir(pkg, { recursive: true })]);
    await Promise.all([
      writeFile(nodeExe, ""),
      writeFile(npmCmd, ""),
      writeFile(mcodeCmd, "@echo off\r\n"),
      writeFile(cliJs, ""),
      writeFile(
        join(pkg, "package.json"),
        JSON.stringify({ name: "@minimax-ai/code", bin: { mcode: "cli.js" } }),
      ),
      writeFile(join(install, "current"), "\uFEFF0.8.4\r\n"),
      writeFile(
        join(install, "install.json"),
        `\uFEFF${JSON.stringify({
          schemaVersion: 2,
          product: "minimax-code",
          packageName: "@minimax-ai/code",
          npmExecutable: npmCmd,
          layoutVersion: 2,
        })}`,
      ),
    ]);

    expect(resolveMiniMaxCode({ PATH: "" }, mcodeCmd, "win32")).toEqual({
      executable: nodeExe,
      args: [cliJs],
    });
    expect(resolveMiniMaxCode({ USERPROFILE: root, PATH: "" }, undefined, "win32")).toEqual({
      executable: nodeExe,
      args: [cliJs],
    });

    // Legacy receipts that record nodeExecutable directly remain supported.
    await writeFile(
      join(install, "install.json"),
      JSON.stringify({
        schemaVersion: 2,
        product: "minimax-code",
        packageName: "@minimax-ai/code",
        nodeExecutable: nodeExe,
        layoutVersion: 2,
      }),
    );
    expect(resolveMiniMaxCode({ PATH: "" }, mcodeCmd, "win32")).toEqual({
      executable: nodeExe,
      args: [cliJs],
    });

    // Non-npm executables or missing sibling node.exe are rejected.
    await writeFile(
      join(install, "install.json"),
      JSON.stringify({
        schemaVersion: 2,
        product: "minimax-code",
        packageName: "@minimax-ai/code",
        npmExecutable: join(runtime, "other.cmd"),
        layoutVersion: 2,
      }),
    );
    expect(() => resolveMiniMaxCode({ PATH: "" }, mcodeCmd, "win32")).toThrow(
      "Cannot launch the configured MiniMax Code executable",
    );

    await writeFile(
      join(install, "install.json"),
      JSON.stringify({
        schemaVersion: 2,
        product: "minimax-code",
        packageName: "@minimax-ai/code",
        npmExecutable: npmCmd,
        layoutVersion: 2,
      }),
    );
    await rm(nodeExe);
    expect(() => resolveMiniMaxCode({ PATH: "" }, mcodeCmd, "win32")).toThrow(
      "Cannot launch the configured MiniMax Code executable",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("accepts manifest paths written through a symlinked data root while blocking path escapes", async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "minimax-manifest-symlink-")));
  const sessionId = `mvs_${"a".repeat(32)}`;
  const rel = `2026/01/01/12-00-00-000-session_${Buffer.from(sessionId).toString("base64url")}`;
  try {
    const actual = join(root, "actual");
    const alias = join(root, "alias");
    const outside = join(root, "outside");
    const actualSessionDir = join(actual, "v2", "sessions", rel);
    const aliasSessionDir = join(alias, "v2", "sessions", rel);
    const actualLedger = join(actualSessionDir, "messages.jsonl");
    const aliasLedger = join(aliasSessionDir, "messages.jsonl");
    const manifestPath = join(actualSessionDir, "manifest.json");
    const outsideFile = join(outside, "messages.jsonl");
    await Promise.all([
      mkdir(actualSessionDir, { recursive: true }),
      mkdir(outside, { recursive: true }),
    ]);
    await symlink(actual, alias, process.platform === "win32" ? "junction" : "dir");
    await writeFile(outsideFile, "");

    const canonicalRoot = dataRoot({ MINIMAX_DATA_DIR: alias }, root);
    expect(canonicalRoot).toBe(actual);

    const writeManifest = (paths: Record<string, unknown>) =>
      writeFile(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          layout: "v2-final-dated-session",
          sessionId,
          paths,
        }),
      );

    // Manifest written through the symlinked root before messages.jsonl exists.
    await writeManifest({ sessionDir: aliasSessionDir, messages: aliasLedger });
    expect(historyLedger(canonicalRoot, sessionId, rel)).toBe(actualLedger);

    // Manifest written through the symlinked root after messages.jsonl exists.
    await writeFile(actualLedger, "");
    expect(historyLedger(canonicalRoot, sessionId, rel)).toBe(actualLedger);

    // Escaping paths outside root/directory must still fail with invalidRequest.
    await writeManifest({ sessionDir: outside, messages: aliasLedger });
    expect(() => historyLedger(canonicalRoot, sessionId, rel)).toThrowError(
      expect.objectContaining({ code: "invalidRequest" }),
    );
    await writeManifest({ sessionDir: aliasSessionDir, messages: outsideFile });
    expect(() => historyLedger(canonicalRoot, sessionId, rel)).toThrowError(
      expect.objectContaining({ code: "invalidRequest" }),
    );

    // Nonexistent, relative, or wrong in-directory paths must fail with protocolError.
    for (const badPaths of [
      { sessionDir: join(root, "missing"), messages: aliasLedger },
      { sessionDir: aliasSessionDir, messages: join(aliasSessionDir, "other.jsonl") },
      { sessionDir: ".", messages: "messages.jsonl" },
      { sessionDir: aliasSessionDir, messages: `${aliasLedger}/` },
    ]) {
      await writeManifest(badPaths);
      expect(() => historyLedger(canonicalRoot, sessionId, rel)).toThrowError(
        expect.objectContaining({ code: "protocolError" }),
      );
    }

    if (process.platform !== "win32") {
      // A symlinked messages.jsonl escaping the session directory or dangling must be rejected.
      await writeManifest({ sessionDir: aliasSessionDir, messages: aliasLedger });
      await rm(actualLedger);
      await symlink(outsideFile, actualLedger);
      expect(() => historyLedger(canonicalRoot, sessionId, rel)).toThrowError(
        expect.objectContaining({ code: "invalidRequest" }),
      );
      await rm(actualLedger);
      await symlink(join(outside, "dangling.jsonl"), actualLedger);
      expect(() => historyLedger(canonicalRoot, sessionId, rel)).toThrowError(
        expect.objectContaining({ code: "protocolError" }),
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
