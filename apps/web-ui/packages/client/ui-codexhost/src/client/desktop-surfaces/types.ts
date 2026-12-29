/** Clean host-agnostic adapter contract for mounting React surfaces inside Codex Desktop. */
import type {
  AgentRole,
  HarnessPluginDescriptor,
  ThreadHandoffParams,
  ThreadHandoffResult,
} from "@codexhost/shared-contracts";
import type { ExtensionsHostAdapter } from "../extensions-host-adapter.ts";
import type { DesktopConnectDevicesBridge } from "../connect-devices-host-adapter.ts";
import type { SessionImportHostAdapter } from "../session-import-host-adapter.ts";

export type DesktopSurfaceKind = "groups" | "roles" | "group-modal";
export type DesktopSettingsSurfaceKind = "extensions" | "mobile-web" | "session-import";

export interface DesktopThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
  readonly updatedAt: number;
  readonly running: boolean;
  readonly parentThreadId?: string | undefined;
  readonly pendingInteractionKind?: "approval" | "plan-review" | "question" | undefined;
  readonly failed?: boolean | undefined;
  /** Harness that owns a delegated child Thread; `"codex"` for native Codex Threads. */
  readonly harnessId?: string | undefined;
}

export interface DesktopHarnessIcon {
  readonly id: string;
  readonly iconDataUrl?: string | undefined;
  readonly iconStyle?: HarnessPluginDescriptor["iconStyle"] | undefined;
}

export interface DesktopHarnessOption {
  readonly id: string;
  readonly name: string;
  readonly installed?: boolean | undefined;
  readonly iconDataUrl?: string | undefined;
  readonly iconStyle?: HarnessPluginDescriptor["iconStyle"] | undefined;
  readonly models?:
    | readonly {
        readonly id: string;
        readonly label: string;
        readonly description?: string | undefined;
        readonly isDefault?: boolean | undefined;
        readonly supportsThinking?: boolean | undefined;
        readonly thinkingOptions?:
          | readonly {
              readonly id: string;
              readonly label: string;
              readonly isDefault?: boolean | undefined;
            }[]
          | undefined;
        /** Selection keys of the speed variants this Model advertises. */
        readonly fastModel?: string | undefined;
        readonly ultrafastModel?: string | undefined;
        readonly deferredThinkingValidation?: true | undefined;
      }[]
    | undefined;
}

export interface DesktopGroupReturnTarget {
  readonly roomId: string;
  readonly title: string;
  readonly threadId: string;
}

export interface DesktopHarnessCatalogListener {
  onRequest(request: Promise<readonly DesktopHarnessOption[]>): void;
  onProgress(
    request: Promise<readonly DesktopHarnessOption[]>,
    items: readonly DesktopHarnessOption[],
  ): void;
  onReset(): void;
}

export interface DesktopSurfacesAdapter {
  readonly locale: string;
  readonly colorScheme: "light" | "dark";
  readonly showGroupsInSidebar?: boolean | undefined;
  subscribeLocale(listener: (locale: string) => void): () => void;
  subscribeColorScheme(listener: (scheme: "light" | "dark") => void): () => void;
  subscribeShowGroupsInSidebar?(listener: (visible: boolean) => void): () => void;
  setShowGroupsInSidebar?(visible: boolean): Promise<void>;
  /** Native sidebar Thread rows the mounted Group Chats section lists under their group. */
  setGroupMemberProjectExclusions?(threadIds: readonly string[]): void;
  getActiveThreadId?(): string | null;
  subscribeActiveThread?(listener: () => void): () => void;
  rpc<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  subscribeGroupsChanged(listener: (event: { roomId?: string }) => void): () => void;
  subscribeRolesChanged?(listener: () => void): () => void;
  subscribeThreadTreeChanged?(listener: () => void): () => void;
  listThreads(): Promise<readonly DesktopThreadSummary[]>;
  getHarnessIcons?(): readonly DesktopHarnessIcon[];
  subscribeHarnessIcons?(listener: () => void): () => void;
  subscribeHarnessCatalog(listener: DesktopHarnessCatalogListener): () => void;
  getWorkspaceRoots(): readonly string[];
  openNativeThread(threadId: string, returnTarget?: DesktopGroupReturnTarget): Promise<void>;
  openRoleDraft(role: AgentRole): Promise<void>;
  handoffThread?(input: ThreadHandoffParams): Promise<ThreadHandoffResult>;
  onOpenGroup?(roomId: string): void;
  onOpenGroupModal?(): void;
  onRolesUpdated?(): void;
  onClose?(): void;
  /** Opens the CodexHost settings shell; present only where the host provides one. */
  onOpenSettings?(): void;
}

export interface DesktopSurfaceHandle {
  openRoom?(roomId: string): void;
  setActive?(active: boolean): void;
  unmount(): void;
}

export interface DesktopSettingsSurfaceHandle {
  hasOpenOverlay(): boolean;
  unmount(): void;
}

export interface DesktopExtensionsSurfaceAdapter {
  readonly locale: string;
  readonly colorScheme: "light" | "dark";
  subscribeLocale(listener: (locale: string) => void): () => void;
  subscribeColorScheme(listener: (scheme: "light" | "dark") => void): () => void;
  readonly extensions: ExtensionsHostAdapter;
}

export interface DesktopMobileWebSurfaceAdapter {
  readonly locale: string;
  readonly colorScheme: "light" | "dark";
  subscribeLocale(listener: (locale: string) => void): () => void;
  subscribeColorScheme(listener: (scheme: "light" | "dark") => void): () => void;
  readonly connectDevices: DesktopConnectDevicesBridge;
}

export interface DesktopSessionImportSurfaceAdapter {
  readonly locale: string;
  readonly colorScheme: "light" | "dark";
  subscribeLocale(listener: (locale: string) => void): () => void;
  subscribeColorScheme(listener: (scheme: "light" | "dark") => void): () => void;
  readonly sessionImport: SessionImportHostAdapter;
}

export interface DesktopSettingsSurfaceAdapterMap {
  readonly extensions: DesktopExtensionsSurfaceAdapter;
  readonly "mobile-web": DesktopMobileWebSurfaceAdapter;
  readonly "session-import": DesktopSessionImportSurfaceAdapter;
}

export interface DesktopSurfacesRuntime {
  mount(
    kind: DesktopSurfaceKind,
    shadowRoot: ShadowRoot,
    adapter: DesktopSurfacesAdapter,
    options?: { readonly initialRoomId?: string | undefined },
  ): DesktopSurfaceHandle;
  mountGroupsSidebar(
    shadowRoot: ShadowRoot,
    adapter: DesktopSurfacesAdapter,
    options?: { readonly isGroupMainActive?: () => boolean },
  ): DesktopSurfaceHandle;
  mountSettingsSurface?<K extends DesktopSettingsSurfaceKind>(
    kind: K,
    shadowRoot: ShadowRoot,
    adapter: DesktopSettingsSurfaceAdapterMap[K],
  ): DesktopSettingsSurfaceHandle;
  resolveRoleAvatarUrl?(avatar: string): string;
}
