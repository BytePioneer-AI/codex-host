import { join } from "node:path";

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
