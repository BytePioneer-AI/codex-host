import type {
  CodexInstallationState,
  CodexStatusResult,
  CodexhostError,
  HarnessAuthParams,
  HarnessAuthStatus,
  HarnessEnablementGetResult,
  HarnessEnablementSetResult,
  HarnessInstallationState,
  HarnessLaunchSettings,
  HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";

import type { ExternalRendererAgent, RendererAgentAvailability } from "../agent-selection-state.js";
import type { RendererAdapterStatus } from "../versioned-renderer-adapter.js";
import type { CliInstallationCache } from "./cli-installation-cache.js";

export interface RendererConnectionAgentSnapshot {
  readonly agent: ExternalRendererAgent;
  readonly plugin?: HarnessPluginDescriptor;
  readonly availability: RendererAgentAvailability;
  readonly error: CodexhostError | null;
  readonly webUiAvailable?: true;
}

export interface RendererConnectionCodexSnapshot {
  readonly availability: RendererAgentAvailability;
  readonly status: CodexStatusResult | null;
  readonly error: CodexhostError | null;
  readonly legacyFallback?: boolean;
}

export interface RendererConnectionHostSnapshot {
  readonly hostId: string;
  readonly active: boolean;
  readonly codex?: RendererConnectionCodexSnapshot;
  readonly agents: readonly RendererConnectionAgentSnapshot[];
  readonly directoryError?: string;
  readonly directoryUnsupported?: boolean;
  readonly enablement?: HarnessEnablementGetResult;
}

export interface RendererConnectionSnapshot {
  readonly adapter: RendererAdapterStatus;
  readonly hosts: readonly RendererConnectionHostSnapshot[];
}

export interface RendererConnectionDiagnostics {
  snapshot(): RendererConnectionSnapshot;
  /** With a Host, wait for existing diagnostics and start a fresh post-mutation inspection. */
  refresh(
    hostId?: string,
    credentialAccess?: "retry",
    agentId?: ExternalRendererAgent,
  ): Promise<void>;
  refreshHarness?(
    hostId: string,
    agent: ExternalRendererAgent,
    credentialAccess?: "retry",
  ): Promise<void>;
  setHarnessEnabled?(
    hostId: string,
    agent: ExternalRendererAgent,
    enabled: boolean,
  ): Promise<HarnessEnablementSetResult | undefined>;
  openWebUi?(hostId: string, agent: ExternalRendererAgent): Promise<void>;
  installation?(
    hostId: string,
    agent: ExternalRendererAgent,
    action: "check" | "update" | "install",
    confirmedVersion?: string,
  ): Promise<HarnessInstallationState>;
  refreshCodex?(hostId: string): Promise<void>;
  codexInstallation?(
    hostId: string,
    action: "check" | "install" | "update",
    confirmedVersion?: string,
  ): Promise<CodexInstallationState>;
  readonly installationCache?: CliInstallationCache | undefined;
  harnessAuth?(hostId: string, params: HarnessAuthParams): Promise<HarnessAuthStatus>;
  getLaunchSettings?(hostId: string, agent: ExternalRendererAgent): Promise<HarnessLaunchSettings>;
  setLaunchSettings?(
    hostId: string,
    agent: ExternalRendererAgent,
    path: string | null,
  ): Promise<HarnessLaunchSettings>;
  subscribe(listener: () => void): () => void;
}
