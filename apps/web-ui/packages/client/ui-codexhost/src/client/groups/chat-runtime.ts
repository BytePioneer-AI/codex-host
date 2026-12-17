/**
 * Lazy-attached Group Chat runtime sub-stores (composer drafts, message queue,
 * and serialized leader-mode queue). Imported only inside the Group Chat chunk
 * and by eager `GroupStore` wrappers used in Desktop surfaces and unit tests.
 */
import { GroupComposerDraftStore } from "./composer-drafts.ts";
import { isGroupHostAttachmentTransfersEnabled } from "./api.ts";
import { GroupMessageQueueStore } from "./message-queue.ts";
import { createLatestLeaderQueue } from "./reply-target.ts";
import type { GroupChatRuntime, GroupStoreCore } from "./store-core.ts";

export function ensureGroupChatRuntime(groupStore: GroupStoreCore): GroupChatRuntime {
  return groupStore.attachChatRuntime(({ onLeaderStateChange }) => ({
    composerDrafts: new GroupComposerDraftStore({
      hostAttachmentTransfers: isGroupHostAttachmentTransfersEnabled(),
    }),
    messageQueue: new GroupMessageQueueStore(),
    leaderQueue: createLatestLeaderQueue({ onStateChange: onLeaderStateChange }),
  }));
}
