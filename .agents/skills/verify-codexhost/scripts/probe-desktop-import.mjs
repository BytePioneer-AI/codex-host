import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const conversationIndex = args.indexOf("--conversation");
const conversationId = conversationIndex >= 0 ? args[conversationIndex + 1] : undefined;
const outputRoot = path.resolve(".work", "verify-codexhost");
const reportPath = path.join(outputRoot, `desktop-import-${conversationId ?? "missing"}.json`);
const userHome = process.env.USERPROFILE ?? os.homedir();
const summaryPath = path.join(userHome, ".gemini", "antigravity", "conversation_summaries.db");
const conversationPath = conversationId
  ? path.join(userHome, ".gemini", "antigravity", "conversations", `${conversationId}.db`)
  : undefined;
const agy =
  process.env.AGY_BIN ?? path.join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe");

const sha256 = async (file) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
const report = { status: "failed", conversationId: conversationId ?? null };
await mkdir(outputRoot, { recursive: true });
let child;
let output = "";
try {
  if (!conversationId || !/^[0-9a-f-]{36}$/iu.test(conversationId))
    throw new Error("--conversation must be a UUID");
  if (!conversationPath) throw new Error("Conversation path unavailable");
  const beforeSummary = await sha256(summaryPath);
  const beforeConversation = await sha256(conversationPath);
  const list = [];
  child = spawn(agy, ["acp", "--app-data-dir", "antigravity"], {
    cwd: process.cwd(),
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
    for (const line of chunk.split(/\r?\n/u)) {
      if (line.trim()) {
        try {
          const message = JSON.parse(line);
          if (message.id === 2 && message.result?.sessions) list.push(...message.result.sessions);
        } catch {}
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  let nextId = 0;
  const send = (method, params) => {
    const id = ++nextId;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return id;
  };
  const waitFor = (id, timeoutMs = 10_000) =>
    new Promise((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error(`ACP request ${id} timed out`)),
        timeoutMs,
      );
      const onData = (chunk) => {
        for (const line of chunk.toString().split(/\r?\n/u)) {
          if (!line.trim()) continue;
          try {
            const message = JSON.parse(line);
            if (message.id === id) {
              clearTimeout(deadline);
              child.stdout.off("data", onData);
              if (message.error) reject(new Error(message.error.message ?? "ACP error"));
              else resolve(message.result);
            }
          } catch {}
        }
      };
      child.stdout.on("data", onData);
    });
  const initializeId = send("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "codexhost-light-verifier", version: "1.0.0" },
    capabilities: {},
  });
  await waitFor(initializeId);
  const listId = send("session/list", {});
  const listedResult = await waitFor(listId);
  const listed =
    Array.isArray(listedResult?.sessions) &&
    listedResult.sessions.some((entry) => entry.sessionId === conversationId);
  report.listed = listed;
  if (!listed) throw new Error("Desktop conversation was not listed by ACP");
  const resumeId = send("session/resume", { sessionId: conversationId, cwd: process.cwd() });
  await waitFor(resumeId);
  report.resumed = true;
  report.summarySha256Unchanged = beforeSummary === (await sha256(summaryPath));
  report.conversationSha256Unchanged = beforeConversation === (await sha256(conversationPath));
  if (!report.summarySha256Unchanged || !report.conversationSha256Unchanged)
    throw new Error("Desktop native database changed during read-only probe");
  report.status = "passed";
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  report.outputTail = output.slice(-4000);
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill();
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}
process.stdout.write(`${JSON.stringify({ ...report, reportPath })}\n`);
if (report.status !== "passed") process.exitCode = 1;
