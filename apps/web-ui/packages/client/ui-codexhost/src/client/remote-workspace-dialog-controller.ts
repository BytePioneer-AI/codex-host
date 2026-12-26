/** Lightweight store bridging `window` events and the lazy `RemoteWorkspaceDialog` overlay. */
import { remotePeerWorkspaceId } from "@codexhost/shared-contracts/remote-peers";
import type { DirectoryListing } from "@deepseek-ai/dsh-api-remotes/client";
import type { IWorkspaces, WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { CreateWorkspaceOpenOptions } from "./create-workspace-model.ts";
import {
  OPEN_ADD_REMOTE_WORKSPACE_EVENT,
  OPEN_WORKSPACE_SETTINGS_EVENT,
  type OpenAddRemoteWorkspaceDetail,
  type OpenWorkspaceSettingsDetail,
} from "./remote-peers-events.ts";

export interface EditWorkspaceOpenOptions {
  readonly workspaceId: WorkspaceId;
  readonly title?: string;
  readonly rootPaths?: readonly string[];
}

export interface RemoteWorkspaceDialogState {
  readonly open: boolean;
  readonly mode: "create" | "edit";
  readonly initialHostId?: string;
  readonly preferRemote?: boolean;
  readonly sectionId?: string;
  readonly workspaceId?: WorkspaceId;
  readonly initialTitle?: string;
  readonly initialRootPaths?: readonly string[];
  readonly openToken: number;
}

/** Lightweight store bridging `window` events and the `shell.overlay` dialog occupant. */
export class RemoteWorkspaceDialogController {
  private state: RemoteWorkspaceDialogState = { open: false, mode: "create", openToken: 0 };
  private returnFocusTo?: HTMLElement | undefined;
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): RemoteWorkspaceDialogState => this.state;

  open(input?: string | CreateWorkspaceOpenOptions): void {
    const options: CreateWorkspaceOpenOptions =
      typeof input === "string" ? { hostId: input } : (input ?? {});
    this.state = {
      open: true,
      mode: "create",
      ...(options.hostId === undefined ? {} : { initialHostId: options.hostId }),
      ...(options.preferRemote === undefined ? {} : { preferRemote: options.preferRemote }),
      ...(options.sectionId === undefined ? {} : { sectionId: options.sectionId }),
      openToken: this.state.openToken + 1,
    };
    this.emit();
  }

  openSettings(options: EditWorkspaceOpenOptions): void {
    this.state = {
      open: true,
      mode: "edit",
      workspaceId: options.workspaceId,
      ...(options.title === undefined ? {} : { initialTitle: options.title }),
      ...(options.rootPaths === undefined ? {} : { initialRootPaths: options.rootPaths }),
      openToken: this.state.openToken + 1,
    };
    this.emit();
  }

  close(): void {
    if (!this.state.open) return;
    this.state = { open: false, mode: "create", openToken: this.state.openToken };
    this.emit();
    const focus = this.returnFocusTo;
    this.returnFocusTo = undefined;
    if (focus)
      requestAnimationFrame(() => {
        if (focus.isConnected) focus.focus();
      });
  }

  /** Subscribe to cross-package create and edit workspace window events. */
  bindWindowEvents(): () => void {
    const onOpenCreate = (event: Event): void => {
      event.preventDefault();
      const detail = (event as CustomEvent<OpenAddRemoteWorkspaceDetail | undefined>).detail;
      this.open({
        ...(detail?.hostId === undefined ? {} : { hostId: detail.hostId }),
        ...(detail?.preferRemote === undefined ? {} : { preferRemote: detail.preferRemote }),
        ...(detail?.sectionId === undefined ? {} : { sectionId: detail.sectionId }),
      });
    };
    const onOpenSettings = (event: Event): void => {
      const detail = (event as CustomEvent<OpenWorkspaceSettingsDetail | undefined>).detail;
      if (!detail?.workspaceId) return;
      event.preventDefault();
      this.returnFocusTo = detail.returnFocusTo;
      this.openSettings({
        workspaceId: detail.workspaceId as WorkspaceId,
        ...(detail.title === undefined ? {} : { title: detail.title }),
        ...(detail.rootPaths === undefined ? {} : { rootPaths: detail.rootPaths }),
      });
    };
    window.addEventListener(OPEN_ADD_REMOTE_WORKSPACE_EVENT, onOpenCreate);
    window.addEventListener(OPEN_WORKSPACE_SETTINGS_EVENT, onOpenSettings);
    return () => {
      window.removeEventListener(OPEN_ADD_REMOTE_WORKSPACE_EVENT, onOpenCreate);
      window.removeEventListener(OPEN_WORKSPACE_SETTINGS_EVENT, onOpenSettings);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export interface RemoteWorkspaceDialogFace {
  readonly controller: RemoteWorkspaceDialogController;
  readonly workspaces: Pick<IWorkspaces, "list" | "create" | "rename" | "moveWorkspaceToSection">;
  readonly listLocalDirectory?: (path?: string, signal?: AbortSignal) => Promise<DirectoryListing>;
  readonly createLocalDirectory?: (path: string, name: string) => Promise<string>;
  readonly startLocalSession?: (workspaceId: WorkspaceId) => void;
  /** Open a no-project draft on a remote peer; its first send lets the peer allocate a directory. */
  readonly startRemoteProjectlessSession?: (hostId: string) => Promise<void>;
}

/** Build the dialog's injected face from the client context. */
export function createRemoteWorkspaceDialogFace<TSessionId>(
  controller: RemoteWorkspaceDialogController,
  deps: {
    readonly workspaces: RemoteWorkspaceDialogFace["workspaces"];
    readonly uiWorkspace: {
      readonly listDirectory?: (path?: string, signal?: AbortSignal) => Promise<DirectoryListing>;
      readonly createDirectory?: (path: string, name: string) => Promise<string>;
      readonly startSession: (workspaceId: WorkspaceId) => void;
      readonly openSession: (sessionId: TSessionId) => void;
    };
    readonly sessions: {
      readonly create: (input: { workspaceId: WorkspaceId }) => Promise<TSessionId>;
    };
  },
): RemoteWorkspaceDialogFace {
  const { uiWorkspace, workspaces, sessions } = deps;
  const listLocalDirectory =
    typeof uiWorkspace.listDirectory === "function"
      ? uiWorkspace.listDirectory.bind(uiWorkspace)
      : undefined;
  const createLocalDirectory =
    typeof uiWorkspace.createDirectory === "function"
      ? uiWorkspace.createDirectory.bind(uiWorkspace)
      : undefined;
  return {
    controller,
    workspaces,
    ...(listLocalDirectory ? { listLocalDirectory } : {}),
    ...(createLocalDirectory ? { createLocalDirectory } : {}),
    startLocalSession: (workspaceId) => uiWorkspace.startSession(workspaceId),
    startRemoteProjectlessSession: async (hostId) => {
      // The host's ungrouped workspace may not be listed yet, so open the draft by its ID.
      const sessionId = await sessions.create({
        workspaceId: remotePeerWorkspaceId(hostId, null) as WorkspaceId,
      });
      uiWorkspace.openSession(sessionId);
    },
  };
}
