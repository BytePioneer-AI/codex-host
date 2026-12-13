import { WORKSPACE_CONTRACT_VERSION } from "@codexhost/shared-contracts";

export { hasDisplacedAntigravityTurn } from "./antigravity-turn-repair.js";
export { MappingStore, MappingStoreError } from "./mapping-store.js";
export type {
  MappingStoreErrorCode,
  MappingStoreOptions,
  UpsertTurnMappingsMetadataBatch,
} from "./mapping-store.js";
export type { ReadGroupMessagesOptions } from "./group-rooms.js";
export {
  delegationStatusSchema,
  storedDelegationRecordV1Schema,
  storedThreadCoreV1Schema,
  storedThreadMetadataV1Schema,
  storedThreadRecordV1Schema,
  storedTurnMappingV1Schema,
  storedTurnTimingV1Schema,
} from "./records.js";
export type {
  CommitReadyThreadInput,
  CreateDelegationInput,
  CreateProvisionalThreadInput,
  DelegationStatus,
  FindRecentDelegationInput,
  InjectedTurnPrefix,
  RebindSubagentSessionInput,
  ReplaceReadySessionAfterLastTurnInput,
  ReplaceReadySessionInput,
  StoredDelegationRecordV1,
  StoredThreadMetadataV1,
  StoredThreadRecordV1,
  StoredThreadSummaryV1,
  StoredTurnMappingV1,
  StoredTurnTimingV1,
  ThreadMetadataPatch,
} from "./records.js";
export { storedSectionPlacementV1Schema } from "./section-placements.js";
export {
  UnconfirmedHandoffInjection,
  handoffChainRevision,
  threadHandoffComponentLinks,
} from "./pending-handoff-returns.js";
export type {
  PendingHandoffReturn,
  HandoffReturnContext,
  HandoffReturnEffects,
  HandoffReturnPublishOptions,
  HandoffReturnSeat,
  HandoffRolloutCursor,
} from "./pending-handoff-returns.js";
export { storedThreadHandoffV1Schema } from "./thread-handoffs.js";
export { SUPERSEDED_SESSIONS_MAX } from "./superseded-sessions.js";
export type { StoredSupersededSessionV1 } from "./superseded-sessions.js";
export type { StoredSectionPlacementV1, StoredThreadSection } from "./section-placements.js";
export type { StoredThreadHandoffV1 } from "./thread-handoffs.js";

export const packageMetadata = {
  name: "@codexhost/mapping-store",
  contractVersion: WORKSPACE_CONTRACT_VERSION,
} as const;
