import { WORKSPACE_CONTRACT_VERSION } from "@codexhost/shared-contracts";

export { hasDisplacedAntigravityTurn } from "./antigravity-turn-repair.js";
export { canOverwriteTitleSource, effectiveTitleSource } from "./title-source.js";
export type { TitleSourceCarrier } from "./title-source.js";
export { MappingStore, MappingStoreError } from "./mapping-store.js";
export type { OfficialRoleOverrideEntry } from "./thread-metadata-helpers.js";
export type {
  MappingStoreErrorCode,
  MappingStoreOptions,
  UpsertTurnMappingsMetadataBatch,
} from "./mapping-store.js";
export type { TurnMappingsCacheOptions, TurnMappingsCacheStats } from "./turn-mappings-cache.js";
export type { ReadGroupMessagesOptions } from "./group-rooms.js";
export { SchedulesStore } from "./schedules.js";
export type { ListScheduleRunsOptions } from "./schedules.js";
export { UiCardsStore } from "./ui-cards.js";
export type {
  MarkUiCardReceiptResult,
  ReadUiCardAssetResult,
  SaveUiCardAssetInput,
  UiCardListFilter,
  UiCardsStoreOptions,
} from "./ui-cards.js";
export {
  ArtifactCasStore,
  ArtifactsStore,
  ArtifactsStoreError,
  buildArtifactDiffFile,
  computeLineDiffStats,
  computeWorkspaceSyncState,
  extractArtifactExcerpt,
  inferArtifactMediaType,
  isTextMediaType,
  looksBinaryBuffer,
  openArtifactsDatabase,
  validateWorkspaceSyncRelPath,
} from "./artifacts/index.js";
export type {
  ArtifactFileWriteInput,
  ArtifactPatchInput,
  ArtifactSharesListResult,
  ArtifactSharesRemoveResult,
  ArtifactStreamEventScopeInput,
  ArtifactsStoreOptions,
  CasPutResult,
  CasReadSliceResult,
  CreateArtifactInput,
  DeleteArtifactCommentDraftResult,
  ListArtifactCommentsInput,
  RestoreArtifactVersionInput,
  SweepArtifactsTrashResult,
  UpdateArtifactInput,
} from "./artifacts/index.js";
export {
  delegationStatusSchema,
  storedDelegationRecordV1Schema,
  storedThreadCoreV1Schema,
  storedThreadMetadataV1Schema,
  storedThreadRecordV1Schema,
  storedTurnMappingV1Schema,
  storedTurnTimingV1Schema,
  storedUsageSnapshotV1Schema,
} from "./records.js";
export type {
  CommitReadyThreadInput,
  CreateDelegationInput,
  CreateProvisionalThreadInput,
  DelegationStatus,
  FindRecentDelegationInput,
  InjectedTurnPrefix,
  RebindSubagentSessionInput,
  RemoveFailedTurnsInput,
  ReplaceReadySessionAfterLastTurnInput,
  ReplaceReadySessionInput,
  ReplaceReadySessionPrefixInput,
  StoredDelegationRecordV1,
  StoredThreadMetadataV1,
  StoredThreadRecordV1,
  StoredThreadSummaryV1,
  StoredTurnMappingV1,
  StoredTurnTimingV1,
  StoredUsageSnapshotV1,
  ThreadMetadataPatch,
} from "./records.js";
export { storedSectionDefinitionsFileV1Schema } from "./section-definitions.js";
export type { SectionDefinitionPatch } from "./section-definitions.js";
export { storedSectionPlacementV1Schema, storedThreadSectionSchema } from "./section-placements.js";
export { storedThreadHandoffV1Schema } from "./thread-handoffs.js";
export { storedThreadTreePlacementV1Schema } from "./thread-tree-placements.js";
export { SUPERSEDED_SESSIONS_MAX } from "./superseded-sessions.js";
export type { StoredSupersededSessionV1 } from "./superseded-sessions.js";
export type { StoredSectionPlacementV1, StoredThreadSection } from "./section-placements.js";
export type { StoredThreadHandoffV1 } from "./thread-handoffs.js";
export type { StoredThreadTreePlacementV1 } from "./thread-tree-placements.js";

export const packageMetadata = {
  name: "@codexhost/mapping-store",
  contractVersion: WORKSPACE_CONTRACT_VERSION,
} as const;
