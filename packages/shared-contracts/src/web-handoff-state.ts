import type { ThreadHandoffReturnMetadata } from "./thread-handoff.js";

/** Chat-only state for the displayed Thread. A head is present while work belongs elsewhere. */
export interface WebHandoffState {
  head?: {
    threadId: string;
    title: string;
    harnessId: string;
    harnessLabel: string;
    model?: string;
  };
  received?: ThreadHandoffReturnMetadata;
  sent?: { threadId: string; title: string; createdAtMs: number };
}
