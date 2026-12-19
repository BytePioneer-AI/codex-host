/** Diff identity shared by split and unified inline comment composers. */
import { createContext, useContext } from "react";
import type { RoomFeedbackIdentity } from "./room-feedback-model.ts";

export interface GitDiffFeedbackContextValue {
  readonly identity: RoomFeedbackIdentity | undefined;
  readonly unsupported: boolean;
  readonly onUnsupported: () => void;
}

export const GitDiffFeedbackContext = createContext<GitDiffFeedbackContextValue>({
  identity: undefined,
  unsupported: false,
  onUnsupported: () => undefined,
});

export function useGitDiffFeedback(): GitDiffFeedbackContextValue {
  return useContext(GitDiffFeedbackContext);
}
