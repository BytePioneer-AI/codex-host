/** Lightweight store bridging `window` events and the lazy `RemoteWorkspaceDialog` overlay. */
import type { DirectoryListing } from "@deepseek-ai/dsh-api-remotes/client";
import type { IWorkspaces, WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { CreateWorkspaceOpenOptions } from "./create-workspace-model.ts";

export interface RemoteWorkspaceDialogState {
  readonly open: boolean;
  readonly initialHostId?: string;
  readonly preferRemote?: boolean;
  readonly sectionId?: string;
  readonly openToken: number;
}

/** Lightweight store bridging `window` events and the `shell.overlay` dialog occupant. */
export class RemoteWorkspaceDialogController {
  private state: RemoteWorkspaceDialogState = { open: false, openToken: 0 };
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
      ...(options.hostId === undefined ? {} : { initialHostId: options.hostId }),
      ...(options.preferRemote === undefined ? {} : { preferRemote: options.preferRemote }),
      ...(options.sectionId === undefined ? {} : { sectionId: options.sectionId }),
      openToken: this.state.openToken + 1,
    };
    this.emit();
  }

  close(): void {
    if (!this.state.open) return;
    this.state = { open: false, openToken: this.state.openToken };
    this.emit();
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
