import type { shellCategory } from "@deepseek-ai/dsh-client-ui-conversation/shell-actions";
/** Business data for Chat process groups; source Nodes remain in the Chat store. */
export type ProcessActivity =
  | "read"
  | "readImage"
  | "search"
  | "write"
  | "edit"
  | "commands"
  | "code"
  | "webSearch"
  | "webFetch"
  | "subagents"
  | "plan"
  | "questions"
  | "tools";

export type ProcessCategory = ProcessActivity | ReturnType<typeof shellCategory>;

/** Distinct-call category ranking and the current live task detail. */
export interface ProcessActivitySummary {
  readonly browserOnly?: boolean;
  readonly counts: readonly {
    readonly kind: ProcessCategory;
    readonly count: number;
  }[];
  readonly running: ProcessActivity | undefined;
  readonly runningDetail: string;
  /** Present only while the selected live activity has not reached tool/call. */
  readonly preparing?: true;
}

/** Presentation facts for one group between independent replies or input. */
export interface ProcessGroupData {
  readonly turn: number;
  readonly closed: boolean;
  readonly summary: ProcessActivitySummary;
  /** Isolates `subagent_collab` tool calls into a standalone per-Turn group. */
  readonly groupKind?: "process" | "subagent";
  /** Monotonic counter bumped when a subagent group's member nodes update in place. */
  readonly revision?: number;
}

declare module "@deepseek-ai/dsh-client-ui-conversation/client" {
  interface ConversationGroupDataMap {
    chat: ProcessGroupData;
  }
}
