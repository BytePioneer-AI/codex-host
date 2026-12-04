import { lstatSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { containedPath } from "./installation.js";
import { MiniMaxError, record } from "./native.js";

const DATED_DIR =
  /^\d{4}\/(?:0[1-9]|1[0-2])\/(?:0[1-9]|[12]\d|3[01])\/(?:[01]\d|2[0-3])-[0-5]\d-[0-5]\d-\d{3}-session_([A-Za-z0-9_-]+)$/u;
const MAX_LEDGER_BYTES = 64 * 1024 * 1024;

export function historyError(message = "Unrecognized MiniMax Code history schema"): MiniMaxError {
  return new MiniMaxError("protocolError", message);
}

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export function exactPath(root: string, candidate: string): string {
  const actual = containedPath(root, candidate);
  if (path.relative(candidate, actual) !== "")
    throw historyError("MiniMax Code history is not at its expected path");
  return actual;
}

export function readJson(text: string): Record<string, unknown> {
  try {
    const value = record(JSON.parse(text));
    if (value) return value;
  } catch {
    /* Report a content-free protocol error. */
  }
  throw historyError();
}

export function validateColumns(
  db: DatabaseSync,
  table: string,
  required: Record<string, string>,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  for (const [name, type] of Object.entries(required)) {
    if (!columns.some((col) => col.name === name && col.type === type)) throw historyError();
  }
}

export function historyDatabasePath(root: string): string {
  return exactPath(root, path.join(root, "v2", "sqlite", "runtime-state.sqlite"));
}

export function journalSidecars(root: string, dbPath: string): number {
  return ["-wal", "-shm"].reduce((count, suffix) => {
    const file = `${dbPath}${suffix}`;
    try {
      if (!lstatSync(file).isFile()) throw historyError("Invalid MiniMax Code SQLite sidecar");
      exactPath(root, file);
      return count + 1;
    } catch (error) {
      if (!missing(error)) throw error;
      return count;
    }
  }, 0);
}

export function historyLedger(
  root: string,
  id: string,
  relative: unknown,
  createdAtMs?: number,
): string {
  const encoded = typeof relative === "string" && DATED_DIR.exec(relative)?.[1];
  if (typeof relative !== "string" || encoded !== Buffer.from(id).toString("base64url"))
    throw historyError();
  const directory = exactPath(root, path.join(root, "v2", "sessions", relative));
  const value = readJson(
    readFileSync(exactPath(directory, path.join(directory, "manifest.json")), "utf8"),
  );
  const ledger = path.join(directory, "messages.jsonl");
  const paths = record(value.paths);
  if (
    value.schemaVersion !== 1 ||
    value.layout !== "v2-final-dated-session" ||
    value.sessionId !== id ||
    (createdAtMs !== undefined && value.createdAtMs !== createdAtMs) ||
    paths?.sessionDir !== directory ||
    paths.messages !== ledger
  )
    throw historyError();
  return ledger;
}

export function* ledgerRows(ledger: string): Generator<Record<string, unknown>> {
  const file = exactPath(path.dirname(ledger), ledger);
  if (statSync(file).size > MAX_LEDGER_BYTES)
    throw historyError("MiniMax Code history ledger exceeds the supported size");
  const lines = readFileSync(file, "utf8").split("\n");
  // A native process may still be appending the final line.
  lines.pop();
  for (const line of lines) {
    if (line.trim()) yield readJson(line);
  }
}
