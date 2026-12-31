/** Browser Conversation assemble core, React adapter, shell, and input plugin. */
declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    /** Confirmed native Codex mode, or the selection for an unstarted draft. */
    codexPlanMode: boolean | null;
    codexhostResumableTurnId: string | null;
    compacting: boolean;
  }
}

export { apply, Config, inject } from "./apply.ts";
export type { Config as ConversationConfig } from "./apply.ts";
export { UiConversation } from "./conversation/assembly.ts";
export type { ConversationBinding } from "./conversation/assembly.ts";
export type { ConversationGroupRegistry } from "./conversation/group-registry.ts";
export type {
  ConversationGroupContext,
  ConversationGroupData,
  ConversationGroupDataMap,
  ConversationGroupDefinition,
  ConversationGroupedView,
  ConversationGroupInput,
  GroupKey,
  GroupNodePosition,
  GroupReference,
  GroupSnapshot,
  GroupUpdate,
  NodeChange,
  NodeKey,
  NodeReference,
  RenderEntry,
} from "./contract/groups.ts";
export { ConversationController, STAGED_UPLOAD_REFRESH_MS } from "./service.ts";
export type { IConversation, SplitWorkspacePaneSummary, SplitWorkspaceSummary } from "./service.ts";
export type {
  ConversationContextReader,
  ConversationLocation,
  ConversationLocationData,
  ConversationLocationDataScope,
  ConversationLocationDataSource,
  ConversationLocationDataStore,
  ConversationMatch,
  ConversationMatchHandler,
  ConversationMatchResult,
  ConversationNodeContext,
  ConversationNodeDefinition,
  ConversationNodeDefinitionInput,
  ConversationPreviousContext,
  ConversationPublication,
  ConversationStartMatch,
  ConversationStepDataMap,
  ConversationTimelineSnapshot,
  ConversationTurnDataMap,
  ConversationViewBuilder,
  ConversationViewDefinition,
  ConversationViewNode,
  ConversationViewSnapshotMap,
  ConversationViewSnapshotStore,
  StepLocation,
  TurnLocation,
} from "./contract/conversation.ts";
export { EMPTY_CONVERSATION_SNAPSHOT, conversationPhase } from "./contract/snapshot.ts";
export type { ConversationPhase, ConversationSnapshot } from "./contract/snapshot.ts";
export type {
  AssistantBlock,
  AssistantMessageNode,
  AssistantProviderMetadataView,
  AssistantRequestConfig,
  AssistantTiming,
  CommandNode,
  CompactionSummaryNode,
  ContextMessageNode,
  ConversationNode,
  ModelRetryNode,
  PartialAssistant,
  PreparingToolCall,
  RunningToolCall,
  StartedToolCall,
  SteeringMessageNode,
  TodoItem,
  ToolCallBlock,
  ToolArgs,
  ToolResultNode,
  TurnErrorNode,
  TurnMaxTokensNode,
  UnknownSurfaceNode,
  UserMessageNode,
} from "./contract/records.ts";
export type {
  ContextProducerView,
  ContextRole,
  KnownContextForm,
} from "./contract/context-producer.ts";
export type {
  ConversationPromptSnapshot,
  RequestInspectionSnapshot,
  RequestPromptChange,
  RequestPromptInspection,
  RequestPromptInspector,
  RequestView,
  SystemPromptNode,
} from "./contract/request-inspection.ts";
export { inspectRequestPrompt } from "./contract/request-inspection.ts";
export type { SystemPromptState, SystemPromptInspector } from "./contract/system-prompt.ts";
export type {
  ConversationMessageRevealRequest,
  ConversationStoreState,
  ConversationViewRequest,
  ViewTab,
} from "./contract/views.ts";
export {
  forwardConversationWheel,
  resolveConversationScrollport,
  useConversationScrollHost,
} from "./skeleton/conversation-scrollport.ts";
export type {
  ConversationHostGeometry,
  ConversationScrollHostHandle,
} from "./skeleton/conversation-scrollport.ts";

export { ConversationNodeAssembler } from "./conversation/assembler.ts";
export type {
  ConversationEventDefinitions,
  ConversationGroupDefinitions,
  ConversationViewDefinitions,
} from "./conversation/assembler.ts";
export { ConversationDefinitionRegistry } from "./conversation/definition-registry.ts";
export { ConversationEventRegistry } from "./conversation/event-registry.ts";
export { ConversationLocationIndex } from "./conversation/location-index.ts";
export type { ConversationLocationDataChange } from "./conversation/location-index.ts";
export { ConversationViewRegistry } from "./conversation/view-registry.ts";

export type { ConversationKey } from "./locales.ts";
export type {
  ComposerAttachment,
  ComposerAttachmentsOwnerProps,
  ComposerAttachmentsProps,
  ComposerFileAttachment,
  ComposerImageAttachment,
  RestoredQueuedAttachment,
  RestoredQueuedMessage,
  DraftFileUpload,
  DraftFileUploads,
  ComposerBarInjected,
  ComposerBarOwnerProps,
  ComposerBarProps,
  DroppedDirectories,
  ComposerChainProps,
  ConversationHeaderActionOwnerProps,
  ConversationHeaderCornerOwnerProps,
  ConversationHeaderLineageOwnerProps,
  ConversationHeaderNavigationOwnerProps,
  ConversationContentInputProps,
  ConversationContentProps,
  ConversationInjected,
  ConversationOverlayOwnerProps,
  ConversationSessionHeaderInjected,
  ConversationSessionHeaderSlotProps,
  ConversationSessionInjected,
  ConversationSessionSlotProps,
  ConversationSlotProps,
  ConversationViewsProps,
  ConversationWidthControlsInputProps,
  ConversationWidthControlsProps,
  ConversationStore,
  ConvViewOwnerProps,
  ConvViewProps,
  EmptyWorkspaceOwnerProps,
  HeroAgentPresetOwnerProps,
  InputControlOwnerProps,
  InputZone,
  HistoricalImageLease,
  MessageImageLoader,
  MessageImageSource,
  MessageImagesOwnerProps,
  OriginalImageLease,
  RenderMessageImages,
  UseConversation,
  UseConversationViews,
} from "./contract/slots.ts";
export type {
  AddBrowserAnnotationResult,
  BeginCommandRequest,
  CommandClaim,
  ComposerPrimaryAction,
  ConsumeTokenRequest,
  DraftAttachmentId,
  DraftInitializationOptions,
  DraftInitializationResult,
  DraftReferenceInsertion,
  DraftResponseAnnotation,
  DraftResponseAnnotationInput,
  InputActions,
  InputState,
  InsertReferenceRequest,
  InsertTextRequest,
  PickOutcome,
  SessionInput,
  SessionInputResolver,
  SubmitAttachment,
  SubmitOutcome,
} from "./contract/input.ts";
export type { ResponseAnnotationAnchor } from "./contract/response-annotation-anchor.ts";
export type {
  ArbitrateKey,
  ArbitrateOutcome,
  DraftInput,
  DraftReference,
  DraftSnapshot,
  ReferenceInsert,
  TokenSpan,
} from "./contract/draft-editor.ts";
export type { ComposerBlock, ComposerBlocks } from "./contract/composer-blocks.ts";
export {
  registerComposerExternalDraftProvider,
  type ComposerExternalDraftPayload,
  type ComposerExternalDraftProvider,
} from "./input/composer-submission-pipeline.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Scope-addressed Conversation actions and per-Session input registry. */
    conversation: import("./service.ts").IConversation;
    /** Target-neutral Conversation registries and per-Session assembly. */
    uiConversation: import("./conversation/assembly.ts").UiConversation;
    /** Restore a rewound prompt back into the session's main composer and focus it. */
    chatComposerRestore: {
      restoreRewoundPrompt(
        sessionId: import("@deepseek-ai/dsh-session/types").SessionId,
        input: { readonly text: string; readonly rpcId?: string },
      ): void;
    };
  }
}
