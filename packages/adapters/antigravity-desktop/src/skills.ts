import { skillReferences } from "@codexhost/shared-contracts";
import type { HubCall } from "./desktop-hub.js";

export function hasSkillReference(text: string) {
  return skillReferences(text).length > 0;
}

// Compare Windows spellings without following links or resolving user-provided paths.
function pathKey(path: string) {
  return path.replaceAll("\\", "/").toLowerCase();
}

type CommandInfo = { name: string; type: string; definitionPath?: string };

export type ConversationMetadata = {
  projectId?: string;
  workspaceUris?: string[];
  workspaces?: { workspaceFolderAbsoluteUri?: string }[];
};

// Desktop routes by cascade ID but discovers project skills from explicit workspace URIs.
function workspaceUris(metadata?: ConversationMetadata) {
  const uris = metadata?.workspaceUris;
  const folders = metadata?.workspaces;
  const roots =
    Array.isArray(uris) && uris.length
      ? uris
      : Array.isArray(folders)
        ? folders.map((folder) => folder?.workspaceFolderAbsoluteUri)
        : [];
  return roots.flatMap((uri) => {
    const url = typeof uri === "string" && URL.parse(uri);
    return url && url.protocol === "file:" && !url.hostname ? [url.href] : [];
  });
}

export async function skillItems(
  call: HubCall,
  prompt: string,
  context: {
    cascadeConfig: object;
    customAgentSpec: object;
    projectId: string;
    conversationId?: string;
    metadata?: ConversationMetadata;
  },
): Promise<object[]> {
  const references = skillReferences(prompt);
  if (!references.length) return [{ text: prompt }];
  const { cascadeConfig, customAgentSpec, conversationId, projectId } = context;
  const catalog = (await call("GetSlashCommands", {
    cascadeConfig,
    customAgentSpec,
    workspaceUris: workspaceUris(context.metadata),
    ...(conversationId ? { cascadeId: conversationId } : { projectId }),
  })) as { commands?: { info?: CommandInfo }[] };
  if (!Array.isArray(catalog?.commands) || "error" in catalog)
    throw new Error("Desktop Skill catalog unavailable.");

  const skills = new Map<string, CommandInfo | null>();
  for (const command of catalog.commands) {
    const info = command?.info;
    if (info?.type !== "SLASH_COMMAND_TYPE_SKILL" || typeof info.definitionPath !== "string")
      continue;
    const key = pathKey(info.definitionPath);
    skills.set(key, skills.has(key) ? null : info);
  }

  const items: object[] = [];
  let cursor = 0;
  for (const ref of references) {
    const info = skills.get(pathKey(ref.path));
    if (info === null) throw new Error("Ambiguous Desktop Skill reference.");
    // Other Harness links stay in the surrounding text, including same-name skills.
    if (!info || info.name !== ref.name) continue;
    if (cursor < ref.start) items.push({ text: prompt.slice(cursor, ref.start) });
    items.push({ item: { slashCommand: { info, argumentValues: {} } } });
    cursor = ref.end;
  }
  if (cursor < prompt.length) items.push({ text: prompt.slice(cursor) });
  return items;
}
