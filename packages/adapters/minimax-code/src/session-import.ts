import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import type {
  HarnessResult,
  HarnessSessionImportCapability,
  HarnessSessionImportSource,
} from "@codexhost/harness-adapter";
import {
  SessionImportScope,
  isStorageAccessError,
  optionalLstat,
  sessionImportCandidate,
  sessionImportTitle,
} from "@codexhost/harness-adapter/session-import";
import type { HarnessSessionImportCandidate } from "@codexhost/shared-contracts";

import { readHistory, sessionRef } from "./history.js";
import { historyLedger, validateColumns, withHistoryDatabase } from "./history-storage.js";
import { dataRoot } from "./installation.js";
import { isSessionId, MiniMaxError } from "./native.js";

// Subagent rows belong to their parent Session and are read through it, never imported alone.
const SUBAGENT_SESSION_KINDS = new Set(["task", "subagent", "subagent_resume"]);

interface SessionRow {
  workspace: string;
  relative: unknown;
}

/**
 * Adapter-owned, read-only discovery over the mcode SQLite session catalog and its `messages.jsonl`
 * ledger. It never starts mcode, copies a Transcript, or writes native files; resume stays ACP
 * `session/load` using the recorded working directory and native Session ID.
 */
export class MiniMaxCodeSessionImport implements HarnessSessionImportCapability {
  readonly #environment: NodeJS.ProcessEnv;
  readonly #scope = new SessionImportScope({
    closedMessage: "MiniMax Code Adapter is closed",
    unavailableMessage:
      "MiniMax Code sessions could not be read; close native clients, check storage access and retry",
    notFoundMessage: "MiniMax Code Session is no longer importable",
  });

  constructor(environment: NodeJS.ProcessEnv) {
    // Resolution is delayed until a read so an unreadable data root cannot fail Adapter loading.
    this.#environment = environment;
  }

  listCandidates(): Promise<HarnessResult<readonly HarnessSessionImportCandidate[]>> {
    return this.#scope.read(async (signal) => {
      const root = dataRoot(this.#environment, process.cwd());
      const candidates: HarnessSessionImportCandidate[] = [];
      for (const [nativeSessionId, matches] of await this.#rows(root)) {
        signal.throwIfAborted();
        // The same identity in two places cannot be resumed unambiguously; none of the copies
        // becomes a candidate until the conflict disappears.
        if (matches.length !== 1 || !matches[0]) continue;
        const source = await this.#source(root, nativeSessionId, matches[0], signal);
        if (source) candidates.push(source.candidate);
      }
      return candidates;
    });
  }

  resolveCandidate(nativeSessionId: string): Promise<HarnessResult<HarnessSessionImportSource>> {
    return this.#scope.resolve(async (signal) => {
      const root = dataRoot(this.#environment, process.cwd());
      const matches = (await this.#rows(root)).get(nativeSessionId);
      if (matches?.length !== 1 || !matches[0]) return null;
      return this.#source(root, nativeSessionId, matches[0], signal);
    });
  }

  close(): Promise<void> {
    return this.#scope.close();
  }

  /** Session IDs grouped by every catalog row claiming them. A missing store is an empty list. */
  async #rows(root: string): Promise<Map<string, SessionRow[]>> {
    const grouped = new Map<string, SessionRow[]>();
    const dbPath = path.join(root, "v2", "sqlite", "runtime-state.sqlite");
    let info;
    try {
      info = await optionalLstat(dbPath);
    } catch (error) {
      if (isStorageAccessError(error)) throw error;
      return grouped;
    }
    if (!info || !info.isFile()) return grouped;

    return withHistoryDatabase(root, (db) => {
      validateColumns(db, "local_runtime_sessions", {
        session_id: "TEXT",
        workspace_dir: "TEXT",
        history_relative_dir: "TEXT",
      });
      const columns = new Set(
        db
          .prepare("PRAGMA table_info(local_runtime_sessions)")
          .all()
          .map((column) => String(column.name)),
      );
      const hasParent = columns.has("parent_session_id");
      const hasKind = columns.has("session_kind");
      const selected = [
        "session_id",
        "workspace_dir",
        "history_relative_dir",
        ...(hasParent ? ["parent_session_id"] : []),
        ...(hasKind ? ["session_kind"] : []),
      ].join(", ");
      for (const row of db.prepare(`SELECT ${selected} FROM local_runtime_sessions`).all()) {
        if (
          (hasParent &&
            typeof row.parent_session_id === "string" &&
            row.parent_session_id.length > 0) ||
          (hasKind &&
            typeof row.session_kind === "string" &&
            SUBAGENT_SESSION_KINDS.has(row.session_kind))
        )
          continue;
        const id = row.session_id;
        if (!isSessionId(id)) continue;
        const matches = grouped.get(id) ?? [];
        matches.push({ workspace: String(row.workspace_dir), relative: row.history_relative_dir });
        grouped.set(id, matches);
      }
      return grouped;
    });
  }

  async #source(
    root: string,
    nativeSessionId: string,
    row: SessionRow,
    signal: AbortSignal,
  ): Promise<HarnessSessionImportSource | null> {
    signal.throwIfAborted();
    const workspace = row.workspace;
    if (typeof workspace !== "string" || !path.isAbsolute(workspace) || workspace.includes("\0"))
      return null;
    let cwd: string;
    try {
      cwd = await realpath(workspace);
      if (!(await stat(cwd)).isDirectory()) return null;
      // Resume resolves a relative data root against the Session workspace, so discovery keeps
      // only rows whose recoverable data root matches the one it read.
      if (dataRoot(this.#environment, cwd) !== root) return null;
    } catch (error) {
      signal.throwIfAborted();
      if (isStorageAccessError(error)) throw error;
      // A missing, non-directory, looping or malformed workspace invalidates only this row.
      return null;
    }

    let ledger: string;
    try {
      ledger = historyLedger(root, nativeSessionId, row.relative);
    } catch (error) {
      if (isStorageAccessError(error)) throw error;
      return null;
    }

    let snapshot;
    try {
      snapshot = readHistory(root, cwd, nativeSessionId, false);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof MiniMaxError) return null;
      throw error;
    }

    const firstUser = snapshot.turns
      .flatMap((turn) => turn.input)
      .find((input) => input.type === "text" && input.text.trim().length > 0);
    if (!firstUser) return null;

    const activity = snapshot.turns
      .flatMap((turn) => [turn.completedAtMs, turn.startedAtMs])
      .filter(
        (time): time is number => typeof time === "number" && Number.isFinite(time) && time >= 0,
      );
    let updatedAt: number;
    if (activity.length > 0) {
      updatedAt = Math.max(...activity);
    } else {
      try {
        updatedAt = (await stat(ledger)).mtimeMs;
      } catch (error) {
        if (isStorageAccessError(error)) throw error;
        return null;
      }
    }

    // mcode exposes no cross-process running marker: idleness cannot be established, so the
    // state stays unknown rather than being reported as idle.
    const candidate = sessionImportCandidate({
      nativeSessionId,
      cwd,
      title: sessionImportTitle(firstUser.text),
      updatedAt,
      running: null,
    });
    if (!candidate) return null;
    return { candidate, nativeRef: sessionRef(nativeSessionId, root) };
  }
}
