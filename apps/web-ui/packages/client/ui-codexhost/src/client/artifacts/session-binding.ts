/**
 * Pure session-binding, right-sidebar tab target isolation, and library grouping helpers
 * for CodexHost Artifacts.
 */
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import { normalizeHostId, type ListArtifactsParams } from "./artifacts-api.ts";
import type { ActiveArtifactTarget, ArtifactViewerMode } from "./artifacts-store.ts";

const REMOTE_SESSION_PREFIX = "web-remote:";
const REMOTE_DRAFT_PREFIX = "web-remote:draft-";

export interface ParsedArtifactSessionIdentity {
  readonly hostId?: string | undefined;
  readonly originThreadId: string;
  readonly isRemoteDraft: boolean;
}

export interface ArtifactSidebarTabParams {
  readonly artifactId?: string | undefined;
  readonly version?: number | undefined;
  readonly anchor?: string | undefined;
  readonly hostId?: string | undefined;
  readonly mode?: ArtifactViewerMode | undefined;
  readonly compareFromVersion?: number | undefined;
  readonly requestSeq?: number | undefined;
}

export interface ResolvedSidebarArtifactTarget {
  readonly artifactId: string;
  readonly version?: number | undefined;
  readonly anchor?: string | undefined;
  readonly hostId?: string | undefined;
  readonly mode?: ArtifactViewerMode | undefined;
  readonly compareFromVersion?: number | undefined;
  readonly requestSeq: number;
}

export type SessionArtifactsScope = "session" | "project" | "all";
export type LibraryGroupBy = "session" | "project" | "flat";

export type ResolvedOriginSession =
  | { readonly status: "unlinked" }
  | {
      readonly status: "alive";
      readonly sessionId: string;
      readonly title: string;
      readonly projectPath?: string | undefined;
    }
  | { readonly status: "deleted"; readonly originThreadId: string };

export interface ArtifactLibraryGroupLabels {
  readonly deletedSession: string;
  readonly unlinkedSession: string;
  readonly unlinkedProject: string;
  readonly untitledSession: string;
}

export interface ArtifactLibraryGroup {
  readonly key: string;
  readonly kind: "session" | "project";
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly count: number;
  readonly sessionId?: string | undefined;
  readonly isDeletedSession?: boolean | undefined;
  readonly isUnlinked?: boolean | undefined;
  readonly items: readonly ArtifactSummary[];
}

function encodeBase64UrlUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeRemoteSessionTuple(sessionId: string): readonly [string, string] | undefined {
  if (!sessionId.startsWith(REMOTE_SESSION_PREFIX) || sessionId.startsWith(REMOTE_DRAFT_PREFIX)) {
    return undefined;
  }
  const encoded = sessionId.slice(REMOTE_SESSION_PREFIX.length);
  if (encoded.length === 0) return undefined;
  try {
    const base64 = encoded.replace(/-/gu, "+").replace(/_/gu, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0 &&
      parsed[0] !== "local" &&
      parsed[0] !== "durable" &&
      typeof parsed[1] === "string" &&
      parsed[1].length > 0
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Encode a remote `[hostId, threadId]` pair into its projected `web-remote:` SessionId. */
export function encodeRemoteArtifactSessionId(hostId: string, threadId: string): string {
  return `${REMOTE_SESSION_PREFIX}${encodeBase64UrlUtf8(JSON.stringify([hostId, threadId]))}`;
}

/** Extract remote hostId and raw originThreadId from a Web SessionId. */
export function parseArtifactSessionIdentity(sessionId: string): ParsedArtifactSessionIdentity {
  if (sessionId.startsWith(REMOTE_DRAFT_PREFIX)) {
    return { originThreadId: sessionId, isRemoteDraft: true };
  }
  const tuple = decodeRemoteSessionTuple(sessionId);
  if (tuple !== undefined) {
    return { hostId: tuple[0], originThreadId: tuple[1], isRemoteDraft: false };
  }
  return { originThreadId: sessionId, isRemoteDraft: false };
}

/**
 * Determine whether a UI `sessionId` represents the same thread as `originThreadId`
 * (optionally scoped to `artifactHostId`), supporting local threads, `hostId:threadId`,
 * and base64url `web-remote:` projected session IDs.
 */
export function matchesSessionId(
  sessionId: string | undefined,
  originThreadId: string | null | undefined,
  artifactHostId?: string,
): boolean {
  if (!sessionId || !originThreadId) return false;
  const parsedSession = parseArtifactSessionIdentity(sessionId);
  const parsedOrigin = parseArtifactSessionIdentity(originThreadId);
  const sessionHost = normalizeHostId(parsedSession.hostId);
  const targetHost = normalizeHostId(artifactHostId ?? parsedOrigin.hostId);

  if (sessionHost !== undefined && targetHost !== undefined && sessionHost !== targetHost) {
    return false;
  }
  if (sessionHost !== undefined && targetHost === undefined) {
    return sessionId === originThreadId;
  }
  if (sessionHost === undefined && targetHost !== undefined) {
    return (
      sessionId === `${targetHost}:${parsedOrigin.originThreadId}` || sessionId === originThreadId
    );
  }

  return (
    parsedSession.originThreadId === parsedOrigin.originThreadId ||
    sessionId === originThreadId ||
    sessionId.endsWith(`:${parsedOrigin.originThreadId}`)
  );
}

/**
 * Resolve a right-sidebar tab's artifact target strictly from `tab.navigation?.params`.
 * Never falls back to global `active.artifactId` so switching sessions never leaks another
 * session's artifact into this tab. Only syncs `requestSeq` when `active` targets the
 * exact same artifact and host.
 */
export function resolveSidebarTabTarget(
  params: ArtifactSidebarTabParams | undefined,
  active: ActiveArtifactTarget | null,
  navigationRevision = 0,
): ResolvedSidebarArtifactTarget | null {
  const artifactId = params?.artifactId;
  if (typeof artifactId !== "string" || artifactId.length === 0) {
    return null;
  }
  const paramsHost = normalizeHostId(params?.hostId);
  const activeHost = normalizeHostId(active?.hostId);
  const sameArtifact =
    active !== null && active.artifactId === artifactId && activeHost === paramsHost;
  const baseSeq = params?.requestSeq ?? navigationRevision;
  const requestSeq = sameArtifact ? Math.max(baseSeq, active.requestSeq) : baseSeq;

  return {
    artifactId,
    ...(params?.version !== undefined ? { version: params.version } : {}),
    ...(params?.anchor !== undefined ? { anchor: params.anchor } : {}),
    ...(params?.hostId !== undefined ? { hostId: params.hostId } : {}),
    ...(params?.mode !== undefined ? { mode: params.mode } : {}),
    ...(params?.compareFromVersion !== undefined
      ? { compareFromVersion: params.compareFromVersion }
      : {}),
    requestSeq,
  };
}

/** Check whether a newly fetched ArtifactDetail should auto-open in the desktop sidebar. */
export function shouldAutoOpenNewArtifact(detail: {
  readonly artifact: { readonly headVersion: number; readonly deletedAt: string | null };
}): boolean {
  return detail.artifact.headVersion === 1 && detail.artifact.deletedAt === null;
}

/** Build `listArtifacts` RPC parameters for the sidebar pane or header button scope. */
export function buildSessionArtifactsListParams(
  scope: SessionArtifactsScope,
  context: { readonly sessionId: string; readonly projectPath?: string | undefined },
  limit = 100,
): ListArtifactsParams | null {
  const identity = parseArtifactSessionIdentity(context.sessionId);
  const hostId = normalizeHostId(identity.hostId);

  if (scope === "session") {
    if (identity.isRemoteDraft || identity.originThreadId.length === 0) return null;
    return {
      originThreadId: identity.originThreadId,
      ...(hostId !== undefined ? { hostId } : {}),
      limit,
    };
  }

  if (scope === "project") {
    const trimmedProject = context.projectPath?.trim();
    if (!trimmedProject) return null;
    return {
      projectPath: trimmedProject,
      ...(hostId !== undefined ? { hostId } : {}),
      limit,
    };
  }

  return {
    ...(hostId !== undefined ? { hostId } : {}),
    limit,
  };
}

/** Filter artifacts client-side by title, excerpt, entryPath, or kind. */
export function filterArtifactsByQuery(
  items: readonly ArtifactSummary[],
  query: string,
): readonly ArtifactSummary[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return items;
  return items.filter(
    (item) =>
      item.title.toLowerCase().includes(needle) ||
      item.excerpt.toLowerCase().includes(needle) ||
      item.entryPath.toLowerCase().includes(needle) ||
      item.kind.toLowerCase().includes(needle),
  );
}

/** Return the short display name (last path segment) for a project directory path. */
export function projectShortName(projectPath: string | null | undefined): string | undefined {
  if (!projectPath) return undefined;
  const trimmed = projectPath.trim();
  if (trimmed.length === 0) return undefined;
  const stripped = trimmed.replace(/[\\/]+$/u, "");
  if (stripped.length === 0) return trimmed;
  const parts = stripped.split(/[\\/]/u);
  const last = parts[parts.length - 1];
  return last && last.length > 0 ? last : stripped;
}

function normalizeProjectKey(projectPath: string): string {
  const trimmed = projectPath.trim();
  const stripped = trimmed.replace(/[\\/]+$/u, "");
  return stripped.length > 0 ? stripped : trimmed;
}

function originSession(session: SessionListState["byId"][SessionId]): ResolvedOriginSession {
  const metadata = session.projectionValues?.sessionListMetadata;
  const projectPath =
    metadata?.projectless || metadata?.projectPath === null
      ? undefined
      : metadata?.projectPath?.trim() || session.cwd?.trim();
  return {
    status: "alive",
    sessionId: String(session.id),
    title: session.displayTitle?.trim() || session.title?.trim() || "",
    ...(projectPath ? { projectPath } : {}),
  };
}

/** Resolve an artifact's `originThreadId` against the current `sessionsById` map. */
export function resolveOriginSession(
  originThreadId: string | null | undefined,
  sessionsById: SessionListState["byId"] | undefined,
  artifactHostId?: string,
): ResolvedOriginSession {
  const trimmed = originThreadId?.trim();
  if (!trimmed) {
    return { status: "unlinked" };
  }
  if (!sessionsById) {
    return { status: "deleted", originThreadId: trimmed };
  }

  const normalizedHost = normalizeHostId(artifactHostId);
  const directCandidates: string[] = [];

  if (normalizedHost !== undefined) {
    directCandidates.push(
      encodeRemoteArtifactSessionId(normalizedHost, trimmed),
      `${normalizedHost}:${trimmed}`,
    );
  }
  directCandidates.push(trimmed);

  for (const candidateId of directCandidates) {
    const found = sessionsById[candidateId as SessionId];
    if (found !== undefined) return originSession(found);
  }

  for (const session of Object.values(sessionsById)) {
    if (session === undefined) continue;
    const candidateId = String(session.id);
    if (matchesSessionId(candidateId, trimmed, normalizedHost)) return originSession(session);
  }

  return { status: "deleted", originThreadId: trimmed };
}

/** A missing catalog row may be archived or on a later page. Keep stored paths authoritative. */
export function resolveLibraryProjects(
  items: readonly ArtifactSummary[],
  sessionsById: SessionListState["byId"],
) {
  const paths = new Map<string, string | undefined>();
  const missingOriginIds: SessionId[] = [];
  const projected = items.map((item) => {
    const id = item.originThreadId?.trim();
    if (!id || item.projectPath?.trim()) return item;
    if (!paths.has(id)) {
      const origin = resolveOriginSession(id, sessionsById);
      if (origin.status === "deleted" && !parseArtifactSessionIdentity(id).isRemoteDraft) {
        missingOriginIds.push(id as SessionId);
      }
      paths.set(id, origin.status === "alive" ? origin.projectPath : undefined);
    }
    const projectPath = paths.get(id);
    return projectPath ? { ...item, projectPath } : item;
  });
  return { items: projected, missingOriginIds };
}

/** Group artifacts for the global library page by session or project, preserving recency order. */
export function groupArtifactsForLibrary(
  items: readonly ArtifactSummary[],
  groupBy: LibraryGroupBy,
  options: {
    readonly sessionsById?: SessionListState["byId"] | undefined;
    readonly labels: ArtifactLibraryGroupLabels;
  },
): readonly ArtifactLibraryGroup[] {
  if (groupBy === "flat" || items.length === 0) return [];

  const { sessionsById, labels } = options;
  const groups = new Map<
    string,
    {
      readonly key: string;
      readonly kind: "session" | "project";
      readonly title: string;
      readonly subtitle?: string | undefined;
      readonly sessionId?: string | undefined;
      readonly isDeletedSession?: boolean | undefined;
      readonly isUnlinked?: boolean | undefined;
      readonly items: ArtifactSummary[];
    }
  >();

  if (groupBy === "session") {
    for (const item of items) {
      const origin = item.originThreadId?.trim() ?? "";
      const key = origin.length > 0 ? `session:${origin}` : "session:__unlinked__";
      const existing = groups.get(key);
      if (existing !== undefined) {
        existing.items.push(item);
        continue;
      }

      if (origin.length === 0) {
        groups.set(key, {
          key,
          kind: "session",
          title: labels.unlinkedSession,
          subtitle: projectShortName(item.projectPath),
          isUnlinked: true,
          items: [item],
        });
        continue;
      }

      const resolved = resolveOriginSession(origin, sessionsById);
      if (resolved.status === "alive") {
        groups.set(key, {
          key,
          kind: "session",
          title: resolved.title.length > 0 ? resolved.title : labels.untitledSession,
          subtitle: projectShortName(item.projectPath ?? resolved.projectPath),
          sessionId: resolved.sessionId,
          items: [item],
        });
      } else {
        groups.set(key, {
          key,
          kind: "session",
          title: labels.deletedSession,
          subtitle: projectShortName(item.projectPath),
          isDeletedSession: true,
          items: [item],
        });
      }
    }
  } else {
    for (const item of items) {
      const rawPath = item.projectPath?.trim() ?? "";
      const normalized = rawPath.length > 0 ? normalizeProjectKey(rawPath) : "";
      const key = normalized.length > 0 ? `project:${normalized}` : "project:__unlinked__";
      const existing = groups.get(key);
      if (existing !== undefined) {
        existing.items.push(item);
        continue;
      }

      if (normalized.length === 0) {
        groups.set(key, {
          key,
          kind: "project",
          title: labels.unlinkedProject,
          isUnlinked: true,
          items: [item],
        });
      } else {
        groups.set(key, {
          key,
          kind: "project",
          title: projectShortName(normalized) ?? normalized,
          subtitle: normalized,
          items: [item],
        });
      }
    }
  }

  return [...groups.values()].map((group) => ({
    key: group.key,
    kind: group.kind,
    title: group.title,
    ...(group.subtitle !== undefined ? { subtitle: group.subtitle } : {}),
    count: group.items.length,
    ...(group.sessionId !== undefined ? { sessionId: group.sessionId } : {}),
    ...(group.isDeletedSession ? { isDeletedSession: true } : {}),
    ...(group.isUnlinked ? { isUnlinked: true } : {}),
    items: group.items,
  }));
}
