import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, readdir, mkdir, readFile, stat, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  conversation,
  failure,
  pipeName,
  sameDirectory,
  type Conversation,
  type Receipt,
  type Start,
} from "./bridge.js";
import { localHub, sendHubTurn, readMenu, type HubCall } from "./desktop-hub.js";
import { discardAbandonedPreparations, publish, submission } from "./submission.js";
import { hasSkillReference, type ConversationMetadata } from "./skills.js";
import { executorBoundary } from "./cancel.js";
import { transcriptOnly } from "./native-activity.js";
import { activeInput, interrupt, finishBinding, recheckStop } from "./stop.js";
import { answerQuestion, readQuestion, type NativeQuestion } from "./native-questions.js";
import type { HostQuestionResponse } from "@codexhost/harness-adapter";
import { pipeBuild, pipeVersion } from "./pipe.js";
import { result } from "./receipt.js";
import { boundImport, recoverSource, resumeSource, prepareDispatch } from "./native-import.js";
import { dataRoot, isEntry, isId, isModelId, sidecarId } from "./paths.js";

const execute = promisify(execFile);
const maxPrompt = 24000;
type NativeApi = (args: string[]) => Promise<unknown>;

// Match libuv's quote_cmd_arg. Each argument also costs one separator or the final NUL.
function windowsCommandLength(argv: string[]) {
  let length = 0;
  for (const arg of argv) {
    length += arg.length + 1;
    if (arg && !/[ \t"]/u.test(arg)) continue;
    length += 2;
    let slashes = 0;
    for (const char of arg) {
      if (char === '"') length += slashes + 1;
      slashes = char === "\\" ? slashes + 1 : 0;
    }
    length += slashes;
  }
  return length;
}

function createdId(value: unknown) {
  const created = (value as { newConversation?: Record<string, unknown> })?.newConversation;
  const id = created?.conversationId ?? created?.cascadeId ?? created?.id;
  if (!isId(id)) throw failure("protocolError");
  return id;
}

// The App is the only process that supplies agentapi's connection. Never copy
// shell credentials into the App or execute user text through cmd.exe.
export async function nativeApi(): Promise<NativeApi> {
  const dir = process.env.LOCALAPPDATA;
  if (!dir || !process.env.ANTIGRAVITY_LS_ADDRESS) throw failure("unavailable");
  const executable = join(
    dir,
    "Programs",
    "antigravity",
    "resources",
    "bin",
    "language_server.exe",
  );
  await access(executable);
  return async (args) => {
    const argv = ["agentapi", ...args];
    // This entry point always targets Desktop's Windows executable.
    if (windowsCommandLength([executable, ...argv]) > 32767) throw failure("commandLineTooLong");
    let command;
    try {
      command = execute(executable, argv, {
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
      });
    } catch {
      throw failure("nativeRejected");
    }
    // Failure after spawn (including timeout or unreadable stdout) does not rule
    // out delivery. A spawn failure with no PID never reached agentapi.
    const { stdout } = await command.catch(() => {
      throw failure(command.child.pid === undefined ? "nativeRejected" : "nativeFailure");
    });
    const response = JSON.parse(stdout);
    if (response.error || !response.response) throw failure("nativeFailure");
    return response.response;
  };
}

async function checkApp(home: string) {
  const cfg = join(home, ".gemini", "config");
  const config = JSON.parse(await readFile(join(cfg, "config.json"), "utf8")).sidecars?.[sidecarId];
  const hooks = JSON.parse(await readFile(join(cfg, "hooks.json"), "utf8"));
  const entries = hooks[sidecarId]?.Stop;
  if (
    !config?.enabled ||
    !isId(config.projectId) ||
    hooks[sidecarId]?.enabled === false ||
    !Array.isArray(entries) ||
    !entries.some(
      (h) =>
        h?.type === "command" && typeof h.command === "string" && h.command.includes("stop.mjs"),
    )
  ) {
    throw failure("configurationRequired");
  }
  const project = JSON.parse(
    await readFile(join(cfg, "projects", config.projectId + ".json"), "utf8"),
  );
  if (project.sidecar?.sidecarId !== sidecarId || project.id !== config.projectId)
    throw failure("configurationRequired");
  return config.projectId as string;
}

// Treat existing local App workspaces as Host folders. The App still owns file grants.
async function knownWorkspace(home: string, requested: string) {
  if (typeof requested !== "string" || !isAbsolute(requested)) return false;
  const projects = join(home, ".gemini", "config", "projects");
  for (const file of await readdir(projects)) {
    if (!file.endsWith(".json") || !isId(file.slice(0, -5))) continue;
    const project = await readFile(join(projects, file), "utf8")
      .then((raw) => JSON.parse(raw))
      .catch(() => null);
    if (
      project?.id !== file.slice(0, -5) ||
      project.sidecar ||
      !Array.isArray(project.projectResources?.resources)
    )
      continue;
    for (const resource of project.projectResources.resources) {
      try {
        const uri = new URL(resource.folderUri);
        if (
          uri.protocol === "file:" &&
          !uri.hostname &&
          sameDirectory(requested, fileURLToPath(uri)) &&
          (await stat(requested)).isDirectory()
        )
          return true;
      } catch {
        continue;
      }
    }
  }
  return false;
}

// The Sidecar and agentapi can be healthy while the optional Hub catalog
// is offline. Bound the probe below the pipe's three-second ping timeout.
async function probeMenu(home: string, hub?: HubCall) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const menu = async () => (await readMenu(home, hub ?? (await localHub(home)))).menu;
    return await Promise.race([
      menu(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Desktop catalog timed out")), 2500);
      }),
    ]);
  } catch {
    return {
      partial: true as const,
      rows: [
        { base: "default", id: "default", label: "agentapi default (Desktop catalog unavailable)" },
      ],
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function serve(
  home: string,
  cwd: string,
  api: NativeApi,
  additional: string[] = [],
  hub?: HubCall,
) {
  async function allowed(path: string) {
    return (
      sameDirectory(path, cwd) ||
      additional.some((dir) => sameDirectory(path, dir)) ||
      knownWorkspace(home, path)
    );
  }
  if (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) throw failure("configurationRequired");
  const root = dataRoot(home);
  for (const child of ["sessions", "pending", "completed", "starts", "unpaired"])
    await mkdir(join(root, child), { recursive: true, mode: 0o700 });
  for (const requestId of await discardAbandonedPreparations(root))
    await finishBinding(home, requestId);
  const sending = new Set<string>();

  // The live Hub can still see a root that was evicted from the local index.
  // Read only its status and identity. No credentials or other summaries cross the pipe.
  async function idle(
    id: string,
    step: number,
    expected?: NonNullable<Awaited<ReturnType<typeof boundImport>>>,
  ) {
    const state = await boundImport(home, id);
    if (
      !state ||
      state.step !== step ||
      (expected &&
        (state.trajectoryId !== expected.trajectoryId ||
          state.projectId !== expected.projectId ||
          !sameDirectory(state.cwd, expected.cwd) ||
          state.receipt.requestId !== expected.receipt.requestId))
    )
      return false;
    const call = hub ?? (await localHub(home));
    const response = (await call("GetAllCascadeTrajectories", {
      excludeSubtrajectories: true,
    })) as {
      trajectorySummaries?: Record<
        string,
        {
          status?: string;
          trajectoryId?: string;
          stepCount?: number;
          lastUserInputStepIndex?: number;
          notFullyIdle?: boolean;
          hasActiveChildren?: boolean;
          hasRunningSubagents?: boolean;
          backgroundTaskCount?: number;
          waitingSteps?: unknown[];
          killed?: boolean;
          trajectoryMetadata?: ConversationMetadata & {
            rootConversationId?: string;
            parentConversationId?: string;
          };
        }
      >;
    };
    const row = response?.trajectorySummaries?.[id];
    const meta = row?.trajectoryMetadata;
    return (
      row?.status === "CASCADE_RUN_STATUS_IDLE" &&
      !row.killed &&
      !row.notFullyIdle &&
      !row.hasActiveChildren &&
      !row.hasRunningSubagents &&
      !row.backgroundTaskCount &&
      !row.waitingSteps?.length &&
      row.stepCount === step + 1 &&
      (row.lastUserInputStepIndex ?? 0) === state.inputStep &&
      row.trajectoryId === state.trajectoryId &&
      meta?.rootConversationId === id &&
      !meta.parentConversationId &&
      meta.projectId === state.projectId &&
      Array.isArray(meta.workspaceUris) &&
      meta.workspaceUris.includes(state.uri)
    );
  }

  async function submit(
    input: Start & { turnId?: string; threadId?: string },
    projectId: string,
  ): Promise<Receipt> {
    const { text, conversationId } = input;
    const imported =
      input.imported && conversationId ? await resumeSource(home, conversationId) : null;
    if (input.imported && !imported) throw failure("sessionNotFound");
    if (imported && imported.candidate.running !== false) throw failure("sessionBusy");
    const targetCwd = imported?.candidate.cwd ?? input.cwd;
    if (!imported && !(await allowed(input.cwd))) throw failure("configurationRequired");
    if (input.model !== undefined && !isModelId(input.model)) throw failure("invalidRequest");
    if (
      (input.model === "orchestrator") !== (input.planner !== undefined) ||
      (input.planner !== undefined && !isModelId(input.planner))
    )
      throw failure("invalidRequest");
    const model = input.model ? ["--model=" + input.model] : [];
    if (
      !sameDirectory(input.cwd, targetCwd) ||
      typeof text !== "string" ||
      !text.trim() ||
      text.includes("\0") ||
      text.length > maxPrompt ||
      text.includes("[codexhost:") ||
      (conversationId !== undefined && !isId(conversationId))
    )
      throw failure("invalidRequest");
    if (
      typeof input.turnId !== "string" ||
      !input.turnId ||
      (input.threadId !== undefined && typeof input.threadId !== "string")
    )
      throw failure("invalidRequest");
    const entry = submission(home, input, input.turnId, input.threadId);
    const requestId = randomUUID();
    const marker = "[codexhost:" + requestId + "]";
    const prompt = text + "\n\n" + marker;
    if (conversationId && sending.has(conversationId)) throw failure("sessionBusy");
    if (conversationId) sending.add(conversationId);
    const pending = join(root, "pending", requestId + ".json");
    let record: Awaited<ReturnType<typeof entry.reserve>> | undefined;
    let dispatched = false;
    try {
      let session: Conversation = { cwd: targetCwd, turns: [] };
      let prepared: Awaited<ReturnType<typeof prepareDispatch>> | undefined;
      let resumed: { id: string; metadata: ConversationMetadata } | undefined;
      if (conversationId) {
        session = await conversation(home, conversationId, targetCwd, !!imported);
        for (const turn of session.turns) {
          const receipt = { conversationId, requestId: turn.requestId };
          if (await result(root, receipt, turn.text, false)) continue;
          await recheckStop(home, receipt);
          if (!(await result(root, receipt, turn.text, false))) throw failure("sessionBusy");
        }
        const meta = (await api(["get-conversation-metadata", conversationId])) as {
          conversationMetadata?: { metadata?: ConversationMetadata };
        };
        const metadata = meta?.conversationMetadata?.metadata;
        if (!metadata || metadata.projectId !== (imported?.projectId ?? projectId))
          throw failure("sessionNotFound");
        const recovery = imported
          ? imported.recovery
          : (await recoverSource(home, conversationId))?.recovery;
        if (
          recovery &&
          (!Array.isArray(metadata.workspaceUris) ||
            !metadata.workspaceUris.includes(recovery.uri) ||
            recovery.projectId !== metadata.projectId ||
            !sameDirectory(recovery.cwd, targetCwd))
        )
          throw failure("sessionNotFound");
        resumed = { id: conversationId, metadata };
        prepared = await prepareDispatch(
          home,
          conversationId,
          !!imported,
          recovery ? (step) => idle(conversationId, step, recovery) : undefined,
        );
      }
      const boundary = prepared?.boundary ?? { afterStep: -1, afterLines: 0 };
      let before: number | undefined;
      if (conversationId && !(await transcriptOnly(home, conversationId))) {
        before = await executorBoundary(home, conversationId);
        // A missing pre-dispatch boundary cannot be reconstructed after sending.
        if (before === undefined) throw failure("sessionBusy");
      }
      record = await entry.reserve(
        requestId,
        imported?.projectId ?? projectId,
        boundary.afterLines,
        session.turns.length,
        before === undefined
          ? undefined
          : { afterStep: boundary.afterStep, executorBoundary: before },
      );
      const bind = {
        executorBoundary: before,
        submittedAt: Date.now(),
        requestId,
        marker,
        ...boundary,
        conversationId,
        startKey: entry.key,
      };
      await publish(pending, JSON.stringify(bind));
      const reserved = record;
      const dispatch = async () => {
        // Model/skill resolution and reservation can take time. A new native
        // executor or unfinished tool must invalidate the saved boundary.
        if (
          conversationId &&
          before !== undefined &&
          (await executorBoundary(home, conversationId)) !== before
        )
          throw failure("sessionBusy");
        await prepared?.check();
        await reserved.dispatch();
        dispatched = true;
      };
      const structured = input.planner || hasSkillReference(text);
      if (!structured) await dispatch();
      const response = structured
        ? await sendHubTurn(
            hub ?? (await localHub(home)),
            home,
            input,
            imported?.projectId ?? projectId,
            prompt,
            resumed,
            record.prepareCascade,
            dispatch,
          )
        : await api(
            // agentapi stops parsing flags at the first positional argument.
            // The recipient already protects a follow-up body starting with "-".
            conversationId
              ? ["send-message", "--as-user", ...model, conversationId, prompt]
              : [
                  "new-conversation",
                  ...model,
                  "--title=CodexHost " + requestId.slice(0, 8),
                  "--",
                  prompt,
                ],
          );
      const id = conversationId ?? createdId(response);
      await record.commit(id);
      if (!conversationId) await finishBinding(home, requestId, id);
      session.turns.push({ text, requestId });
      await publish(join(root, "sessions", id + ".json"), JSON.stringify(session));
      return { conversationId: id, requestId };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (record && (!dispatched || code === "nativeRejected" || code === "commandLineTooLong")) {
        if (await record.release()) {
          await unlink(pending).catch(() => {});
          await finishBinding(home, requestId);
        }
      } else if (record) {
        await record.unconfirmed();
      }
      throw error;
    } finally {
      if (conversationId) sending.delete(conversationId);
    }
  }

  async function control(
    path: "/cancel" | "/question" | "/answer",
    data: Receipt & {
      cwd: string;
      expected?: Omit<NativeQuestion, "questions">;
      response?: HostQuestionResponse;
    },
    closed: () => boolean,
  ) {
    const { conversationId, requestId, cwd } = data;
    if (!isId(conversationId) || !isId(requestId) || typeof cwd !== "string" || !isAbsolute(cwd))
      throw failure("invalidRequest");
    // Serialize mutations with follow-ups. A read must not block Stop.
    if (sending.has(conversationId)) throw failure("sessionBusy");
    if (path !== "/question") sending.add(conversationId);
    try {
      const session = await conversation(home, conversationId, cwd);
      if (session.turns.at(-1)?.requestId !== requestId) throw failure("invalidState");
      const receipt = { conversationId, requestId };
      await recheckStop(home, receipt);
      const call = hub ?? (await localHub(home));
      if (path === "/cancel") {
        if (!(await interrupt(home, receipt, call, closed, data.expected)))
          throw failure("invalidState");
        return receipt;
      }
      const input = await activeInput(home, receipt);
      if (path === "/question") {
        const question = input && (await readQuestion(call, conversationId, input.step));
        if (input?.trajectoryId && input.trajectoryId !== question?.trajectoryId) return receipt;
        return { ...receipt, question };
      }
      if (!input || closed()) throw failure("invalidState");
      if (!data.expected || !data.response) throw failure("invalidRequest");
      if (input.trajectoryId && input.trajectoryId !== data.expected.trajectoryId)
        throw failure("invalidState");
      await answerQuestion(
        call,
        conversationId,
        input.step,
        data.expected,
        data.response,
        closed,
        async () => {
          const again = await activeInput(home, receipt);
          return again?.step === input.step && again.trajectoryId === input.trajectoryId;
        },
      );
      return receipt;
    } finally {
      if (path !== "/question") sending.delete(conversationId);
    }
  }

  // The authenticated pipe exposes only managed operations, never arbitrary Hub calls.
  const key = randomUUID();
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.headers.authorization !== "Bearer " + key) {
      res.writeHead(403).end(JSON.stringify({ code: "unavailable" }));
      return;
    }
    try {
      if (
        req.method !== "POST" ||
        !["/ping", "/start", "/cancel", "/idle", "/question", "/answer"].includes(req.url ?? "")
      )
        throw failure("invalidRequest");
      let raw = "";
      for await (const chunk of req.setEncoding("utf8")) {
        raw += chunk;
        if (raw.length > 160000) throw failure("invalidRequest");
      }
      const data = JSON.parse(raw);
      const projectId = await checkApp(home);
      if (req.url === "/idle") {
        if (!isId(data.conversationId) || !Number.isSafeInteger(data.step))
          throw failure("invalidRequest");
        res.end(JSON.stringify({ idle: await idle(data.conversationId, data.step) }));
        return;
      }
      if (
        req.url === "/ping" &&
        data.cwd !== undefined &&
        !(await allowed(data.cwd)) &&
        !(
          isId(data.importedId) &&
          sameDirectory(data.cwd, (await resumeSource(home, data.importedId))?.candidate.cwd ?? "")
        )
      )
        throw failure("configurationRequired");
      const output =
        req.url === "/ping"
          ? { version: pipeVersion, build: pipeBuild, menu: await probeMenu(home, hub) }
          : req.url === "/cancel" || req.url === "/question" || req.url === "/answer"
            ? await control(req.url, data, () => res.destroyed)
            : await submit(data, projectId);
      res.end(JSON.stringify(output));
    } catch (err) {
      const code = (err as { code?: string })?.code;
      res.statusCode = 400;
      res.end(
        JSON.stringify({
          code:
            code &&
            [
              "sessionBusy",
              "sessionNotFound",
              "invalidRequest",
              "commandLineTooLong",
              "invalidState",
              "configurationRequired",
              "protocolError",
            ].includes(code)
              ? code
              : "nativeFailure",
        }),
      );
    }
  });
  const endpoint = join(root, "endpoint");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipeName(key), () => resolve());
  });
  try {
    await publish(endpoint, key);
  } catch (error) {
    server.close();
    throw error;
  }
  return async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if ((await readFile(endpoint, "utf8").catch(() => "")) === key)
      await unlink(endpoint).catch(() => {});
  };
}

if (import.meta.main ?? isEntry(import.meta.filename)) {
  const home = homedir();
  if (
    process.platform !== "win32" ||
    !sameDirectory(dataRoot(home), process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ?? "")
  ) {
    throw failure("configurationRequired");
  }
  const close = await serve(home, process.argv[2] ?? "", await nativeApi(), process.argv.slice(3));
  process.once("SIGTERM", () => void close());
  process.once("SIGINT", () => void close());
}
