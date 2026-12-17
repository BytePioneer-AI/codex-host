/** Decode native output envelopes without granting unknown payloads navigation. */
import type { Text } from "mdast";
import type { CodexFileCitationNode } from "./annotation-directives.ts";
import { isLocalFilePath } from "./file-link.ts";

export interface OutputText {
  type: "codexOutputText";
  value: string;
  position?: Text["position"];
}

function absoluteLocalPath(path: unknown): path is string {
  return typeof path === "string" && /^(?:\/|[a-z]:[\\/])/i.test(path) && isLocalFilePath(path);
}

export function templateReference(
  attributes: ReadonlyMap<string, string>,
): CodexFileCitationNode | undefined {
  const directory = attributes.get("skill_directory");
  const label = attributes.get("display_name");
  if (!absoluteLocalPath(directory) || !label?.trim()) return undefined;
  const separator = directory.includes("\\") ? "\\" : "/";
  const path = directory.replace(/[\\/]+$/, "") + separator + "SKILL.md";
  return { type: "codexFileCitation", path, purpose: "output", label };
}

function visualization(payload: string): CodexFileCitationNode | undefined {
  let path: unknown;
  try {
    path = JSON.parse(payload)?.path;
  } catch {
    return undefined;
  }
  if (!absoluteLocalPath(path) || !/\.html?$/i.test(path)) return undefined;
  return { type: "codexFileCitation", path, purpose: "output", label: path.split(/[\\/]/).pop() };
}

/** Only an explicitly supported shape can become a file. Never parse nested Markdown. */
export function readOutputMarker(
  source: string,
  start: number,
  streaming: boolean,
): { end: number; node: CodexFileCitationNode | OutputText } | undefined {
  const tail = source.slice(start);
  const match = /^\ue200([a-z][\w-]*)\ue202([^\r\n\ue200\ue201]+)\ue201/iu.exec(tail);
  if (!match) {
    // A line break or settlement restores a truncated example verbatim.
    if (streaming && /^\ue200[\w-]*(?:\ue202[^\r\n\ue200\ue201]*)?$/u.test(tail)) {
      return { end: source.length, node: { type: "codexOutputText", value: "" } };
    }
    return undefined;
  }
  const name = match[1]!;
  const payload = match[2]!;
  const reference = name === "visualize" ? visualization(payload) : undefined;
  const node: CodexFileCitationNode | OutputText = reference ?? {
    type: "codexOutputText",
    value: [name, ...payload.split("\ue202")].join(" · "),
  };
  return { end: start + match[0].length, node };
}
