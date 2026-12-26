import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const conversationIndex = args.indexOf("--conversation");
const conversationId = conversationIndex >= 0 ? args[conversationIndex + 1] : undefined;
const outputRoot = path.resolve(".work", "verify-codexhost");
const reportPath = path.join(outputRoot, `desktop-import-${conversationId ?? "missing"}.json`);
const userHome = process.env.USERPROFILE ?? os.homedir();
const storeRoot = path.join(userHome, ".gemini", "antigravity");
const summaryPath = path.join(storeRoot, "conversation_summaries.db");
const conversationPath = conversationId
  ? path.join(storeRoot, "conversations", `${conversationId}.db`)
  : undefined;
const agy =
  process.env.AGY_BIN ?? path.join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe");

const report = { status: "failed", conversationId: conversationId ?? null, stage: "startup" };
await mkdir(outputRoot, { recursive: true });

async function sha256IfPresent(file) {
  try {
    return createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function nativeFingerprints(file) {
  return Object.fromEntries(
    await Promise.all(
      ["", "-wal", "-shm"].map(async (suffix) => [
        suffix || "db",
        await sha256IfPresent(`${file}${suffix}`),
      ]),
    ),
  );
}

function sameFingerprints(before, after) {
  return (
    before?.db === after?.db &&
    before?.["-wal"] === after?.["-wal"] &&
    before?.["-shm"] === after?.["-shm"]
  );
}

function logicalSnapshot(file) {
  const db = new DatabaseSync(file, { readOnly: true, readBigInts: true });
  try {
    const tables = [
      ...db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").iterate(),
    ]
      .map((row) => row.name)
      .filter((name) => typeof name === "string" && !name.startsWith("sqlite_"));
    const normalize = (value) => {
      if (typeof value === "bigint") return `${value}n`;
      if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
      return value;
    };
    return tables.map((name) => {
      const rows = [...db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).iterate()];
      const normalized = JSON.stringify(rows, (_key, value) => normalize(value));
      return {
        name,
        sha256: createHash("sha256").update(normalized).digest("hex"),
        count: rows.length,
      };
    });
  } finally {
    db.close();
  }
}

function summaryConversationCwd() {
  const db = new DatabaseSync(summaryPath, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ?")
      .get(conversationId);
    if (typeof row?.workspace_uris !== "string")
      throw new Error("Desktop conversation has no workspace metadata");
    const uris = JSON.parse(row.workspace_uris);
    if (!Array.isArray(uris)) throw new Error("Desktop workspace metadata is not an array");
    for (const raw of uris) {
      if (typeof raw !== "string") continue;
      try {
        const cwd = raw.startsWith("file:") ? fileURLToPath(new URL(raw)) : raw;
        if (path.isAbsolute(cwd)) return path.resolve(cwd);
      } catch {
        // Continue with the next workspace URI.
      }
    }
    throw new Error("Desktop conversation has no local workspace directory");
  } finally {
    db.close();
  }
}

function selectedSummarySnapshot() {
  const db = new DatabaseSync(summaryPath, { readOnly: true, readBigInts: true });
  try {
    const row = db
      .prepare("SELECT * FROM conversation_summaries WHERE conversation_id = ?")
      .get(conversationId);
    const normalized = JSON.stringify(row, (_key, value) =>
      typeof value === "bigint" ? `${value}n` : value,
    );
    return createHash("sha256").update(normalized).digest("hex");
  } finally {
    db.close();
  }
}

async function terminate(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  child.kill();
  const exited = await Promise.race([
    once(child, "exit").then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 5_000)),
  ]);
  return exited === true;
}

let child;
let readline;
let output = "";
const pending = new Map();
let failureStage;
try {
  if (!conversationId || !/^[0-9a-f-]{36}$/iu.test(conversationId))
    throw new Error("--conversation must be a UUID");
  if (!conversationPath) throw new Error("Conversation path unavailable");
  report.stage = "before-snapshot";
  const preferredCwd = (() => {
    try {
      return summaryConversationCwd();
    } catch {
      return process.cwd();
    }
  })();
  const beforeSummary = await nativeFingerprints(summaryPath);
  const beforeConversation = await nativeFingerprints(conversationPath);
  report.before = {
    summary: beforeSummary,
    conversation: beforeConversation,
    logicalSummary: logicalSnapshot(summaryPath),
    logicalConversation: logicalSnapshot(conversationPath),
    selectedSummary: selectedSummarySnapshot(),
  };
  report.stage = "spawn-acp";
  child = spawn(agy, ["acp", "--app-data-dir", "antigravity"], {
    cwd: preferredCwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  child.on("error", (error) => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
  });
  readline = createInterface({ input: child.stdout, crlfDelay: Infinity });
  readline.on("line", (line) => {
    output += `${line}\n`;
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id === 2 && message.result?.sessions)
      report.listedSessions = message.result.sessions.length;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(message.error.message ?? "ACP error"));
    else waiter.resolve(message.result);
  });
  let nextId = 0;
  const send = (method, params) => {
    const id = ++nextId;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return id;
  };
  const waitFor = (id, timeoutMs = 10_000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`ACP request ${id} timed out`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
    });
  report.stage = "initialize";
  const initializeId = send("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "codexhost-light-verifier", version: "1.0.0" },
    capabilities: {},
  });
  await waitFor(initializeId);
  report.stage = "list";
  const listId = send("session/list", {});
  const listedResult = await waitFor(listId);
  const listed =
    Array.isArray(listedResult?.sessions) &&
    listedResult.sessions.some((entry) => entry.sessionId === conversationId);
  report.listed = listed;
  if (!listed) throw new Error("Desktop conversation was not listed by ACP");
  const selected = listedResult.sessions.find((entry) => entry.sessionId === conversationId);
  const cwd =
    typeof selected?.cwd === "string" && path.isAbsolute(selected.cwd)
      ? selected.cwd
      : preferredCwd;
  report.cwd = cwd;
  report.stage = "resume";
  const resumeId = send("session/resume", { sessionId: conversationId, cwd });
  await waitFor(resumeId);
  report.resumed = true;
  report.status = "passed";
} catch (error) {
  failureStage = report.stage;
  report.error = error instanceof Error ? error.message : String(error);
  report.outputTail = output.slice(-4000);
} finally {
  report.stage = "cleanup.terminate";
  let terminated = true;
  try {
    terminated = await terminate(child);
    report.cleanup = { terminated };
    if (!terminated) {
      report.status = "failed";
      report.cleanupError = "ACP child did not exit within 5 seconds";
    }
  } catch (error) {
    report.status = "failed";
    report.cleanupError = error instanceof Error ? error.message : String(error);
    report.cleanup = { terminated: false };
  }
  readline?.close();
  if (summaryPath && conversationPath && report.before) {
    try {
      report.stage = "after-snapshot";
      report.after = {
        summary: await nativeFingerprints(summaryPath),
        conversation: await nativeFingerprints(conversationPath),
        logicalSummary: logicalSnapshot(summaryPath),
        logicalConversation: logicalSnapshot(conversationPath),
        selectedSummary: selectedSummarySnapshot(),
      };
      report.summarySha256Unchanged = sameFingerprints(
        report.before?.summary,
        report.after.summary,
      );
      report.conversationSha256Unchanged = sameFingerprints(
        report.before?.conversation,
        report.after.conversation,
      );
      report.logicalSnapshotUnchanged =
        JSON.stringify(report.before?.logicalSummary) ===
          JSON.stringify(report.after.logicalSummary) &&
        JSON.stringify(report.before?.logicalConversation) ===
          JSON.stringify(report.after.logicalConversation);
      report.nativeHistoryUnchanged =
        JSON.stringify(report.before?.logicalConversation) ===
        JSON.stringify(report.after.logicalConversation);
      if (report.status === "passed" && !report.nativeHistoryUnchanged) {
        report.status = "failed";
        report.error = "Desktop native database rows changed during read-only probe";
      }
    } catch (error) {
      report.status = "failed";
      report.error = report.error ?? (error instanceof Error ? error.message : String(error));
      report.cleanupError = "Post-probe snapshot failed";
      report.cleanup ??= { terminated };
    }
  }
  report.stage = report.status === "passed" ? "complete" : (failureStage ?? report.stage);
  try {
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  } catch (error) {
    report.status = "failed";
    report.error = error instanceof Error ? error.message : String(error);
  }
}
process.stdout.write(`${JSON.stringify({ ...report, reportPath })}\n`);
if (report.status !== "passed") process.exitCode = 1;
