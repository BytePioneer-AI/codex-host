/** Target-neutral Conversation slot declarations and composed component props. */
import type { ReactNode, RefObject } from "react";
import type { FileAttachmentRef, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { SessionSnapshot } from "@deepseek-ai/dsh-api-session-controller/client";
import type { FileUploadReceiptId } from "@deepseek-ai/dsh-client-file-upload/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type {
  MaybeSnapshotSelectorHook,
  ObservableSnapshot,
  SnapshotSelectorHook,
} from "@deepseek-ai/dsh-client-store";
import type {
  FactoryComponentPropsOf,
  FactoryLocalComponentPropsOf,
  InjectFace,
  PropsLocale,
  PropsRenderFactories,
  PropsRenderSlots,
  PropsRuntime,
  PropsStore,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionPendingInteraction } from "@deepseek-ai/dsh-client-ui-session/client";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { WorkspaceId } from "@deepseek-ai/dsh-workspace/types";
import type { ComposerBlock } from "./composer-blocks.ts";
import type { DraftAttachmentId, InputActions, InputNotice, InputState } from "./input.ts";
import type {
  ComposerKeyboard,
  DraftEditorHandle,
  DraftSnapshot,
  EditSelection,
} from "./draft-editor.ts";
import type { createConversationStore } from "../stores.ts";
import type { BusyEnterBehavior } from "./composer-submission.ts";
import type { ConversationSnapshot } from "./snapshot.ts";
import type { ViewTab } from "./views.ts";

/** Browser-owned draft attachment that has not crossed the durable Host boundary. */
export type ComposerAttachment = ComposerImageAttachment | ComposerFileAttachment;

/** Browser-owned image with a local preview and a background upload. */
export interface ComposerImageAttachment {
  kind: "image";
  id: DraftAttachmentId;
  file: File;
  previewUrl: string;
  /** Intrinsic pixel width, filled asynchronously by the intake header probe. */
  width?: number;
  /** Intrinsic pixel height, filled asynchronously by the intake header probe. */
  height?: number;
}

/** Browser-owned generic file whose bytes upload to the Host as soon as it is picked, or a Host-stored file restored from a queued message. */
export type ComposerFileAttachment =
  | {
      kind: "file";
      id: DraftAttachmentId;
      file: File;
    }
  | {
      kind: "file";
      id: DraftAttachmentId;
      stored: FileAttachmentRef;
    };

/** One Host-staged attachment returned when a queued message is taken back into the composer. */
export interface RestoredQueuedAttachment {
  readonly kind: "image" | "file";
  readonly receiptId: FileUploadReceiptId;
  readonly file: FileAttachmentRef;
}

/** Text and re-staged Web attachments returned after removing a queued message for editing. */
export interface RestoredQueuedMessage {
  readonly text: string;
  readonly attachments: readonly RestoredQueuedAttachment[];
}

/** Directory members of one drop or paste, with the entry used to describe them. */
export type DroppedDirectories = ReadonlyMap<File, FileSystemDirectoryEntry | undefined>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    interruptedTurnResume?: { resume(sessionId: string, turnId: string): Promise<void> };
    /** Host lookup of a dropped folder the browser reports without a path. */
    droppedFolderResolution?: {
      resolve(
        sessionId: string,
        folder: import("../host-path-reference.ts").DroppedFolderDescription,
      ): Promise<
        | { readonly status: "resolved"; readonly path: string }
        | { readonly status: "ambiguous"; readonly candidates: readonly string[] }
        | { readonly status: "not-found" }
        | { readonly status: "unsupported" }
      >;
    };
    queueMessageEditing?: {
      takeForEdit(
        sessionId: string,
        itemId: string,
        revision: string,
      ): Promise<RestoredQueuedMessage>;
      reorder(sessionId: string, itemIds: readonly string[]): Promise<void>;
    };
  }
}

/** Upload lifecycle of one picked image or file draft. */
export type DraftFileUpload =
  | { readonly status: "uploading"; readonly loaded: number; readonly total?: number }
  | {
      readonly status: "ready";
      readonly receiptId: FileUploadReceiptId;
      readonly file: FileAttachmentRef;
      /** Stored path from the upload response. Not part of the receipt identity. */
      readonly nativePath?: string;
      /** Client wall-clock timestamp (ms) when this staged receipt became ready. */
      readonly stagedAt?: number;
    }
  | { readonly status: "error"; readonly message: string; readonly transport: boolean };

/** Per-draft upload states keyed by draft attachment id. */
export type DraftFileUploads = Readonly<Record<string, DraftFileUpload>>;

/** Input state handed to the optional attachment presentation plugin. */
export interface ComposerAttachmentsOwnerProps {
  /** Browser-owned draft attachments in input order. */
  attachments: readonly ComposerAttachment[];
  /** Whether a document-level file drop may add attachments now. */
  canAcceptDrop: boolean;
  /**
   * Add one dropped batch through the composer's validation path.
   * @param files - dropped, pasted, or picked browser files in source order.
   * @param directories - members of `files` the drop source identified as directories.
   * @returns whether the composer accepted the batch (or a promise settling to that result).
   */
  onAddFiles: (
    files: readonly File[],
    directories?: DroppedDirectories,
  ) => boolean | Promise<boolean> | void;
  /**
   * Atomically validate and replace one staged draft attachment with a new file.
   * Preserves the existing attachment whenever validation or admission rejects the replacement.
   */
  onReplaceAttachment?:
    ((id: DraftAttachmentId, file: File) => boolean | Promise<boolean>) | undefined;
  /** Remove one draft attachment through the Conversation service. */
  onRemoveAttachment: (id: DraftAttachmentId) => void;
  /** Current per-draft upload states for all attachments. */
  uploads: DraftFileUploads;
  /** Restart one failed file upload. */
  onRetryFile: (id: DraftAttachmentId) => void;
  /** Display-ready limits for the drop invitation. */
  dropLimits?: { readonly count: number; readonly size: string } | undefined;
}

/**
 * One image inside a message record: a durable admitted reference, or the
 * local preview of a submission echo whose admission is still in flight.
 */
export type MessageImageSource =
  | {
      readonly attachment: ImageAttachmentRef;
      /** Presentation-only name for the thumbnail and lightbox; loading uses the original reference. */
      readonly label?: string;
    }
  | {
      readonly preview: {
        /** Browser-owned preview URL (lifecycle stays with the submitter). */
        readonly url: string;
        readonly name?: string;
        /** Intrinsic pixel width, when the intake probe has resolved it. */
        readonly width?: number;
        /** Intrinsic pixel height, when the intake probe has resolved it. */
        readonly height?: number;
      };
    };

/** Scoped lease over an on-demand full-resolution original image URL. */
export interface OriginalImageLease {
  readonly url: string;
  readonly release: () => void;
}

/** Scoped lease over a cached preview image URL with live swap handoff. */
export interface HistoricalImageLease {
  readonly url: string;
  readonly subscribeUrlChange: (listener: (nextUrl: string) => void) => () => void;
  readonly confirmUrlChange: () => void;
  readonly release: () => void;
}

/** Durable image loader with optional synchronous cache reads, preview leases, and on-demand original lease. */
export type MessageImageLoader = ((
  attachment: ImageAttachmentRef,
  options?: {
    readonly signal?: AbortSignal | undefined;
    readonly abortPolicy?: "grace" | "immediate" | undefined;
  },
) => Promise<string>) & {
  peek?: (attachment: ImageAttachmentRef) => string | undefined;
  peekLease?: (attachment: ImageAttachmentRef) => HistoricalImageLease | undefined;
  acquireLease?: (
    attachment: ImageAttachmentRef,
    options?: {
      readonly signal?: AbortSignal | undefined;
      readonly abortPolicy?: "grace" | "immediate" | undefined;
    },
  ) => Promise<HistoricalImageLease>;
  /** Revalidate the image reference after the user explicitly retries a failed thumbnail. */
  reload?: (attachment: ImageAttachmentRef) => Promise<string>;
  /** Purge a broken cached preview entry from memory and persistent storage. */
  invalidate?: (attachment: ImageAttachmentRef) => void;
  dimensions?: (
    attachment: ImageAttachmentRef,
  ) => { readonly width: number; readonly height: number } | undefined;
  loadOriginal?: (
    attachment: ImageAttachmentRef,
    options?: { readonly signal?: AbortSignal | undefined },
  ) => Promise<OriginalImageLease>;
};

/** Message image group handed to the optional attachment presentation plugin. */
export interface MessageImagesOwnerProps {
  /** Durable references or submission-echo previews in source order. */
  images: readonly MessageImageSource[];
  /** Session-authorized image URL loader for the durable arm. */
  loadImage: MessageImageLoader;
  /** Horizontal placement inside the owning record. */
  align: "start" | "end";
  /** Force every image into the compact message-attachment tile size. */
  compact?: boolean;
  /** Fixed, uncropped thumbnail for an attachment list row. */
  thumbnail?: boolean;
}

/** Slot-backed renderer used by Conversation targets without importing an attachment implementation. */
export type RenderMessageImages = (owner: Omit<MessageImagesOwnerProps, "loadImage">) => ReactNode;

/** Selector hook over the current Session's assembled Conversation. */
export type UseConversation = SnapshotSelectorHook<ConversationSnapshot>;
/** Selector hook over the registered Conversation View roster. */
export type UseConversationViews = SnapshotSelectorHook<readonly ViewTab[]>;

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface SlotMap {
    /** Conversation shell beneath its root-scoped main-panel entry. */
    "main.conversation": { kind: "single"; scope: "session-maybe" };
    /** Strict per-Session Conversation body. */
    "conversation.session": {
      kind: "single";
      scope: "session";
      owner: { view?: string };
    };
    /** Resident navigation container, including when no Session is selected. */
    "conversation.header": { kind: "single"; scope: "session-maybe" };
    /** Title-adjacent navigation, independent of the current title's own behavior. */
    "conversation.header.navigation": {
      kind: "single";
      scope: "session-maybe";
      owner: ConversationHeaderNavigationOwnerProps;
    };
    /** Optional navigation row below the title, outside the conversation scrollport. */
    "conversation.header.shortcuts": {
      kind: "single";
      scope: "session-maybe";
      owner: ConversationHeaderNavigationOwnerProps;
    };
    /** Persistent product notices below navigation, including without a selected Session. */
    "conversation.header.notice": { kind: "list"; scope: "session-maybe" };
    /** Floating overlays anchored to the main conversation container without shifting layout. */
    "conversation.overlay": {
      kind: "list";
      scope: "session-maybe";
      owner: ConversationOverlayOwnerProps;
    };
    /** Resident header trailing action paired with the corner control on phone frames. */
    "conversation.header.trailing": {
      kind: "single";
      scope: "root";
      owner: ConversationHeaderTrailingOwnerProps;
    };
    /** Strict per-Session title, actions, and View navigation. */
    "conversation.session.header": {
      kind: "single";
      scope: "session";
      owner: {
        /** Parent-owned visibility shared with the header container styling. */
        hideChrome: boolean;
        /** Resident header-owned control; title and lineage keep their own click behavior. */
        titleNavigation?: ReactNode;
        /** Resident trailing action housed in the phone right capsule beside the corner button. */
        trailingAction?: ReactNode;
      };
    };
    /** Optional replacement for one Session breadcrumb title. */
    "conversation.session.header.lineage": {
      kind: "single";
      scope: "session";
      owner: ConversationHeaderLineageOwnerProps;
    };
    /** Title-adjacent Session actions in ascending order. */
    "conversation.session.header.actions": {
      kind: "list";
      scope: "session";
      owner: ConversationHeaderActionOwnerProps;
    };
    /** Right-aligned Session utilities in ascending order. */
    "conversation.session.header.utilities": {
      kind: "list";
      scope: "session";
      owner: ConversationHeaderActionOwnerProps;
    };
    /** Global navigation before the Session title, available without a Session. */
    "conversation.header.leading": {
      kind: "single";
      scope: "root";
      owner: ConversationHeaderLeadingOwnerProps;
    };
    /**
     * The header's far-right corner, past the utilities' edge and into the
     * header's own padding, for one control. The corner is laid out only while
     * its occupant renders something; an occupant with nothing to show renders
     * nothing, and the utilities take the header's edge.
     */
    "conversation.session.header.corner": {
      kind: "single";
      scope: "session";
      owner: ConversationHeaderCornerOwnerProps;
    };
    /** Registered Conversation target Views, rendered one at a time. */
    "conversation.view": { kind: "list"; scope: "session"; owner: ConvViewOwnerProps };
    /** Selector-routed replacements for the current Session's resident composer. */
    "conversation.composer": { kind: "chain"; scope: "session"; owner: ComposerChainProps };
    /** Workspace picker shown by the blank-session Hero. */
    "conversation.hero.workspace": {
      kind: "single";
      scope: "root";
      owner: EmptyWorkspaceOwnerProps;
    };
    /** Agent-preset control staged for a New Session. */
    "conversation.hero.agentPreset": {
      kind: "single";
      scope: "session-maybe";
      owner: HeroAgentPresetOwnerProps;
    };
    /** Full-width entries above the composer card. */
    "conversation.input.dock": { kind: "list"; scope: "session"; owner: InputZone };
    /** Floating entries rendered inside the resident composer card. */
    "conversation.input.overlay": { kind: "list"; scope: "session" };
    /** Full-width entries inside the composer card, above the draft (inline notices and results). */
    "conversation.input.notice": { kind: "list"; scope: "session" };
    /** Ambient entries below the composer card. */
    "conversation.composer.dock": { kind: "list"; scope: "session" };
    /** Compact controls below the blank-session Hero composer card. */
    "conversation.hero.dock": {
      kind: "list";
      scope: "session";
      ownerProps: { readonly setSubmitHold?: (token: string, held: boolean) => void };
    };
    /** Compact controls at the left of the composer tool row. */
    "conversation.input.left": { kind: "list"; scope: "session" };
    /** Optional inline suggestion over the empty editable draft. */
    "conversation.input.suggestion": {
      kind: "single";
      scope: "session";
      owner: InputControlOwnerProps & {
        /** A lock beyond transient draft edits or toolbar activity, invalidating sampled suggestions. */
        dormant: boolean;
        menuOpen: boolean;
        composing: () => boolean;
        bindKeys: (handle: (key: "Tab" | "Escape") => boolean) => () => void;
      };
    };
    /**
     * Compact controls before submit. An action opting into the phone overflow
     * menu marks its resident trigger `data-composer-overflow-action` and keeps
     * its state/lifecycle mounted. Floating content must use a portal.
     */
    "conversation.input.right": {
      kind: "list";
      scope: "session";
      owner: { overflowActions?: boolean };
    };
    /** A session action may occupy the primary seat while the composer is empty. */
    "conversation.input.emptyAction": {
      kind: "single";
      scope: "session";
      owner: { defaultAction: ReactNode; keepDefaultAction: boolean; className: string };
    };
    /** Compact action after the model selector; it can expand across the toolbar while retaining the editor and submit action. */
    "conversation.input.activity": {
      kind: "single";
      scope: "session";
      owner: InputActivityOwnerProps;
    };
    /** Resident composer body, including the no-Session inert state. */
    "conversation.composer.bar": {
      kind: "single";
      scope: "session-maybe";
      owner: ComposerBarOwnerProps;
    };
    /** Optional draft-attachment rail and drop target. */
    "conversation.input.attachments": {
      kind: "single";
      scope: "session-maybe";
      owner: ComposerAttachmentsOwnerProps;
    };
    /** Plan control inside the composer tool row. */
    "conversation.input.plan": { kind: "single"; scope: "session"; owner: InputControlOwnerProps };
    /** Current-session permission control inside the composer tool row. */
    "conversation.input.permission": {
      kind: "single";
      scope: "session";
      owner: InputControlOwnerProps;
    };
    /**
     * Model selector inside the composer tool row. When expanded controls cannot
     * share a line, the row sets --dsh-composer-model-text-display to none and
     * --dsh-composer-model-icon-display to block for an occupant's compact display.
     */
    "conversation.input.model": { kind: "single"; scope: "session"; owner: InputControlOwnerProps };
  }

  interface SlotFactoryMap {
    /** Reusable Conversation content instantiated by presentation hosts. */
    "conversation.content": {
      scope: "session-maybe";
      props: ConversationContentInputProps;
      children: {
        "conversation.session": { kind: "single"; scope: "session" };
        "conversation.composer": { kind: "chain"; scope: "session" };
        "conversation.composer.bar": { kind: "single"; scope: "session-maybe" };
        "conversation.input.dock": { kind: "list"; scope: "session" };
        "conversation.hero.workspace": { kind: "single"; scope: "root" };
        "conversation.hero.agentPreset": { kind: "single"; scope: "session-maybe" };
      };
      inject: ConversationInjected;
      locale: "conversation";
      slots: {
        views: { scope: "session" };
        widthControls: { scope: "root"; props: ConversationWidthControlsInputProps };
      };
    };
  }

  interface GlobalStandardProps {
    /** Workspace selector supplied by the independently loaded Workspace UI. */
    useWorkspaces: SnapshotSelectorHook<WorkspaceSnapshot>;
  }

  interface SessionStandardProps {
    /** Selector hook over target-neutral Conversation assembly. */
    useConversation: UseConversation;
    /** Selector hook over the Session input machine. */
    useInput: SnapshotSelectorHook<InputState>;
    /** Stable public input actions for this Session. */
    inputActions: InputActions;
  }

  interface SessionMaybeStandardProps {
    /** Selector hook whose values are absent without a current Session. */
    useConversation: MaybeSnapshotSelectorHook<ConversationSnapshot>;
    /** Input values are absent without a current Session. */
    useInput: MaybeSnapshotSelectorHook<InputState>;
    /** Input actions are absent without a current Session. */
    inputActions: InputActions | undefined;
  }
}

/** Owner share of the Hero agent-preset control. */
export interface HeroAgentPresetOwnerProps {
  /** Marker field: the occupant owns its roster and staged selection. */
  children?: never;
}

/** Header actions derive their state from standard Session props. */
export interface ConversationHeaderActionOwnerProps {
  /** Marker field: entries receive no owner-specific values. */
  children?: never;
}

/** The header corner's occupant derives its state from standard Session props. */
export interface ConversationHeaderCornerOwnerProps {
  /** Marker field: the occupant receives no owner-specific values. */
  children?: never;
}

/** The leading seat exposes global navigation independently of a Session. */
export interface ConversationHeaderLeadingOwnerProps {
  /** Marker field: the occupant receives no owner-specific values. */
  children?: never;
}

/** The trailing seat exposes a global header action independently of a Session. */
export interface ConversationHeaderTrailingOwnerProps {
  /** Marker field: the occupant receives no owner-specific values. */
  children?: never;
}

/** Focus lifetime shared by resident navigation controls, independent of Session incarnations. */
export interface ConversationHeaderNavigationOwnerProps {
  /** Return to the visible data-navigation-focus-return control, or the header if absent. */
  restoreNavigationFocus: () => void;
}

/** Plain breadcrumb data handed to the optional lineage renderer. */
export interface ConversationHeaderLineageOwnerProps {
  /** Session represented by this breadcrumb title. */
  lineageSessionId: SessionId;
  /** Display title available to a combined title/control renderer. */
  displayTitle: string;
  /** Navigate to an ancestor title when present. */
  openTitle?: () => void;
}

/** Point-in-time owner values for composer extension entries. */
export interface InputZone {
  readonly session: SessionSnapshot;
  readonly input: InputState;
}

/** Conversation View entries obtain their data from registered standard hooks. */
export interface ConvViewOwnerProps {
  /** Open a tool call's inspector when an inspection target is available. */
  inspectCall: ((callId: string) => void) | undefined;
  /** Focus request addressed to the selected View. */
  viewRequest: import("./views.ts").ConversationViewRequest | null;
  /** Select a View and address one opaque focus identity to it. */
  openView: (view: string, focus: string) => void;
  /** Acknowledge the current one-shot focus request. */
  completeViewRequest: () => void;
}

/** Base props of one target-owned Conversation View entry. */
export type ConvViewProps = PropsRuntime<"conversation.view">;

/** Classified failure categories for New Session creation shown on the Hero surface. */
export type SessionCreationFailureReason = "no-harness" | "workspace-required" | "unknown";

/** Structural view of pending or failed New Session creation from uiWorkspace. */
export type SessionCreationView =
  | { readonly state: "idle" }
  | {
      readonly state: "creating";
      readonly workspaceId: WorkspaceId | null;
      readonly token: number;
    }
  | {
      readonly state: "error";
      readonly workspaceId: WorkspaceId | null;
      readonly reason: SessionCreationFailureReason;
      readonly message?: string;
      readonly token: number;
    };

/** Plain-text editor face bound to InputBar while a New Session is being created. */
export interface PendingDraftFace {
  readonly editor: DraftEditorHandle;
  paste(text: string): void;
}

/** Business callbacks injected into the resident Conversation shell. */
export interface ConversationInjected {
  /** Borrowed current Composer editor for the package-owned native reference drop target. */
  referenceEditor: DraftEditorHandle | undefined;
  /** Connect a blank Session; null explicitly selects no project on a supporting Host. */
  selectWorkspace: (workspaceId: WorkspaceId | null) => Promise<void>;
  /** Retry a failed New Session creation without clearing the pending draft. */
  retrySessionCreation: () => void;
  /** Session-addressed composer block source and New Session creation state. */
  hooks: {
    composerBlock: ObservableSnapshot<ComposerBlock | undefined>;
    sessionCreation: ObservableSnapshot<SessionCreationView>;
  };
}

/** Business callbacks injected into the strict Session body. */
export interface ConversationSessionInjected {
  /** Package-owned View roster source bound only for the Conversation body. */
  readonly hooks: {
    readonly conversationViews: ObservableSnapshot<readonly ViewTab[]>;
    readonly inspectCall: ObservableSnapshot<ConvViewOwnerProps["inspectCall"]>;
  };
  /** Bind input draft persistence to the Session-owned store instance. */
  bindDraftPersistence: (write: (draft: DraftSnapshot) => void) => () => void;
  /** Subscribe to composer requests that reveal an unsent response annotation. */
  onRevealResponseAnnotation: (listener: (id: DraftAttachmentId) => void) => () => void;
  /** Select and activate one View while addressing an opaque focus request to it. */
  openView: (view: string, focus: string) => void;
}

/** Business callbacks injected into the strict Session header. */
export interface ConversationSessionHeaderInjected {
  /** Package-owned View roster source bound only for the Conversation header. */
  readonly hooks: { readonly conversationViews: ObservableSnapshot<readonly ViewTab[]> };
  /** Select a Session through the Session Controller. */
  open: (sessionId: SessionId) => void;
  /** Select and activate one registered Conversation View. */
  selectView: (view: string) => void;
}

/** Owner share of the resident composer bar. */
export interface ComposerBarOwnerProps {
  /** Hero uses centered placement; composer uses the active bottom placement. */
  variant: "hero" | "composer";
  /** A feature-owned reason that makes message input inert while leaving model selection live. */
  blocked?: { readonly reason: string };
  /** Lock all message actions while preserving the resident composer surface. */
  disabled?: boolean;
  /** Keep typing enabled while the newly created blank Session finishes opening, keeping send/upload locked. */
  preparingDraft?: boolean;
  /** Active New Session creation progress or error shown on the Hero surface before a Session exists. */
  sessionCreation?: SessionCreationView;
  /** Retry a failed New Session creation from the inline Hero error banner. */
  onRetrySessionCreation?: () => void;
  /** Whether the shared Workspace picker is expanded. */
  workspacePickerOpen?: boolean;
  /** Open the Workspace picker from the inert composer surface. */
  onRequestWorkspace?: () => void;
  placeholder?: string;
  /** Optional seamless cap bar docked flush at the top of the composer card (Hero mode). */
  topBar?: ReactNode;
  /** Optional content rendered above the composer surface. */
  accessory?: ReactNode;
}

/** One mounted composer registered for document-level file pastes outside editable controls. */
export interface ComposerFileIntakeTarget {
  /** Mounted composer card; focus inside it selects this composer and modal/inert ancestry gates routing. */
  readonly card: HTMLElement;
  /** Occurrence kind: main is the fallback when no previously focused composer can accept files. */
  readonly occurrence: ConversationContentInputProps["variant"];
  /** Whether this composer currently accepts pasted files. */
  accepts(): boolean;
  /** Deliver pasted files through the composer's normal intake and validation path. */
  add(files: readonly File[], directories?: DroppedDirectories): boolean | Promise<boolean> | void;
}

/** Register one mounted composer with the plugin's document-level file-paste router. */
export type ComposerFileIntake = (target: ComposerFileIntakeTarget) => () => void;

/** Package-private operations injected into the resident composer bar. */
export interface ComposerBarInjected {
  keyboard: ComposerKeyboard | undefined;
  /** Lightweight plain-text draft editor used while a New Session is still creating. */
  pendingDraft: PendingDraftFace | undefined;
  /** Register this mounted composer as a document-level file-paste target. */
  registerFileIntake: ComposerFileIntake;
  /**
   * Register one picked batch; resolves to the rejection copy or null. Where
   * the browser shell reports host paths (the Desktop application), files
   * and folders with a real path become `@path` references in the draft
   * instead of uploads; `directories` maps the members the drop source
   * identified as directories to their entries. Without a shell path, a
   * folder is located on the Host by `droppedFolderResolution`, so the
   * result may settle later; it settles to undefined when the lookup outlived
   * its draft and was dropped.
   */
  addFiles:
    | ((
        files: readonly File[],
        directories?: DroppedDirectories,
      ) => string | null | Promise<string | null | undefined>)
    | undefined;
  removeAttachment: ((id: DraftAttachmentId) => void) | undefined;
  /**
   * Stage and upload a replacement image outside the sendable draft, then atomically swap it
   * in place of `id` once ready. Resolves to `null` on success or an error string on failure.
   */
  replaceAttachment?:
    | ((
        id: DraftAttachmentId,
        file: File,
        limits?: {
          readonly maxImagesPerMessage: number;
          readonly maxImageBytes: number;
          readonly maxMessageImageBytes: number;
        },
      ) => Promise<string | null>)
    | undefined;
  resolveDraftAttachments:
    ((ids: readonly DraftAttachmentId[]) => readonly ComposerAttachment[]) | undefined;
  /** Restart one failed file upload; absent without a session. */
  retryFileUpload: ((id: DraftAttachmentId) => void) | undefined;
  /** Reveal a selected response annotation in the current Chat view. */
  revealResponseAnnotation: ((id: DraftAttachmentId) => void) | undefined;
  /** Toggle the existing command menu at the editor selection. */
  toggleCommandMenu: ((selection: EditSelection) => void) | undefined;
  resumeInterruptedTurn?: (turnId: string) => Promise<void>;
  stop: (() => void) | undefined;
  hooks: {
    /** Live plain-text content of the pending New Session draft. */
    pendingDraftText: ObservableSnapshot<string>;
    pendingResumes: ObservableSnapshot<readonly { sessionId: string; turnId: string }[]>;
    /** Readable sequence while the fixed Stop command is registered. */
    stopShortcut: ObservableSnapshot<readonly string[]>;
    /**
     * Live busy-state submission preference: the delivery mode plain Enter
     * and the primary Send button use while the addressed agent is busy.
     */
    busyEnter: ObservableSnapshot<BusyEnterBehavior>;
    /** Live per-draft upload states for image and file drafts. */
    fileUploads: ObservableSnapshot<DraftFileUploads>;
    notices: ObservableSnapshot<InputNotice | null>;
    lexicon: ObservableSnapshot<ReadonlyMap<"/" | "@" | "#", readonly string[]>>;
    menuLauncher: ObservableSnapshot<string | null>;
  };
}

/** Owner share of the named plan, permission, and model controls. */
export interface InputControlOwnerProps {
  /** Whether the composer currently refuses interaction. */
  locked: boolean;
}

/** A toolbar activity hides ordinary accessory controls while expanded; its occupant must release expansion on unmount. */
export interface InputActivityOwnerProps extends InputControlOwnerProps {
  /** Whether the composer is in the shell's phone layout. */
  phone: boolean;
  /** @param active - whether the occupant needs the toolbar width before the submit action. */
  onActiveChange: (active: boolean) => void;
}

/** Full props of the resident composer bar. */
export type ComposerBarProps = PropsRuntime<"conversation.composer.bar"> &
  PropsRenderSlots<
    | "conversation.input.attachments"
    | "conversation.input.overlay"
    | "conversation.input.notice"
    | "conversation.input.permission"
    | "conversation.input.left"
    | "conversation.input.suggestion"
    | "conversation.input.plan"
    | "conversation.input.right"
    | "conversation.input.model"
    | "conversation.input.activity"
    | "conversation.input.emptyAction"
    | "conversation.composer.dock"
  > &
  InjectFace<ComposerBarInjected> &
  PropsLocale<"conversation">;

/** Owner values used to elect a composer takeover. */
export interface ComposerChainProps {
  /** Current Session identity used by temporary business-owned entries. */
  sessionId: SessionId | undefined;
  /** Current Session lifecycle state, absent without a selected Session. */
  session: SessionSnapshot | undefined;
  /** Effective business-owned interaction awaiting the user in this Session. */
  pendingInteraction: SessionPendingInteraction | undefined;
}

/** Owner share of floating overlays anchored to the main Conversation root. */
export interface ConversationOverlayOwnerProps {
  /** Current Conversation body phase (`settling`, `hero`, or `active`). */
  readonly phase: ConversationContentInputProps["phase"];
}

/** Full props of the resident optional-Session Conversation shell. */
export type ConversationSlotProps = PropsRuntime<"main.conversation"> &
  PropsRenderSlots<"conversation.header" | "conversation.header.notice" | "conversation.overlay"> &
  PropsRenderFactories;

/** Inputs shared by main and embedded Conversation content occurrences. */
export interface ConversationContentInputProps {
  variant: "main" | "embedded";
  phase: "settling" | "hero" | "active";
  hero: boolean;
}

/** Values passed from shared content to its occurrence-selected width controls. */
export interface ConversationWidthControlsInputProps {
  /** Mounted Conversation body measured and styled by the selected controls. */
  container: HTMLDivElement | null;
  /** Optional ref to the Conversation body so Commit-1 layout effects avoid a state round-trip. */
  containerRef?: RefObject<HTMLDivElement | null> | undefined;
  /** Current body phase; handles render only for an active transcript. */
  phase: ConversationContentInputProps["phase"];
}

/** Full props of the reusable Conversation Factory definition. */
export type ConversationContentProps = FactoryComponentPropsOf<"conversation.content">;

/** Shared target-neutral Conversation store handle. */
export type ConversationStore = ReturnType<typeof createConversationStore>;

/** Full props of the Factory's caller-selectable Conversation View position. */
export type ConversationViewsProps = FactoryLocalComponentPropsOf<"conversation.content", "views">;

/** Full props of the Factory's caller-selected width-control position. */
export type ConversationWidthControlsProps = FactoryLocalComponentPropsOf<
  "conversation.content",
  "widthControls"
>;

/** Full props of the strict Session body. */
export type ConversationSessionSlotProps = PropsRuntime<"conversation.session"> &
  PropsRenderSlots<"conversation.view"> &
  PropsStore<ConversationStore> &
  InjectFace<ConversationSessionInjected>;

/** Full props of the resident navigation header. */
export type ConversationHeaderProps = PropsRuntime<"conversation.header"> &
  PropsRenderSlots<
    | "conversation.header.leading"
    | "conversation.header.navigation"
    | "conversation.header.shortcuts"
    | "conversation.header.trailing"
    | "conversation.session.header"
  > &
  PropsLocale<"conversation">;

/** Full props of the strict Session header. */
export type ConversationSessionHeaderSlotProps = PropsRuntime<"conversation.session.header"> &
  PropsRenderSlots<
    | "conversation.session.header.lineage"
    | "conversation.session.header.actions"
    | "conversation.session.header.utilities"
    | "conversation.session.header.corner"
  > &
  PropsStore<ConversationStore> &
  InjectFace<ConversationSessionHeaderInjected> &
  PropsLocale<"conversation">;

/** Full props of the draft-attachment renderer. */
export type ComposerAttachmentsProps = PropsRuntime<"conversation.input.attachments"> &
  PropsLocale<"conversation">;

/** Owner share common to blank-session Workspace pickers. */
export interface EmptyWorkspaceOwnerProps {
  open: boolean;
  anchorRef?: RefObject<HTMLElement | null>;
  /** Currently selected Workspace, when available. */
  selectedId?: WorkspaceId | undefined;
  /** Optional fallback display title while the workspace list is still hydrating. */
  fallbackLabel?: string | undefined;
  /** Called when the picker toggles its own project popover visibility. */
  onOpenChange?: (open: boolean) => void;
  onPick: (workspaceId: WorkspaceId | null) => void;
  onClose: () => void;
}
