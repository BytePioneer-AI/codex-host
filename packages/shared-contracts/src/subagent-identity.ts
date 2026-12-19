function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const GENERIC_SUBAGENT_TOOL_NAMES = new Set(["invoke_subagent", "send_message"]);

export function isGenericSubagentToolName(value: string | undefined): boolean {
  return value !== undefined && GENERIC_SUBAGENT_TOOL_NAMES.has(value.trim().toLowerCase());
}

/** Only the structured official spawn carries a source parent or agent identity. */
export function directSpawnSource(source: unknown): Record<string, unknown> | undefined {
  const subAgent = isRecord(source) ? source.subAgent : undefined;
  return isRecord(subAgent) && isRecord(subAgent.thread_spawn) ? subAgent.thread_spawn : undefined;
}

export function agentPathLeaf(rawPath: unknown): string | undefined {
  const text = nonEmptyString(rawPath);
  if (!text) return undefined;
  const segments = text.split(/[\\/]+/u).filter(Boolean);
  const leaf = segments.at(-1)?.trim();
  if (!leaf || leaf.toLowerCase() === "root") return undefined;
  return leaf;
}

export function resolveSubagentIdentityTitle(
  nickname: string | undefined,
  pathLabel: string | undefined,
  role: string | undefined,
): string | undefined {
  if (nickname && pathLabel && nickname.toLowerCase() !== pathLabel.toLowerCase()) {
    return `${nickname} · ${pathLabel}`;
  }
  if (
    nickname &&
    role &&
    role.toLowerCase() !== "default" &&
    nickname.toLowerCase() !== role.toLowerCase()
  ) {
    return `${nickname} · ${role}`;
  }
  return nickname ?? pathLabel ?? role;
}

export interface SubagentIdentity {
  readonly nickname?: string | undefined;
  readonly role?: string | undefined;
  readonly pathLabel?: string | undefined;
  readonly parentThreadId?: string | undefined;
}

/** Reads the subagent identity a native Thread or spawn source carries. Fields a Thread
 * does not expose fall back to the structured spawn source; absent values stay undefined. */
export function subagentIdentity(thread: object): SubagentIdentity {
  const record = thread as {
    readonly agentNickname?: unknown;
    readonly agentRole?: unknown;
    readonly agentPath?: unknown;
    readonly parentThreadId?: unknown;
    readonly source?: unknown;
  };
  const spawn = directSpawnSource(record.source);
  const nickname = nonEmptyString(record.agentNickname) ?? nonEmptyString(spawn?.agent_nickname);
  const rawRole = nonEmptyString(record.agentRole) ?? nonEmptyString(spawn?.agent_role);
  const role = rawRole !== undefined && rawRole.toLowerCase() !== "default" ? rawRole : undefined;
  const pathLabel = agentPathLeaf(record.agentPath) ?? agentPathLeaf(spawn?.agent_path);
  const parentThreadId =
    nonEmptyString(record.parentThreadId) ?? nonEmptyString(spawn?.parent_thread_id);
  return {
    ...(nickname !== undefined ? { nickname } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(pathLabel !== undefined ? { pathLabel } : {}),
    ...(parentThreadId !== undefined ? { parentThreadId } : {}),
  };
}

/** Display name for a Thread, preferring an explicit name and otherwise resolving the
 * subagent nickname, role and path the way the related-threads view does. */
export function resolveThreadDisplayName(
  thread: { readonly name?: unknown },
  identity: SubagentIdentity,
): string {
  const explicitName = nonEmptyString(thread.name);
  if (explicitName && !isGenericSubagentToolName(explicitName)) return explicitName;
  const nickname = isGenericSubagentToolName(identity.nickname) ? undefined : identity.nickname;
  const subagentTitle = resolveSubagentIdentityTitle(nickname, identity.pathLabel, identity.role);
  return subagentTitle ?? explicitName ?? "";
}
