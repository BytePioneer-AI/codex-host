/** Diff identity shared by split and unified inline comment composers. */
import { createContext, useContext } from "react";
import type { RoomFeedbackIdentity, RoomFeedbackReceipt } from "./room-feedback-model.ts";

export interface GitDiffFeedbackContextValue {
  readonly identity: RoomFeedbackIdentity | undefined;
  readonly unsupported: boolean;
  readonly onUnsupported: () => void;
  readonly onReceipt: (receipt: RoomFeedbackReceipt) => void;
}

export const GitDiffFeedbackContext = createContext<GitDiffFeedbackContextValue>({
  identity: undefined,
  unsupported: false,
  onUnsupported: () => undefined,
  onReceipt: () => undefined,
});

export function useGitDiffFeedback(): GitDiffFeedbackContextValue {
  return useContext(GitDiffFeedbackContext);
}
