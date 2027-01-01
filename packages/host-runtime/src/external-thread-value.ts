import { randomUUID } from "node:crypto";
import type {
  CreateProvisionalThreadInput,
  StoredSectionPlacementV1,
  StoredThreadSummaryV1,
} from "@codexhost/mapping-store";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  THREAD_STEER_CONFIRM_FIELD,
  THREAD_STEER_STRICT_TARGET_FIELD,
  hostThreadIdSchema,
  type HostThreadId,
} from "@codexhost/shared-contracts";
import { firstUserMessagePreview } from "./external-thread-preview.js";

/** Official Thread section fields; External Threads take them from their Host placement. */
export function threadSectionFields(placement?: StoredSectionPlacementV1): {
  section: StoredSectionPlacementV1["section"] | null;
  sectionEnteredAt: number | null;
} {
  return placement
    ? {
        section: placement.section,
        sectionEnteredAt: Math.floor(Date.parse(placement.enteredAt) / 1_000),
      }
    : { section: null, sectionEnteredAt: null };
}

export function externalThreadValue(input: {
  record: StoredThreadSummaryV1;
  turns: JsonObject[];
  sessionId: string;
  running?: boolean;
  activeFlags?: readonly ("waitingOnApproval" | "waitingOnUserInput")[];
  loaded?: boolean;
  fallbackPreview?: string | undefined;
  placement?: StoredSectionPlacementV1;
}): JsonObject {
  const { record } = input;
  const createdAt = Math.floor(Date.parse(record.createdAt) / 1_000);
  const updatedAt = Math.floor(Date.parse(record.updatedAt) / 1_000);
  // A Side Chat's preview comes from its own Turns only, and the record keeps it. Turns passed
  // here may still include the history it inherited.
  const previewText =
    record.preview ??
    input.fallbackPreview ??
    (record.attachedToThreadId ? undefined : firstUserMessagePreview(input.turns)) ??
    "";
  return {
    id: record.hostThreadId,
    sessionId: input.sessionId,
    path: null,
    cwd: record.cwd,
    archived: record.archived ?? false,
    source: record.subagent
      ? {
          subAgent: {
            thread_spawn: {
              parent_thread_id: record.subagent.parentHostThreadId,
              depth: 1,
              agent_path: null,
              agent_nickname: record.title || null,
              agent_role: record.subagent.role ?? null,
            },
          },
        }
      : "vscode",
    threadSource: record.subagent ? "subAgentThreadSpawn" : null,
    modelProvider: "codexhost",
    cliVersion: "codexhost",
    [THREAD_STEER_STRICT_TARGET_FIELD]: true,
    [THREAD_STEER_CONFIRM_FIELD]: true,
    createdAt,
    updatedAt,
    recencyAt: updatedAt,
    status:
      input.loaded === false
        ? { type: "notLoaded" }
        : input.running
          ? { type: "active", activeFlags: input.activeFlags ? [...input.activeFlags] : [] }
          : { type: "idle" },
    turns: input.turns,
    preview: previewText,
    name: record.title || null,
    gitInfo: record.gitInfo
      ? {
          branch: record.gitInfo.branch ?? null,
          originUrl: record.gitInfo.originUrl ?? null,
          sha: record.gitInfo.sha ?? null,
        }
      : null,
    // A Side Chat forked before its source completed a Turn has no fork boundary Turn.
    forkedFromId: record.forkSource?.hostThreadId ?? record.attachedToThreadId ?? null,
    ...(record.attachedToThreadId ? { attachedToThreadId: record.attachedToThreadId } : {}),
    ...(record.importSourceRef &&
    record.nativeSessionRef &&
    record.importSourceRef.nativeSessionId !== record.nativeSessionRef.nativeSessionId
      ? {
          codexhostImportSource: {
            harnessId: record.importSourceRef.harnessId,
            nativeSessionId: record.importSourceRef.nativeSessionId,
          },
        }
      : {}),
    parentThreadId: record.subagent?.parentHostThreadId ?? null,
    ephemeral: record.ephemeral,
    canAcceptDirectInput: record.subagent ? false : input.loaded === false ? null : true,
    historyMode: record.historyMode,
    ...(record.roleSnapshot ? { roleSnapshot: record.roleSnapshot } : {}),
    ...(record.scheduleRef ? { scheduleRef: record.scheduleRef } : {}),
    ...(record.showInSidebar !== undefined ? { showInSidebar: record.showInSidebar } : {}),
    isPinned: false,
    projectId: record.projectId ?? null,
    ...(record.projectlessWorkspace && !record.projectId
      ? {
          workspaceKind: "projectless",
          projectlessOutputDirectory: record.projectlessWorkspace.outputDirectory,
        }
      : {}),
    daybreakEnabled: record.daybreakEnabled ?? null,
    ...threadSectionFields(input.placement),
    agentNickname: record.subagent ? record.title || null : null,
    agentRole: record.subagent?.role ?? null,
    extra: null,
  };
}

export function createExternalThreadRecordInput(input: {
  hostThreadId?: HostThreadId;
  createRequestId?: string;
  harnessId: CreateProvisionalThreadInput["harnessId"];
  cwd: string;
  title?: string;
  transportModelId: string;
  ephemeral: boolean;
  historyMode: "legacy" | "paginated";
  projectId?: CreateProvisionalThreadInput["projectId"];
  runtimeWorkspaceRoots?: CreateProvisionalThreadInput["runtimeWorkspaceRoots"];
  projectlessWorkspace?: CreateProvisionalThreadInput["projectlessWorkspace"];
  forkSource?: CreateProvisionalThreadInput["forkSource"];
  attachedToThreadId?: CreateProvisionalThreadInput["attachedToThreadId"];
  inheritedTurnCount?: CreateProvisionalThreadInput["inheritedTurnCount"];
  importSourceRef?: CreateProvisionalThreadInput["importSourceRef"];
  subagent?: CreateProvisionalThreadInput["subagent"];
  roleSnapshot?: CreateProvisionalThreadInput["roleSnapshot"];
  scheduleRef?: CreateProvisionalThreadInput["scheduleRef"];
  showInSidebar?: CreateProvisionalThreadInput["showInSidebar"];
  pendingInjectedText?: CreateProvisionalThreadInput["pendingInjectedText"];
}): CreateProvisionalThreadInput {
  return {
    hostThreadId: input.hostThreadId ?? hostThreadIdSchema.parse(randomUUID()),
    createRequestId: input.createRequestId ?? randomUUID(),
    harnessId: input.harnessId,
    cwd: input.cwd,
    ...(input.title ? { title: input.title } : {}),
    transportModelId: input.transportModelId,
    ephemeral: input.ephemeral,
    historyMode: input.historyMode,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input.runtimeWorkspaceRoots?.length
      ? { runtimeWorkspaceRoots: [...input.runtimeWorkspaceRoots] }
      : {}),
    ...(input.projectlessWorkspace ? { projectlessWorkspace: input.projectlessWorkspace } : {}),
    ...(input.forkSource ? { forkSource: input.forkSource } : {}),
    ...(input.attachedToThreadId ? { attachedToThreadId: input.attachedToThreadId } : {}),
    ...(input.inheritedTurnCount !== undefined
      ? { inheritedTurnCount: input.inheritedTurnCount }
      : {}),
    ...(input.importSourceRef ? { importSourceRef: input.importSourceRef } : {}),
    ...(input.subagent ? { subagent: input.subagent } : {}),
    ...(input.roleSnapshot ? { roleSnapshot: input.roleSnapshot } : {}),
    ...(input.scheduleRef ? { scheduleRef: input.scheduleRef } : {}),
    ...(input.showInSidebar !== undefined ? { showInSidebar: input.showInSidebar } : {}),
    ...(input.pendingInjectedText ? { pendingInjectedText: input.pendingInjectedText } : {}),
  };
}
