/** Decode assistant outputs into a literal label and, only for known formats, a local file. */
import type { Text } from "mdast";
import { isLocalFilePath } from "./file-link.ts";

export interface OutputNode {
  type: "codexOutput";
  value: string;
  path?: string;
  position?: Text["position"];
}

function absoluteLocalPath(path: unknown): path is string {
  return typeof path === "string" && /^(?:\/|[a-z]:[\\/])/i.test(path) && isLocalFilePath(path);
}

/** Keep the supported attribute syntax beside its decoder, separate from the Markdown lexer. */
export const outputDirective = {
  name: "::artifact-template",
  decode: templateOutput,
};

function templateOutput(attributes: ReadonlyMap<string, string>): OutputNode | undefined {
  const directory = attributes.get("skill_directory");
  const value = attributes.get("display_name")?.trim();
  if (!value) return undefined;
  if (!absoluteLocalPath(directory)) return { type: "codexOutput", value };
  const separator = directory.includes("\\") ? "\\" : "/";
  const path = directory.replace(/[\\/]+$/, "") + separator + "SKILL.md";
  return { type: "codexOutput", value, path };
}

function decodeOutput(name: string, payload: string): OutputNode {
  // Positional fields (e.g. citation IDs) stay literal. Never reparse them as Markdown.
  if (payload.includes("\ue202") || !payload.trimStart().startsWith("{")) {
    return { type: "codexOutput", value: name + " · " + payload.replaceAll("\ue202", " · ") };
  }
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(payload);
  } catch {
    return { type: "codexOutput", value: name + " · " + payload };
  }
  const { path } = data;
  if (name === "visualize" && absoluteLocalPath(path) && /\.html?$/i.test(path)) {
    return { type: "codexOutput", value: path.split(/[\\/]/).pop()!, path };
  }
  // Unknown formats can supply a caption, never an action or nested markup.
  for (const caption of [data.display_name, data.title, data.label]) {
    if (typeof caption === "string" && caption.trim()) {
      return { type: "codexOutput", value: name + " · " + caption.trim() };
    }
  }
  const summary = Object.entries(data).map(([key, value]) =>
    value !== null && typeof value === "object" ? key : key + "=" + String(value),
  );
  return { type: "codexOutput", value: [name, ...summary].join(" · ") };
}

/** A marker occupies one line. Only the final, still growing token can be pending. */
export function readOutputMarker(
  source: string,
  start: number,
): { end: number; node: OutputNode } | "pending" | undefined {
  const tail = source.slice(start);
  const match = /^\ue200([a-z][\w-]*)\ue202([^\r\n\ue200\ue201]+)\ue201/iu.exec(tail);
  if (match) return { end: start + match[0].length, node: decodeOutput(match[1]!, match[2]!) };
  return /^\ue200[\w-]*(?:\ue202[^\r\n\ue200\ue201]*)?$/u.test(tail) ? "pending" : undefined;
}
