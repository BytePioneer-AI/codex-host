/**
 * Full Multi-Harness Group Chat store with eagerly attached composer drafts,
 * message queue, and leader-selection queue.
 *
 * Web shell boot imports `GroupStoreCore` from `./store-core.ts` and attaches
 * the Group Chat sub-stores when `GroupChatPage` loads; Desktop surfaces and
 * tests continue instantiating `GroupStore` directly.
 */
import { ensureGroupChatRuntime } from "./chat-runtime.ts";
import { GroupStoreCore, type GroupStoreCallbacks } from "./store-core.ts";

export {
  GroupStoreCore,
  mergeRoomSnapshot,
  type FailedDraftGroupJoin,
  type GroupChatRuntime,
  type GroupChatRuntimeFactory,
  type GroupLeaderUpdateError,
  type GroupScrollState,
  type GroupSidebarMetaSnapshot,
  type GroupStoreCallbacks,
  type GroupStoreState,
  type SessionGroupPrefixInfo,
} from "./store-core.ts";

export class GroupStore extends GroupStoreCore {
  constructor(callbacks: GroupStoreCallbacks) {
    super(callbacks);
    ensureGroupChatRuntime(this);
  }
}
