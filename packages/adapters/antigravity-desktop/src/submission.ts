import { createHash, randomUUID } from "node:crypto";
import { link, lstat, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Conversation, Start } from "./bridge.js";
import { hasSkillReference } from "./skills.js";
import { nativeAcceptance } from "./native-acceptance.js";
import { dataRoot, isId } from "./paths.js";
import { result } from "./receipt.js";

export const submissionTimeout = 40_000;

// Windows may briefly deny the replace while another process reads the file.
// Keep the same staged bytes. Never retry the enclosing native submission.
async function replace(tmp: string, file: string) {
  const waits = [10, 30, 70, 150, 300, 500, 1000, 1500];
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, file);
      return;
    } catch (error) {
      const wait = waits[attempt];
      const code = (error as NodeJS.ErrnoException).code;
      if (
        process.platform !== "win32" ||
        wait === undefined ||
        !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")
      )
        throw error;
      // Windows also reports EPERM when the destination is a directory.
      if (attempt === 0 && (await lstat(file).catch(() => undefined))?.isDirectory()) throw error;
      await delay(wait);
    }
  }
}

export async function publish(file: string, body: string, exclusive = false) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, body, { flag: "wx", mode: 0o600 });
    if (exclusive) await link(tmp, file);
    else await replace(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

type Entry = Conversation & {
  requestId: string;
  fingerprint: string;
  turnKey?: string;
  position: number;
  projectId: string;
  afterLines: number;
  afterStep?: number;
  executorBoundary?: number;
  imported?: true;
  expectedId?: string;
  conversationId?: string;
  deadline?: number;
  preparing?: number;
};

async function read<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function digest(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// The first call can outlive the Host turn that submitted it. Use the stable
// Host thread identity when available, even if the next call has a new turn ID.
function initialKey(cwd: string, threadId: string) {
  return digest([cwd, "thread", threadId]);
}

function failureMarker(file: string, requestId: string) {
  if (!isId(requestId)) throw new Error("Invalid Desktop request ID.");
  return join(dirname(file), requestId + ".unconfirmed");
}

export async function submissionEnded(file: string, requestId: string, deadline: unknown) {
  if (typeof deadline !== "number" || deadline <= Date.now()) return true;
  return !!(await lstat(failureMarker(file, requestId)).catch(() => undefined));
}

async function confirm(file: string, row: Entry, conversationId: string) {
  if (!isId(conversationId) || (row.expectedId && row.expectedId !== conversationId))
    throw new Error("Desktop conversation mismatch.");
  await publish(file, JSON.stringify({ ...row, deadline: undefined, conversationId }));
  await unlink(failureMarker(file, row.requestId)).catch(() => {});
  if (row.expectedId && !basename(file).startsWith(conversationId + ".")) {
    const root = dirname(dirname(file));
    await unlink(join(root, "unpaired", conversationId + ".json")).catch(() => {});
  }
  return { requestId: row.requestId, conversationId };
}

// Resolve an interrupted native acknowledgement from the App's own input.
// Never infer acceptance just from a matching title or an allocated ID.
async function accepted(home: string, file: string, row: Entry) {
  if (!isId(row.requestId)) throw new Error("Invalid Desktop request ID.");
  if (isId(row.conversationId))
    return { requestId: row.requestId, conversationId: row.conversationId };
  if (!isId(row.projectId)) return;
  const id = await nativeAcceptance(home, row);
  if (id) return confirm(file, row, id);
}

// A late Stop can supply the last piece of evidence after a failed pipe
// call. Limit native lookups to this pending record and the event's own ID.
export async function recoverStop(home: string, key: string, requestId: string, eventId: string) {
  if (!/^[a-f0-9]{64}$/u.test(key)) return;
  const file = join(dataRoot(home), "starts", key + ".json");
  const row = await read<Entry>(file);
  if (row?.requestId !== requestId || (row.expectedId && row.expectedId !== eventId)) return;
  if (row.conversationId) return row.conversationId;
  if (!isId(row.projectId)) return;
  const id = await nativeAcceptance(home, row, eventId);
  if (id === eventId) return (await confirm(file, row, id)).conversationId;
}

async function recover(
  home: string,
  file: string,
  signal: AbortSignal,
  fingerprint?: string,
  expectedTurnKey?: string,
) {
  const end = Date.now() + submissionTimeout;
  for (;;) {
    signal.throwIfAborted();
    const row = await read<Entry>(file);
    if (!row) return;
    if (fingerprint && row.fingerprint !== fingerprint)
      throw Object.assign(new Error("Desktop turn identity mismatch."), { code: "invalidRequest" });
    const receipt = await accepted(home, file, row);
    if (receipt) {
      // Only the original Turn can claim the receipt. Reopening recovers the thread separately.
      if (expectedTurnKey && row.turnKey !== expectedTurnKey)
        throw Object.assign(new Error("Reopen the thread to restore its first Desktop turn."), {
          code: "invalidState",
        });
      return receipt;
    }
    if (Date.now() >= end || (await submissionEnded(file, row.requestId, row.deadline)))
      throw new Error("Desktop submission unconfirmed. Check the App before resending.");
    await delay(150, undefined, { signal });
  }
}

export function recoverThread(home: string, cwd: string, threadId: string) {
  const file = join(dataRoot(home), "starts", initialKey(cwd, threadId) + ".json");
  return recover(home, file, AbortSignal.timeout(submissionTimeout));
}

export function submission(home: string, input: Start, turnId: string, threadId?: string) {
  const id = input.conversationId;
  if (id !== undefined && !isId(id)) throw new Error("Invalid Desktop conversation ID.");
  const turnKey = digest([input.cwd, turnId]);
  const firstKey = threadId ? initialKey(input.cwd, threadId) : turnKey;
  const key = id ? id + "." + turnKey : firstKey;
  const file = join(dataRoot(home), "starts", key + ".json");
  const fingerprint = digest([input.cwd, input.text, input.model, input.planner]);
  return {
    key,
    async recover(signal: AbortSignal) {
      if (id) {
        // A retry can carry the ID learned from the first call. Without a thread
        // identity that call used the turn key itself as its registration name.
        const first = join(dataRoot(home), "starts", firstKey + ".json");
        const row = await read<Entry>(first);
        if (row?.conversationId === id && row.turnKey === (threadId ? turnKey : undefined))
          return recover(home, first, signal, fingerprint);
      }
      return recover(home, file, signal, fingerprint, !id && threadId ? turnKey : undefined);
    },
    async reserve(
      requestId: string,
      projectId: string,
      afterLines: number,
      position: number,
      boundary?: { afterStep: number; executorBoundary: number },
    ) {
      const expectedId =
        id ?? (input.planner || hasSkillReference(input.text) ? randomUUID() : undefined);
      const row: Entry = {
        requestId,
        fingerprint,
        ...(!id && threadId ? { turnKey } : {}),
        ...(id && input.imported && position === 0 ? { imported: true } : {}),
        cwd: input.cwd,
        turns: [{ requestId, text: input.text }],
        position,
        projectId,
        afterLines,
        ...boundary,
        ...(expectedId ? { expectedId } : {}),
        deadline: Date.now() + submissionTimeout,
      };
      // Only this phase is safe to discard if the writer dies. Older files without
      // a preparing PID may already have reached the App.
      await publish(file, JSON.stringify({ ...row, preparing: process.pid }), true);
      return {
        // StartCascade can allocate an App conversation before the prompt is sent.
        // Keep a candidate for manual reconciliation even if we release the unsent
        // request. Only a confirmed submission can promote it to a session.
        async prepareCascade() {
          if (id || !expectedId) throw new Error("Unexpected Desktop conversation creation.");
          await publish(
            join(dataRoot(home), "unpaired", expectedId + ".json"),
            JSON.stringify({ requestId, projectId, startKey: key }),
            true,
          );
          return expectedId;
        },
        dispatch: () => publish(file, JSON.stringify(row)),
        commit: (conversationId: string) => confirm(file, row, conversationId),
        async release() {
          const current = await read<Entry>(file);
          if (current?.requestId !== requestId || (await accepted(home, file, current)))
            return false;
          await unlink(file);
          return true;
        },
        async unconfirmed() {
          const current = await read<Entry>(file);
          if (current?.requestId !== requestId || (await accepted(home, file, current))) return;
          // A reader may have confirmed the ID since our lookup. Never replace its journal.
          const marker = failureMarker(file, requestId);
          await writeFile(marker, "", { mode: 0o600, flag: "wx" }).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code !== "EEXIST") throw error;
            },
          );
          const latest = await read<Entry>(file);
          if (latest?.requestId !== requestId || latest.conversationId)
            await unlink(marker).catch(() => {});
        },
      };
    },
  };
}

// Check this once before publishing the new pipe. A deadline expiring does not
// prove that a running Sidecar has stopped preparing its request.
export async function discardAbandonedPreparations(root: string) {
  const discarded: string[] = [];
  const dir = join(root, "starts");
  for (const name of await readdir(dir)) {
    if (!/^(?:[0-9a-f-]{36}\.)?[a-f0-9]{64}\.json$/u.test(name)) continue;
    const file = join(dir, name);
    const row = await read<Entry>(file).catch(() => undefined);
    const pid = row?.preparing;
    if (
      !row ||
      !isId(row.requestId) ||
      row.conversationId ||
      !pid ||
      !Number.isSafeInteger(pid) ||
      pid < 1
    )
      continue;
    try {
      process.kill(pid, 0);
      continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") continue;
    }
    // The writer may have dispatched between our first read and its exit.
    const current = await read<Entry>(file);
    if (current?.requestId !== row.requestId || current.preparing !== pid || current.conversationId)
      continue;
    await unlink(join(root, "pending", row.requestId + ".json")).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      },
    );
    await unlink(file);
    discarded.push(row.requestId);
  }
  return discarded;
}

// A sessions file is a cache. Reconcile accepted follow-ups by their saved
// position even when a prior index replacement left the old file intact.
export async function storedSession(home: string, id: string): Promise<Conversation | undefined> {
  if (!isId(id)) return;
  const root = dataRoot(home);
  const dir = join(root, "starts");
  const files = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  let session = await read<Conversation>(join(root, "sessions", id + ".json")).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "EISDIR") throw error;
      return undefined;
    },
  );
  const records: Entry[] = [];
  for (const name of files) {
    const followUp = name.startsWith(id + ".") && /^[a-f0-9]{64}\.json$/u.test(name.slice(37));
    if (!followUp && (session || !/^[a-f0-9]{64}\.json$/u.test(name))) continue;
    const file = join(dir, name);
    const row = await read<Entry>(file);
    if (!row) continue;
    if (!followUp) {
      if (row.conversationId === id) session = { cwd: row.cwd, turns: row.turns };
      continue;
    }
    const receipt = await accepted(home, file, row);
    if (!receipt)
      throw Object.assign(new Error("Unconfirmed Desktop follow-up."), { code: "sessionBusy" });
    if (receipt.conversationId !== id) throw new Error("Mismatched Desktop follow-up.");
    records.push(row);
  }
  for (const row of records.sort((a, b) => a.position - b.position)) {
    session ??= { cwd: row.cwd, turns: [] };
    const turn = row.turns[0];
    if (
      !turn ||
      turn.requestId !== row.requestId ||
      !Number.isSafeInteger(row.position) ||
      row.position < 0 ||
      row.position > session.turns.length ||
      (row.position < session.turns.length &&
        session.turns[row.position]?.requestId !== row.requestId)
    )
      throw new Error("Inconsistent Desktop history.");
    if (row.position === session.turns.length) session.turns.push(turn);
  }
  return session;
}

// One snapshot per history read. The start journal fills gaps in a stale index.
export async function savedPrompts(root: string, conversationId: string) {
  const prompts = new Map<string, string>();
  if (!isId(conversationId)) throw new Error("Invalid Desktop conversation ID.");
  const indexed = await read<Conversation>(join(root, "sessions", conversationId + ".json")).catch(
    () => undefined,
  );
  if (Array.isArray(indexed?.turns)) {
    for (const t of indexed.turns)
      if (isId(t?.requestId) && typeof t.text === "string" && t.text.trim())
        prompts.set(t.requestId, t.text);
  }
  let recovered = false;
  return async (requestId: string) => {
    if (!recovered && !prompts.has(requestId)) {
      recovered = true;
      const dir = join(root, "starts");
      for (const file of await readdir(dir).catch(() => [])) {
        const followUp = file.startsWith(conversationId + ".");
        const name = followUp ? file.slice(37) : file;
        if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
        const row = await read<Entry>(join(dir, file)).catch(() => undefined);
        const turn = row?.turns?.[0];
        if (
          !row ||
          !isId(row.requestId) ||
          turn?.requestId !== row.requestId ||
          typeof turn.text !== "string" ||
          !turn.text.trim() ||
          prompts.has(row.requestId)
        )
          continue;
        // A bound follow-up can receive its Stop before the Sidecar commits the ID.
        if (row.conversationId === undefined && followUp && row.expectedId === conversationId) {
          const receipt = { conversationId, requestId: row.requestId };
          if (!(await result(root, receipt, "").catch(() => undefined))) continue;
        } else if (row.conversationId !== conversationId) continue;
        prompts.set(row.requestId, turn.text);
      }
    }
    return prompts.get(requestId);
  };
}
