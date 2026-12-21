import { realpathSync } from "node:fs";
import { join, relative } from "node:path";

// Node 24.0 and 24.1 predate import.meta.main.
export function isEntry(filename: string) {
  const entry = process.argv[1];
  if (!entry || !filename) return false;
  try {
    return relative(filename, realpathSync(entry)) === "";
  } catch {
    return false;
  }
}

export const sidecarId = "codexhost-desktop";

export function isModelId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,159}$/u.test(value);
}

export function isId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(value);
}

export function dataRoot(home: string): string {
  return join(home, ".gemini", "antigravity", "sidecar_data", sidecarId, "data");
}

export function transcriptPath(home: string, id: string): string {
  if (!isId(id)) throw new Error("Invalid conversation");
  return join(
    home,
    ".gemini",
    "antigravity",
    "brain",
    id,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}
