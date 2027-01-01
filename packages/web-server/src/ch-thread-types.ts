import type {
  ClientFileOperation,
  ClientThreadImportSource,
  ClientThreadSnapshot,
  NativeThreadProgress,
  THREAD_STEER_STRICT_TARGET_FIELD,
  ThreadRoleSnapshot,
  ThreadScheduleRef,
} from "@codexhost/shared-contracts";

export interface ChItem {
  id: string;
  type: string;
  [key: string]: unknown;
}
export interface ChTurn {
  id: string;
  status: string;
  items: ChItem[];
  codexhostFileOperations?: ClientFileOperation[] | undefined;
  codexhostTurnOutcome?: ClientThreadSnapshot["turnsPage"]["data"][number]["codexhostTurnOutcome"];
  /** Native Turn boundaries in Unix seconds. */
  startedAt?: number | null;
  completedAt?: number | null;
  error?: { message?: string | undefined } | null | undefined;
  /** Host snapshot fingerprint of a completed Turn; absent from paginated reads. */
  fingerprint?: string | undefined;
}
export interface ChThread {
  id: string;
  cwd: string;
  modelProvider: string;
  archived?: boolean;
  workspaceKind?: "projectless";
  projectId?: string | null;
  /** Derived for the Web list only. Does not replace the execution cwd. */
  projectPath?: string | null | undefined;
  name?: string | null | undefined;
  preview?: string | undefined;
  createdAt: number;
  updatedAt: number;
  recencyAt?: number | null | undefined;
  status: { type: string; activeFlags?: readonly string[] };
  turns: ChTurn[];
  historyMode?: "legacy" | "paginated";
  parentThreadId?: string | null;
  attachedToThreadId?: string | null;
  ephemeral?: boolean;
  source?: unknown;
  threadSource?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  agentNickname?: string | null;
  agentRole?: string | null;
  agentPath?: string | null;
  forkedFromId?: string | null;
  canAcceptDirectInput?: boolean;
  [THREAD_STEER_STRICT_TARGET_FIELD]?: boolean;
  codexhostImportSource?: ClientThreadImportSource | undefined;
  /** Volatile progress of the active native Turn; never persisted with history. */
  codexhostProgress?: NativeThreadProgress | undefined;
  /** Role identity copied when the Thread started; the Role itself may later change or vanish. */
  roleSnapshot?: ThreadRoleSnapshot | undefined;
  showInSidebar?: boolean | undefined;
  scheduleRef?: ThreadScheduleRef | undefined;
}

/** Wire Thread shape where explicit `roleSnapshot: null` confirms the Thread has no Role. */
export type ChThreadWire = Omit<ChThread, "roleSnapshot"> & {
  roleSnapshot?: ThreadRoleSnapshot | null | undefined;
};

export function isFinishedTurnStatus(status: string): boolean {
  return status !== "inProgress" && status !== "running";
}
