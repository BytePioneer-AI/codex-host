/**
 * Host-agnostic adapter contract for the unified Session Import UI.
 *
 * Keeps Web (`POST api/codexhost/import*`, `/harness-icons/*`) and Codex Desktop
 * (`RendererSessionImportClient` IPC, multi-Host switching, diagnostics filtering,
 * and project-path open recovery) cleanly separated while sharing one React page.
 */
import type {
  HarnessId,
  HarnessSessionImportCandidate,
  HarnessSessionImportResult,
  HarnessSessionImportSourcesResult,
  HarnessSessionListParams,
  HarnessSessionListResult,
} from "@codexhost/shared-contracts";
import { importApi } from "./api.ts";

export type SessionImportHostKind = "web" | "desktop";
export type SessionImportErrorKind = "unavailable" | "select-host" | "other";

export type SessionImportSource = HarnessSessionImportSourcesResult["harnesses"][number];
export type SessionImportCandidate = HarnessSessionImportCandidate;

export interface SessionImportHostOption {
  readonly id: string;
  readonly label: string;
}

export interface SessionImportHostSnapshot {
  readonly hosts: readonly SessionImportHostOption[];
  readonly selectedHostId?: string | undefined;
}

export interface SessionImportSourcesQuery {
  readonly hostId?: string | undefined;
  readonly refresh?: boolean | undefined;
  readonly signal: AbortSignal;
}

export interface SessionImportCandidatesQuery extends HarnessSessionListParams {
  readonly hostId?: string | undefined;
  readonly signal: AbortSignal;
}

export interface SessionImportSessionRequest {
  readonly hostId?: string | undefined;
  readonly harnessId: HarnessId;
  readonly nativeSessionId: string;
  readonly sourceKey?: string | undefined;
  readonly signal: AbortSignal;
}

export type SessionImportOpenSession = (
  threadId: string,
  signal: AbortSignal,
  hostId?: string,
) => void | Promise<void>;

export interface SessionImportHostAdapter {
  readonly host: SessionImportHostKind;
  /** Optional multi-Host snapshot (Desktop supports local and remote Hosts). */
  getHostSnapshot?(selectedHostId?: string): SessionImportHostSnapshot;
  /** Optional subscription invoked when available Hosts change. */
  subscribeHosts?(listener: () => void): () => void;
  /** Discover Harnesses that support session import on the selected Host. */
  listSources(query: SessionImportSourcesQuery): Promise<HarnessSessionImportSourcesResult>;
  /** List importable native sessions for the selected Harness. */
  listCandidates(query: SessionImportCandidatesQuery): Promise<HarnessSessionListResult>;
  /** Import a native Harness session into a CodexHost Thread. */
  importSession(request: SessionImportSessionRequest): Promise<HarnessSessionImportResult>;
  /**
   * Open the committed Thread after import. When null or omitted, the page
   * shows an inline confirmation message instead of navigating.
   */
  readonly openSession?: SessionImportOpenSession | null | undefined;
  /** Classify transport errors so unavailable / unselected-host states render cleanly. */
  classifyError?(error: unknown): SessionImportErrorKind;
  /** Resolve Harness icons via Web's `/harness-icons/*` HTTP endpoint when true. */
  readonly useRemoteHarnessIcons?: boolean | undefined;
  /**
   * When true (Desktop), display project-folder open recovery on post-commit
   * navigation failure and localize transport errors without raw internal details.
   */
  readonly showProjectRecoveryOnOpenFailure?: boolean | undefined;
}

export function classifyDefaultSessionImportError(error: unknown): SessionImportErrorKind {
  if (error instanceof Error) {
    if (error.name === "RendererSessionImportUnavailableError") return "unavailable";
    if (error.name === "SessionImportSelectHostError") return "select-host";
    const code = (error as { code?: unknown }).code;
    if (code === -32601 || code === -32076) return "unavailable";
  }
  return "other";
}

export function createWebSessionImportHostAdapter(
  openSession: SessionImportOpenSession,
): SessionImportHostAdapter {
  return {
    host: "web",
    listSources: () => importApi.sources(),
    listCandidates: ({ harnessId, query, offset, limit }) =>
      importApi.candidates({ harnessId, query, offset, limit }),
    importSession: ({ harnessId, nativeSessionId, sourceKey }) =>
      importApi.importSession(harnessId, nativeSessionId, sourceKey),
    openSession,
    classifyError: classifyDefaultSessionImportError,
    useRemoteHarnessIcons: true,
    showProjectRecoveryOnOpenFailure: false,
  };
}
