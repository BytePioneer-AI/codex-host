/** Registers the target-neutral Conversation assembly, shell, input, and docks. */
import type {} from "@deepseek-ai/dsh-client-product-analytics/client";
import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import type { ISessions, SessionBinding } from "@deepseek-ai/dsh-api-session-controller/client";
import { IconPaperclipOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  createSnapshotStore,
  type BoundActions,
  type ObservableSnapshot,
} from "@deepseek-ai/dsh-client-store";
import { resolveSlotLabel } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
// Type-only service and declaration merges used by this assembly.
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type {
  ShortcutCommandId,
  ShortcutFixedCommand,
} from "@deepseek-ai/dsh-client-shortcuts/client";
import { UiConversation } from "./conversation/assembly.ts";
import type { ViewTab } from "./contract/views.ts";
import type {
  ComposerAttachment,
  ComposerBarInjected,
  ConversationInjected,
  ConversationSessionHeaderInjected,
  ConversationSessionInjected,
  DraftFileUploads,
  SessionCreationView,
} from "./contract/slots.ts";
import type { InputNotice } from "./contract/input.ts";
import type { ReferenceInsert } from "./contract/draft-editor.ts";
import {
  createConversationStore,
  readConversationViewPreference,
  writeConversationViewPreference,
} from "./stores.ts";
import { describeDroppedFolder, hostPathReferenceInsert } from "./host-path-reference.ts";
import { imageSizeText } from "./image-labels.ts";
import { ConversationController, isImageMediaType } from "./service.ts";
import type { IConversation } from "./service.ts";
import { ComposerBlockRegistry } from "./input/blocks.ts";
import type { ComposerBlock } from "./contract/composer-blocks.ts";
import { createComposerFileIntake } from "./input/file-intake.ts";
import { InputHub } from "./input/hub.ts";
import { PendingDraftBuffer, type PendingSessionCreation } from "./input/pending-draft.ts";
import { ComposerSubmissionPolicy } from "./input/submission-policy.ts";
import { queueDockEntry } from "./queue/QueueDock.tsx";
import { EnterBehaviorRow } from "./settings/EnterBehaviorRow.tsx";
import type { EnterBehaviorRowInjected } from "./settings/EnterBehaviorRow.tsx";
import { PasteMarkdownRow } from "./settings/PasteMarkdownRow.tsx";
import type { PasteMarkdownRowInjected } from "./settings/PasteMarkdownRow.tsx";
import { ConversationRoot } from "./skeleton/ConversationRoot.tsx";
import { ConversationContent } from "./skeleton/ConversationContent.tsx";
import {
  ConversationPanel,
  type ConversationPanelInjected,
} from "./skeleton/ConversationPanel.tsx";
import { ConversationHeader } from "./skeleton/ConversationHeader.tsx";
import { ConversationSession, ConversationSessionHeader } from "./skeleton/ConversationSession.tsx";
import { InputBar } from "./skeleton/InputBar.tsx";
import { todoDockEntry } from "./skeleton/TodoPanel.tsx";
import { SplitPaneController } from "./split/controller.ts";
import { installStopShortcut } from "./stop-shortcut.ts";
import { installComposerFocusShortcut } from "./composer-focus-shortcut.ts";
import { focusDraftEditor } from "./input/editor/view-binding.ts";
import { TRAJECTORY_VIEW_ID, resolveActiveView } from "./view-selection.ts";
import { NS, loaders as localeLoaders } from "./locales.ts";
import {
  CONVERSATION_SETTINGS_NAMESPACE,
  type ConversationSettings,
} from "../submission-settings.ts";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    /** Conversation shell, composer, queue, and dock copy. */
    conversation: ConversationKey;
  }
}

/** Services required by the Conversation plugin. */
export const inject = [
  "slots",
  "sessions",
  "fileUpload",
  "uiSession",
  "uiWorkspace",
  "locale",
  "configForms",
];

/** Conversation runtime configuration. */
export interface Config {
  /** Maximum generic-file uploads allowed to run concurrently in browser Workers. */
  maxConcurrentFileUploads?: number;
}

/** Validated Conversation runtime configuration. */
export const Config: z<Config> = z.object({
  maxConcurrentFileUploads: z.natural().min(1).default(2),
});

// Stable no-session sources keep the renderer's observable-hook cache and
// hook order unchanged across current-Session transitions.
const ABSENT_NOTICES = {
  getSnapshot: (): InputNotice | null => null,
  subscribe: () => () => {},
};
const ABSENT_BLOCK = {
  getSnapshot: (): ComposerBlock | undefined => undefined,
  subscribe: () => () => {},
};
const EMPTY_LEXICON: ReadonlyMap<"/" | "@" | "#", readonly string[]> = new Map();
const ABSENT_LEXICON = {
  getSnapshot: () => EMPTY_LEXICON,
  subscribe: () => () => {},
};
const ABSENT_MENU_LAUNCHER = {
  getSnapshot: (): string | null => null,
  subscribe: () => () => {},
};
const EMPTY_FILE_UPLOADS: DraftFileUploads = {};
const ABSENT_FILE_UPLOADS = {
  getSnapshot: () => EMPTY_FILE_UPLOADS,
  subscribe: () => () => {},
};
const IDLE_CREATION: SessionCreationView = { state: "idle" };
const ABSENT_CREATION: ObservableSnapshot<SessionCreationView> = {
  getSnapshot: () => IDLE_CREATION,
  subscribe: () => () => {},
};
const ABSENT_PENDING_DRAFT_TEXT: ObservableSnapshot<string> = {
  getSnapshot: () => "",
  subscribe: () => () => {},
};

/**
 * Browser-shell bridge reporting the harness-host path of a picked file. The
 * Desktop preload exposes it on the application document; a served Web page
 * has none, so every non-image file uploads there.
 */
interface HostPathBridge {
  /** Absolute harness-host path of one picked file, or empty when the shell has none for it. */
  pathFor(file: File): string;
  /**
   * Absolute path of one dropped folder as the shell's native drop hook saw
   * it, or empty. Asked while the drop event is dispatched; the Host checks
   * the answer before a chip uses it.
   */
  folderPath?(file: File): Promise<string>;
}

/** The shell-installed bridge, when this document runs inside the Desktop application. */
function hostPathBridge(): HostPathBridge | undefined {
  return (globalThis as { __DSH_HOST_PATHS__?: HostPathBridge }).__DSH_HOST_PATHS__;
}

interface WorkspaceNavigation {
  openSession(sessionId: SessionId): void;
  openWorkspace(
    workspaceId: Parameters<ConversationInjected["selectWorkspace"]>[0],
    beforeOpen: (sessionId: SessionId) => void,
  ): Promise<void>;
  readonly creating?: ObservableSnapshot<SessionCreationView & PendingSessionCreation>;
  retryCreating?: () => void;
}

/** Action registration used by the composer without importing its command-UI consumer. */
interface FileCommandRegistry {
  register(contribution: {
    name: string;
    label(): string;
    icon: typeof IconPaperclipOutlineRegular;
    available(session: { sessionId: SessionId }): boolean;
    ui: { kind: "action"; run(session: { sessionId: SessionId }): void };
  }): () => void;
}

/** Resolve the session-scoped Conversation action face, failing loud. */
function scopedConversation(sessions: ISessions, id: SessionId): IConversation {
  const scoped = sessions.scope(id);
  if (scoped === undefined) throw new Error(`ui-conversation: session "${id}" resolved no scope`);
  const conversation = scoped.get("conversation");
  if (conversation === undefined) {
    throw new Error("ui-conversation: conversation service unavailable through the session scope");
  }
  return conversation;
}

/** Resolve package-internal attachment operations from the public service. */
function concreteConversation(ctx: Context): ConversationController {
  const conversation = ctx.get("conversation") as ConversationController | undefined;
  if (conversation === undefined)
    throw new Error("ui-conversation: conversation service unavailable");
  return conversation;
}

/**
 * Mount the Conversation core and target-neutral presentation.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context, config: Config = Config({})): void {
  const sessions = ctx.sessions;
  const slots = ctx.slots;
  // Schemastery's field default is materialized before Cordis calls apply.
  const maxConcurrentFileUploads = config.maxConcurrentFileUploads as number;
  const workspaceNavigation = ctx.get("uiWorkspace") as unknown as WorkspaceNavigation;
  const uiConversation = new UiConversation(ctx, sessions);

  ctx.effect(() => ctx.locale.registerLazy(NS, localeLoaders), "ui-conversation: dictionaries");
  const t = ctx.locale.bind(NS);
  const conversationStore = createConversationStore();
  const viewSetters = new Map<SessionId, (view: string) => void>();
  const registerFileIntake = createComposerFileIntake();
  const submissionPolicy = new ComposerSubmissionPolicy(
    ctx.configForms.get<ConversationSettings>(CONVERSATION_SETTINGS_NAMESPACE),
  );

  ctx.effect(() => () => {
    submissionPolicy.dispose();
  });

  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "composer-enter",
        order: 20,
        locale: NS,
        inject: (): EnterBehaviorRowInjected => ({
          hooks: { busyEnter: submissionPolicy.busyEnter },
          setBusyEnter: (behavior) => {
            submissionPolicy.setBusyEnter(behavior);
          },
        }),
      },
      EnterBehaviorRow,
    ),
  );

  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "composer-paste-markdown",
        order: 25,
        locale: NS,
        inject: (): PasteMarkdownRowInjected => ({
          hooks: { pasteMarkdownMode: submissionPolicy.pasteMarkdownMode },
          setPasteMarkdownMode: (mode) => {
            submissionPolicy.setPasteMarkdownMode(mode);
          },
        }),
      },
      PasteMarkdownRow,
    ),
  );

  const viewTabs = (): ViewTab[] => {
    const tabs: ViewTab[] = [];
    for (const entry of slots.entries("conversation.view")) {
      /* v8 ignore next -- list registration validates id at load. */
      if (entry.options.id === undefined) continue;
      if (
        !ctx.configForms.developerTools.enabled.getSnapshot() &&
        entry.options.id === TRAJECTORY_VIEW_ID
      )
        continue;
      tabs.push({
        id: entry.options.id,
        label: resolveSlotLabel(entry.options.label) ?? entry.options.id,
      });
    }
    return tabs;
  };
  const activateView = (sessionId: SessionId, preferred: string | null): void => {
    const active = resolveActiveView(viewTabs(), preferred);
    if (active !== undefined) uiConversation.binding(sessionId).activate(active.id);
  };
  const restoreView = (sessionId: SessionId): void => {
    activateView(sessionId, readConversationViewPreference(sessionId));
  };
  const conversationViews = createSnapshotStore<readonly ViewTab[]>(viewTabs());
  const bindings = new Set<SessionBinding>();
  const trackedBindings = new WeakSet<SessionBinding>();
  const trackBinding = (binding: SessionBinding): void => {
    if (trackedBindings.has(binding)) return;
    trackedBindings.add(binding);
    bindings.add(binding);
    binding.ctx.effect(
      () => () => {
        bindings.delete(binding);
      },
      "ui-conversation: active Provider binding",
    );
  };
  const refreshViews = (): void => {
    const current = conversationViews.getSnapshot();
    const next = viewTabs();
    const unchanged =
      current.length === next.length &&
      current.every((tab, index) => {
        const candidate = next.at(index);
        return candidate !== undefined && tab.id === candidate.id && tab.label === candidate.label;
      });
    if (!unchanged) conversationViews.set(next);
    for (const binding of bindings) {
      if (sessions.binding(binding.sessionId) === binding) restoreView(binding.sessionId);
    }
  };
  ctx.effect(() => {
    const disposeViews = slots.subscribe("conversation.view", refreshViews);
    const disposeLocale = ctx.locale.subscribe(refreshViews);
    const disposeDeveloperTools = ctx.configForms.developerTools.enabled.subscribe(refreshViews);
    return () => {
      disposeDeveloperTools();
      disposeLocale();
      disposeViews();
    };
  }, "ui-conversation: View selection");

  const readPasteMarkdownMode = () => submissionPolicy.pasteMarkdownMode.getSnapshot();
  const pendingDraft = new PendingDraftBuffer(readPasteMarkdownMode);
  ctx.effect(() => {
    const source = workspaceNavigation.creating;
    if (source !== undefined) pendingDraft.syncCreation(source.getSnapshot());
    const off = source?.subscribe(() => {
      pendingDraft.syncCreation(source.getSnapshot());
    });
    return () => {
      off?.();
      pendingDraft.dispose();
    };
  }, "ui-conversation: pending new-session draft");
  const inputHub = new InputHub(ctx, t, pendingDraft, readPasteMarkdownMode);
  ctx.provide("chatComposerRestore", {
    restoreRewoundPrompt: (sessionId, input) => {
      inputHub.restoreRewoundPrompt(sessionId, input);
    },
  });
  ctx.effect(
    () => () => {
      inputHub.dispose();
    },
    "ui-conversation: input hub",
  );

  const stop = (sessionId: SessionId): void => {
    const watch = inputHub.watchCancel(sessionId);
    scopedConversation(sessions, sessionId)
      .cancel()
      .then(
        () => {
          watch.confirmAccepted();
        },
        (_error: unknown) => {
          watch.abort();
          // Stop failure is published through Session promptError.
        },
      );
  };
  const stopShortcut = createSnapshotStore<readonly string[]>([]);
  const pendingResumes = createSnapshotStore<readonly { sessionId: string; turnId: string }[]>([]);
  ctx.inject(["shortcuts"], (scope) => {
    const fixedInputs: readonly ShortcutFixedCommand[] = [
      {
        id: "fixed.send" as ShortcutCommandId,
        label: () => t("input.send"),
        keys: ["Enter"],
        bindings: [{ code: "Enter", modifiers: [] }],
        group: "input",
      },
      {
        id: "fixed.newline" as ShortcutCommandId,
        label: () => t("shortcut.newline"),
        keys: scope.shortcuts.describeBinding({ code: "Enter", modifiers: ["shift"] }).keys,
        bindings: [{ code: "Enter", modifiers: ["shift"] }],
        group: "input",
      },
      {
        id: "fixed.complementary" as ShortcutCommandId,
        label: () => t("shortcut.complementary"),
        keys: scope.shortcuts.describeBinding({ code: "Enter", modifiers: ["primary"] }).keys,
        bindings: [
          { code: "Enter", modifiers: ["control"] },
          { code: "Enter", modifiers: ["meta"] },
        ],
        group: "input",
      },
      {
        id: "fixed.slash" as ShortcutCommandId,
        label: () => t("shortcut.slash"),
        keys: ["/"],
        bindings: [{ code: "Slash", modifiers: [] }],
        group: "input",
      },
      {
        id: "fixed.mention" as ShortcutCommandId,
        label: () => t("shortcut.mention"),
        keys: ["@"],
        bindings: [{ code: "Digit2", modifiers: ["shift"] }],
        group: "input",
      },
    ];
    for (const command of fixedInputs) {
      scope.effect(() => scope.shortcuts.registerFixed(command), `ui-conversation: ${command.id}`);
    }
    scope.effect(
      () =>
        installStopShortcut(
          scope.shortcuts,
          sessions,
          (binding) => uiConversation.binding(binding).openTurn,
          ctx.uiSession,
          stop,
        ),
      "ui-conversation: fixed stop input",
    );
    scope.effect(() => {
      const command: ShortcutFixedCommand = {
        id: "response.stop" as ShortcutCommandId,
        label: () => t("input.stop"),
        keys: ["Esc", "Esc"],
        bindings: [{ code: "Escape", modifiers: [] }],
        group: "input",
      };
      const dispose = scope.shortcuts.registerFixed(command);
      stopShortcut.set(command.keys);
      return () => {
        stopShortcut.set([]);
        dispose();
      };
    }, "ui-conversation: fixed stop reference");
    scope.effect(
      () =>
        installComposerFocusShortcut(scope.shortcuts, {
          label: () => t("shortcut.composerFocus"),
          unavailableReason: () => t("shortcut.composerFocusUnavailable"),
          sessions,
          focus: (sessionId) => {
            if (sessions.binding(sessionId) === undefined) return;
            inputHub.shell(sessionId).focus();
          },
          canFocusPendingDraft: () => pendingDraft.editor.getRootElement()?.isConnected === true,
          focusPendingDraft: () => {
            focusDraftEditor(pendingDraft.editor, () => {});
          },
        }),
      "ui-conversation: composer focus shortcut",
    );
  });

  const composerBlocks = new ComposerBlockRegistry();
  const workspacesService = ctx.get("workspaces") as
    | { readonly list: ObservableSnapshot<{ readonly archivedSessionIds: readonly SessionId[] }> }
    | undefined;
  const splitController = new SplitPaneController({
    sessions,
    openMainSession: (sessionId) => {
      workspaceNavigation.openSession(sessionId);
    },
    isArchived: (sessionId) =>
      workspacesService?.list.getSnapshot().archivedSessionIds.includes(sessionId) === true,
  });
  ctx.effect(() => {
    const reconcile = () => {
      splitController.reconcileSessions();
    };
    const disposeSessions = sessions.list.subscribe(reconcile);
    const disposeWorkspaces = workspacesService?.list.subscribe(reconcile);
    reconcile();
    return () => {
      disposeWorkspaces?.();
      disposeSessions();
      splitController.dispose();
    };
  }, "ui-conversation: split conversation panes");

  ctx.inject(["commandUi"], (scope) => {
    const commands = scope.get("commandUi") as FileCommandRegistry;
    scope.effect(
      () =>
        commands.register({
          name: "file",
          label: () => t("input.file"),
          icon: IconPaperclipOutlineRegular,
          available: (session) => inputHub.canPickFiles(session.sessionId),
          ui: {
            kind: "action",
            run: (session) => {
              inputHub.pickFiles(session.sessionId);
            },
          },
        }),
      "ui-conversation: File action",
    );
  });

  // Conversation assembly and input share the Session binding lifecycle. The
  // source roster is installed before any consuming Slot entry.
  ctx.uiSession.provide({
    hooks: ["conversation", "input"],
    props: ["inputActions"],
    resolve: (binding) => {
      trackBinding(binding);
      const shell = inputHub.shellFor(binding);
      const conversation = uiConversation.binding(binding);
      restoreView(binding.sessionId);
      return {
        hooks: {
          conversation: conversation.snapshot,
          input: shell.state,
        },
        props: { inputActions: shell.actions },
      };
    },
  });

  const registerConversationRoot = () =>
    slots.register(
      {
        name: "main.conversation",
        children: {
          "conversation.header": { kind: "single", scope: "session-maybe" },
          "conversation.header.notice": { kind: "list", scope: "session-maybe" },
          "conversation.overlay": { kind: "list", scope: "session-maybe" },
        },
      },
      ConversationRoot,
    );

  const registerConversationContent = () =>
    slots.registerFactory(
      {
        name: "conversation.content",
        scope: "session-maybe",
        locale: NS,
        children: {
          "conversation.session": { kind: "single", scope: "session" },
          "conversation.composer": { kind: "chain", scope: "session" },
          "conversation.composer.bar": { kind: "single", scope: "session-maybe" },
          "conversation.input.dock": { kind: "list", scope: "session" },
          "conversation.hero.workspace": { kind: "single", scope: "root" },
          "conversation.hero.agentPreset": { kind: "single", scope: "session-maybe" },
          "conversation.hero.recent": { kind: "single", scope: "root" },
        },
        slots: {
          views: { scope: "session" },
          widthControls: { scope: "root" },
        },
        inject: (sessionId: SessionId | undefined): ConversationInjected => ({
          referenceEditor:
            sessionId === undefined ? undefined : inputHub.keyboard(sessionId).editor,
          retrySessionCreation: () => {
            workspaceNavigation.retryCreating?.();
          },
          hooks: {
            composerBlock:
              sessionId === undefined ? ABSENT_BLOCK : composerBlocks.storeFor(sessionId),
            sessionCreation: workspaceNavigation.creating ?? ABSENT_CREATION,
          },
          selectWorkspace: (workspaceId) =>
            workspaceNavigation.openWorkspace(workspaceId, (nextId) => {
              if (sessionId !== undefined && nextId !== sessionId) {
                const from = inputHub.shell(sessionId);
                const draft = from.draftSnapshot;
                const attachmentIds = from.snapshot.attachmentIds;
                const next = inputHub.shell(nextId);
                if (attachmentIds.length === 0 || next.addAttachments(attachmentIds)) {
                  if (sessions.binding(nextId) === undefined) {
                    throw new Error(`ui-conversation: session "${nextId}" resolved no binding`);
                  }
                  concreteConversation(ctx).rebindDraftFiles(nextId, attachmentIds);
                  if (draft.text !== "") {
                    next.setDraft(draft);
                    from.setDraft("");
                  }
                  if (attachmentIds.length > 0) {
                    for (const id of attachmentIds) from.removeAttachment(id);
                  }
                }
              }
            }),
        }),
      },
      ConversationContent,
    );

  const registerConversationSession = () =>
    slots.register(
      {
        name: "conversation.session",
        children: {
          "conversation.view": { kind: "list", scope: "session" },
        },
        store: conversationStore,
        inject: (
          sessionId: SessionId,
          actions: BoundActions<typeof conversationStore>,
        ): ConversationSessionInjected => {
          viewSetters.set(sessionId, actions.setView);
          const openView = (view: string, focus: string): void => {
            if (!viewTabs().some((tab) => tab.id === view)) return;
            activateView(sessionId, view);
            actions.openView(view, focus);
          };
          const inspectionTarget = () =>
            uiConversation.views
              .entries()
              .find(
                (definition) =>
                  definition.toolCallFocus !== undefined &&
                  conversationViews.getSnapshot().some((view) => view.id === definition.target),
              );
          const inspectCall = (callId: string): void => {
            const target = inspectionTarget();
            if (target?.toolCallFocus !== undefined)
              openView(target.target, target.toolCallFocus(callId));
          };
          return {
            hooks: {
              conversationViews,
              inspectCall: {
                getSnapshot: () => (inspectionTarget() === undefined ? undefined : inspectCall),
                subscribe: (listener) => {
                  const disposeViews = conversationViews.subscribe(listener);
                  const disposeDefinitions = uiConversation.views.subscribe(listener);
                  return () => {
                    disposeViews();
                    disposeDefinitions();
                  };
                },
              },
            },
            bindDraftPersistence: (write) => inputHub.shell(sessionId).bindDraftPersistence(write),
            onRevealResponseAnnotation: (listener) => {
              const scope = sessions.scope(sessionId);
              return scope?.on("conversation/reveal-response-annotation", listener) ?? (() => {});
            },
            openView,
          };
        },
      },
      ConversationSession,
    );

  const registerHeader = () =>
    slots.register(
      {
        name: "conversation.header",
        locale: NS,
        children: {
          "conversation.header.leading": { kind: "single", scope: "root" },
          "conversation.header.navigation": { kind: "single", scope: "session-maybe" },
          "conversation.header.shortcuts": { kind: "single", scope: "session-maybe" },
          "conversation.header.trailing": { kind: "single", scope: "root" },
          "conversation.session.header": { kind: "single", scope: "session" },
        },
      },
      ConversationHeader,
    );

  const registerSessionHeader = () =>
    slots.register(
      {
        name: "conversation.session.header",
        locale: NS,
        children: {
          "conversation.session.header.lineage": { kind: "single", scope: "session" },
          "conversation.session.header.actions": { kind: "list", scope: "session" },
          "conversation.session.header.utilities": { kind: "list", scope: "session" },
          "conversation.session.header.corner": { kind: "single", scope: "session" },
        },
        store: conversationStore,
        inject: (
          sessionId: SessionId,
          actions: BoundActions<typeof conversationStore>,
        ): ConversationSessionHeaderInjected => ({
          hooks: { conversationViews },
          open: (id) => {
            workspaceNavigation.openSession(id);
          },
          selectView: (view) => {
            activateView(sessionId, view);
            actions.setView(view);
          },
        }),
      },
      ConversationSessionHeader,
    );

  /** Most folders one drop may ask the Host to locate. */
  const MAX_DROPPED_FOLDERS = 8;

  /**
   * Locate dropped folders on the Host and add them to the draft of the
   * Session they were dropped on, even if another Session is shown by then.
   * @returns the first problem to report, null when every folder landed, or
   *   undefined when the draft was sent or replaced meanwhile and the result was dropped.
   */
  const resolveDroppedFolders = async (
    sessionId: SessionId,
    lookups: readonly {
      file: File;
      entry: FileSystemDirectoryEntry;
      shellPath: Promise<string> | undefined;
    }[],
    resolution: NonNullable<Context["droppedFolderResolution"]>,
  ): Promise<string | null | undefined> => {
    const origin = inputHub.shell(sessionId);
    const generation = origin.draftGeneration;
    // One lookup at a time: each may start a Host index query and directory reads.
    const outcomes: (
      | { name: string; result: Awaited<ReturnType<typeof resolution.resolve>> }
      | { name: string; failure: string }
    )[] = [];
    for (const { file, entry, shellPath } of lookups) {
      try {
        const folder = await describeDroppedFolder(entry, file);
        const path = (await shellPath?.catch(() => "")) ?? "";
        outcomes.push({
          name: entry.name,
          result: await resolution.resolve(sessionId, path === "" ? folder : { ...folder, path }),
        });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        outcomes.push({ name: entry.name, failure: message });
      }
    }
    // The draft this drop belonged to was sent, replaced, or released meanwhile.
    if (
      origin.isDisposed ||
      origin.draftGeneration !== generation ||
      sessions.binding(sessionId) === undefined ||
      inputHub.shell(sessionId) !== origin
    )
      return undefined;
    const cwd = sessions.list.getSnapshot().byId[sessionId]?.cwd;
    const inserts: ReferenceInsert[] = [];
    let problem: string | null = null;
    for (const outcome of outcomes) {
      const { name } = outcome;
      let message: string | null;
      if ("failure" in outcome) {
        message = t("attachment.folderLookupFailed", { name, message: outcome.failure });
      } else if (outcome.result.status === "resolved") {
        const insert = hostPathReferenceInsert(outcome.result.path, "folder", cwd);
        if (insert !== undefined) inserts.push(insert);
        message = insert === undefined ? t("attachment.pathUnsupported") : null;
      } else if (outcome.result.status === "ambiguous") {
        message = t("attachment.folderAmbiguous", { name });
      } else if (outcome.result.status === "unsupported") {
        message = t("attachment.folderRemote");
      } else {
        message = t("attachment.folderNotFound", { name });
      }
      problem ??= message;
    }
    if (inserts.length === 0) return problem;
    if (
      origin.snapshot.phase === "adjudicating" ||
      origin.snapshot.phase === "submitting" ||
      !origin.addFiles(inserts, [])
    )
      return t("attachment.dropBlocked");
    return problem;
  };

  const registerComposerBar = () =>
    slots.register(
      {
        name: "conversation.composer.bar",
        locale: NS,
        children: {
          "conversation.input.attachments": { kind: "single", scope: "session-maybe" },
          "conversation.input.overlay": { kind: "list", scope: "session" },
          "conversation.input.notice": { kind: "list", scope: "session" },
          "conversation.input.permission": { kind: "single", scope: "session" },
          "conversation.input.left": { kind: "list", scope: "session" },
          "conversation.input.suggestion": { kind: "single", scope: "session" },
          "conversation.input.plan": { kind: "single", scope: "session" },
          "conversation.input.right": { kind: "list", scope: "session" },
          "conversation.input.model": { kind: "single", scope: "session" },
          "conversation.input.activity": { kind: "single", scope: "session" },
          "conversation.input.emptyAction": { kind: "single", scope: "session" },
          "conversation.composer.dock": { kind: "list", scope: "session" },
          "conversation.hero.dock": { kind: "list", scope: "session" },
        },
        inject: (sessionId: SessionId | undefined): ComposerBarInjected => {
          if (sessionId === undefined) {
            return {
              keyboard: undefined,
              pendingDraft: {
                editor: pendingDraft.editor,
                paste: (text) => {
                  pendingDraft.paste(text);
                },
              },
              registerFileIntake,
              addFiles: undefined,
              removeAttachment: undefined,
              replaceAttachment: undefined,
              resolveDraftAttachments: undefined,
              retryFileUpload: undefined,
              revealResponseAnnotation: undefined,
              toggleCommandMenu: undefined,
              stop: undefined,
              hooks: {
                pendingDraftText: pendingDraft.text,
                pendingResumes,
                stopShortcut,
                busyEnter: submissionPolicy.busyEnter,
                fileUploads: ABSENT_FILE_UPLOADS,
                notices: ABSENT_NOTICES,
                lexicon: ABSENT_LEXICON,
                menuLauncher: ABSENT_MENU_LAUNCHER,
              },
            };
          }
          const conversation = concreteConversation(ctx);
          const shell = inputHub.shell(sessionId);
          const inputTriggers = inputHub.inputTriggers(sessionId);
          const bridge = hostPathBridge();
          const resume = ctx.get("interruptedTurnResume");
          return {
            ...(resume && {
              resumeInterruptedTurn: async (turnId: string) => {
                const pending = pendingResumes.getSnapshot();
                if (
                  pending.some((entry) => entry.sessionId === sessionId && entry.turnId === turnId)
                )
                  return;
                const entry = { sessionId, turnId };
                pendingResumes.set([...pending, entry]);
                try {
                  await resume.resume(sessionId, turnId);
                } finally {
                  pendingResumes.set(pendingResumes.getSnapshot().filter((item) => item !== entry));
                }
              },
            }),
            keyboard: shell,
            pendingDraft: undefined,
            registerFileIntake,
            addFiles: (files, directories = new Map()) => {
              if (sessions.binding(sessionId) === undefined) return t("file.sessionUnavailable");
              if (
                shell.snapshot.phase === "adjudicating" ||
                shell.snapshot.phase === "submitting"
              ) {
                return t("attachment.dropBlocked");
              }
              const uploads: File[] = [];
              const references: ReferenceInsert[] = [];
              const lookups: {
                file: File;
                entry: FileSystemDirectoryEntry;
                shellPath: Promise<string> | undefined;
              }[] = [];
              const cwd = sessions.list.getSnapshot().byId[sessionId]?.cwd;
              const resolution = ctx.get("droppedFolderResolution");
              let tooMany = false;
              for (const file of files) {
                const directory = directories.has(file);
                const path = bridge?.pathFor(file) ?? "";
                if (directory && path === "") {
                  // Extra folders are refused, but the rest of the batch still lands.
                  if (lookups.length >= MAX_DROPPED_FOLDERS) {
                    tooMany = true;
                    continue;
                  }
                  const entry = directories.get(file);
                  if (resolution === undefined || entry === undefined)
                    return t(
                      bridge === undefined
                        ? "attachment.directoryDesktopOnly"
                        : "attachment.pathUnavailable",
                    );
                  // Ask now: the native drop hook's answer is tied to this drop event.
                  lookups.push({ file, entry, shellPath: bridge?.folderPath?.(file) });
                  continue;
                }
                if (path === "" || (!directory && isImageMediaType(file.type))) {
                  uploads.push(file);
                  continue;
                }
                const insert = hostPathReferenceInsert(path, directory ? "folder" : "file", cwd);
                if (insert === undefined) return t("attachment.pathUnsupported");
                references.push(insert);
              }
              if (uploads.length > 0 || references.length > 0) {
                try {
                  const drafts = conversation.createDrafts(sessionId, uploads);
                  if (
                    !shell.addFiles(
                      references,
                      drafts.map((draft) => draft.id),
                    )
                  ) {
                    conversation.releaseDraftAttachments(drafts);
                    return t("attachment.dropBlocked");
                  }
                } catch (error: unknown) {
                  return error instanceof Error ? error.message : String(error);
                }
              }
              const limitNotice = tooMany
                ? t("attachment.folderTooMany", { count: MAX_DROPPED_FOLDERS })
                : null;
              if (lookups.length === 0 || resolution === undefined) return limitNotice;
              return resolveDroppedFolders(sessionId, lookups, resolution).then((problem) =>
                problem === undefined ? undefined : (problem ?? limitNotice),
              );
            },
            removeAttachment: (id) => {
              if (shell.removeAttachment(id)) conversation.releaseDraftAttachment(id);
            },
            replaceAttachment: async (oldId, file, limits) => {
              if (sessions.binding(sessionId) === undefined) return t("file.sessionUnavailable");
              if (!shell.beginAttachmentReplacement(oldId)) return t("attachment.dropBlocked");
              let replacementDraft: ComposerAttachment | undefined;
              try {
                let uploadSessionId = sessionId;
                let staged = await conversation.stageAndUploadReplacement(uploadSessionId, file);
                let owner = inputHub.resolveAttachmentReplacementTarget(sessionId, shell, oldId);
                if (owner.sessionId !== uploadSessionId) {
                  if (staged.ok) conversation.releaseDraftAttachments([staged.draft]);
                  if (
                    sessions.binding(owner.sessionId) === undefined ||
                    owner.shell === undefined ||
                    owner.shell.isDisposed ||
                    !owner.shell.snapshot.attachmentIds.includes(oldId) ||
                    owner.shell.snapshot.replacingAttachmentIds?.includes(oldId) !== true
                  ) {
                    return t("attachment.dropBlocked");
                  }
                  uploadSessionId = owner.sessionId;
                  staged = await conversation.stageAndUploadReplacement(uploadSessionId, file);
                  owner = inputHub.resolveAttachmentReplacementTarget(sessionId, shell, oldId);
                }
                const targetShell = owner.shell;
                if (!staged.ok) {
                  const message = staged.message ?? t("attachment.dropBlocked");
                  targetShell?.finishAttachmentReplacement(oldId, null, message);
                  return message;
                }
                replacementDraft = staged.draft;
                if (targetShell === undefined || sessions.binding(owner.sessionId) === undefined) {
                  const message = t("attachment.dropBlocked");
                  targetShell?.finishAttachmentReplacement(oldId, null, message);
                  conversation.releaseDraftAttachments([replacementDraft]);
                  return message;
                }
                if (replacementDraft.kind === "image") {
                  // Re-validate image count and total bytes against the latest draft right before
                  // atomic commit so concurrent additions while uploading cannot exceed the cap.
                  const latestAttachments = conversation.resolveDraftAttachments(
                    targetShell.snapshot.attachmentIds,
                  );
                  const remainingImages = latestAttachments.filter(
                    (attachment) => attachment.kind === "image" && attachment.id !== oldId,
                  );
                  const maxMessageBytes = limits?.maxMessageImageBytes ?? 50 * 1024 * 1024;
                  if (
                    limits !== undefined &&
                    remainingImages.length + 1 > limits.maxImagesPerMessage
                  ) {
                    const message = t("image.tooMany", { count: limits.maxImagesPerMessage });
                    targetShell.finishAttachmentReplacement(oldId, null, message);
                    conversation.releaseDraftAttachments([replacementDraft]);
                    return message;
                  }
                  const totalBytes =
                    remainingImages.reduce((sum, attachment) => sum + attachment.file.size, 0) +
                    replacementDraft.file.size;
                  if (totalBytes > maxMessageBytes) {
                    const message = t("image.totalTooLarge", {
                      size: imageSizeText(maxMessageBytes),
                    });
                    targetShell.finishAttachmentReplacement(oldId, null, message);
                    conversation.releaseDraftAttachments([replacementDraft]);
                    return message;
                  }
                }
                if (!targetShell.finishAttachmentReplacement(oldId, replacementDraft.id)) {
                  const message = t("attachment.dropBlocked");
                  targetShell.finishAttachmentReplacement(oldId, null, message);
                  conversation.releaseDraftAttachments([replacementDraft]);
                  return message;
                }
                conversation.releaseDraftAttachment(oldId);
                return null;
              } catch (error: unknown) {
                const message = error instanceof Error ? error.message : String(error);
                const latestOwner = inputHub.resolveAttachmentReplacementTarget(
                  sessionId,
                  shell,
                  oldId,
                );
                latestOwner.shell?.finishAttachmentReplacement(oldId, null, message);
                if (replacementDraft !== undefined) {
                  conversation.releaseDraftAttachments([replacementDraft]);
                }
                return message;
              } finally {
                inputHub.clearAttachmentReplacementTarget(oldId);
              }
            },
            resolveDraftAttachments: (ids) => conversation.resolveDraftAttachments(ids),
            retryFileUpload: (id) => {
              if (sessions.binding(sessionId) !== undefined)
                conversation.retryFileUpload(sessionId, id);
            },
            revealResponseAnnotation: (id) => {
              const scope = sessions.scope(sessionId);
              scope?.emit(scope, "conversation/reveal-response-annotation", id);
            },
            toggleCommandMenu:
              inputTriggers === undefined
                ? undefined
                : (selection) => {
                    shell.dismissPopup();
                    const snapshot = shell.snapshot;
                    inputTriggers.toggleSource("command", {
                      trigger: "/",
                      query: "",
                      quoted: false,
                      position:
                        snapshot.draft.slice(0, selection.start).trim() === ""
                          ? "leading"
                          : "inline",
                      span: { ...selection, draftRev: snapshot.draftRev },
                    });
                  },
            stop: () => {
              stop(sessionId);
            },
            hooks: {
              pendingDraftText: ABSENT_PENDING_DRAFT_TEXT,
              pendingResumes,
              stopShortcut,
              busyEnter: submissionPolicy.busyEnter,
              fileUploads: conversation.fileUploads,
              notices: shell.notices,
              lexicon: shell.lexicon,
              menuLauncher: inputTriggers?.launcher ?? ABSENT_MENU_LAUNCHER,
            },
          };
        },
      },
      InputBar,
    );

  ctx.inject(["conversation"], (scope) =>
    scope.slots.inject("main", function* () {
      yield slots.register(
        {
          name: "main",
          key: "conversation",
          locale: NS,
          children: { "main.conversation": { kind: "single", scope: "session-maybe" } },
          inject: (): ConversationPanelInjected => ({
            hooks: { splitWorkspace: splitController.snapshot },
            splitActions: {
              focusPane: (paneId) => {
                splitController.focusPane(paneId);
              },
              openInSplit: (params) => {
                splitController.openInSplit(params);
              },
              closePane: (paneId) => {
                splitController.closePane(paneId);
              },
              resizeAdjacent: (leftIndex, deltaPx, containerWidth, visiblePaneIds) => {
                splitController.resizeAdjacent(leftIndex, deltaPx, containerWidth, visiblePaneIds);
              },
              equalizeWeights: () => {
                splitController.equalizeWeights();
              },
              setMaxPanes: (maxPanes) => {
                splitController.setMaxPanes(maxPanes);
              },
              mountReference: splitController.mountReference,
              isReferenceAlive: splitController.isReferenceAlive,
            },
          }),
        },
        ConversationPanel,
      );
      yield registerConversationRoot();
      yield registerConversationContent();
      yield registerConversationSession();
      yield registerHeader();
      yield registerSessionHeader();
      yield registerComposerBar();
    }),
  );

  ctx.plugin(ConversationController, {
    input: inputHub,
    blocks: composerBlocks,
    maxConcurrentFileUploads,
    openSessionInSplit: (sessionId, side) => {
      splitController.openSessionSideBySide(sessionId, side);
    },
    splitMaxPanes: splitController.maxPanesSnapshot,
    splitWorkspace: splitController.visibleWorkspaceSnapshot,
    focusSplitSession: (sessionId) => {
      splitController.focusSession(sessionId);
    },
    activateChatView: (sessionId) => {
      const active = resolveActiveView(viewTabs(), "chat");
      if (active === undefined) return;
      activateView(sessionId, active.id);
      const setView = viewSetters.get(sessionId);
      if (setView !== undefined) setView(active.id);
      else writeConversationViewPreference(sessionId, active.id);
    },
    handoffDraft: (sourceId, targetId, options) => {
      const canReplaceSplit =
        splitController.hasSplitSession(sourceId) &&
        (sessions.binding(targetId) !== undefined ||
          sessions.list.getSnapshot().byId[targetId] !== undefined ||
          sessions.syncSummary?.(targetId) === true);
      const targetHold =
        canReplaceSplit && sessions.binding(targetId) === undefined
          ? sessions.retain(targetId, { source: "controllerOperation" })
          : undefined;
      try {
        const onDeferredComplete =
          canReplaceSplit || options?.onDeferredComplete !== undefined
            ? () => {
                if (splitController.hasSplitSession(sourceId)) {
                  splitController.replaceSession(sourceId, targetId);
                }
                options?.onDeferredComplete?.();
              }
            : undefined;
        const handedOff = inputHub.handoffDraft(
          sourceId,
          targetId,
          onDeferredComplete === undefined ? undefined : { onDeferredComplete },
        );
        if (handedOff && canReplaceSplit) {
          splitController.replaceSession(sourceId, targetId);
        }
        return handedOff;
      } finally {
        targetHold?.release();
      }
    },
  });
  ctx.plugin(todoDockEntry);
  ctx.plugin(queueDockEntry, inputHub);
}
