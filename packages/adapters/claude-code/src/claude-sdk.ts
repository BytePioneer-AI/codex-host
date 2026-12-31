import os from "node:os";
import path from "node:path";

import type * as ClaudeAgentSdk from "@anthropic-ai/claude-agent-sdk";
import type { HostUsageRequest, OpenSessionInput } from "@codexhost/harness-adapter";
import type {
  HarnessModelCatalog,
  HarnessModelRef,
  HarnessPermissionModeId,
  HarnessThinkingOptionId,
  NativeSessionRef,
} from "@codexhost/shared-contracts";
import type { ClaudePromptCacheTtlSeconds } from "./claude-prompt-cache.js";
import type { ClaudePendingSessions } from "./pending-session.js";
import type { ClaudeAdapterDependencies } from "./transport.js";

/** Session constructor configuration shared by `ClaudeCodeAdapter` and `ClaudeHarnessSession`. */
export interface ClaudeHarnessSessionOptions {
  environment?: NodeJS.ProcessEnv | undefined;
  additionalDirectories?: readonly string[] | undefined;
  bypassPermissionsAvailable: boolean;
  openMode: "create" | "resume";
  sessionId: string;
  nativeRef?: NativeSessionRef;
  pendingSessions: ClaudePendingSessions;
  knownConfiguration?: boolean;
  requestedModel?: HarnessModelRef;
  requestedPermissionModeId: HarnessPermissionModeId;
  requestedThinkingOptionId: HarnessThinkingOptionId;
  modelCatalog: () => HarnessModelCatalog | undefined;
  toolOutputLimit: number;
  cancelTimeoutMs: number;
  /** Shutdown budget: wider than the wait for transcript writes on Windows. */
  closeBudgetMs: number;
  continuationQuiescenceMs: number;
  /** Native requests already in the transcript, replayed for Host usage metering. */
  usageHistory: {
    requests: HostUsageRequest[];
    complete: boolean;
    lastResponseAtUnix?: number;
    promptCacheTtlSeconds?: ClaudePromptCacheTtlSeconds;
  };
  accountCreditsSupported: boolean;
}

let sdk: Promise<typeof ClaudeAgentSdk> | undefined;
let sdkConfigEnvQueue: Promise<void> = Promise.resolve();

export function loadClaudeSdk() {
  return (sdk ??= import("@anthropic-ai/claude-agent-sdk"));
}

/** Extract non-empty `additionalDirectories` from Session inputs. */
export function extractAdditionalDirectories(input: OpenSessionInput): string[] | undefined {
  return input.additionalDirectories?.length ? [...input.additionalDirectories] : undefined;
}

/** Bind session-scoped `environment` and `additionalDirectories` onto the transport factory. */
export function bindSessionTransport(
  createTransport: ClaudeAdapterDependencies["createTransport"],
  environment: NodeJS.ProcessEnv | undefined,
  additionalDirectories: readonly string[] | undefined,
): ClaudeAdapterDependencies["createTransport"] {
  if (!environment && !additionalDirectories?.length) return createTransport;
  const extras = additionalDirectories?.length ? [...additionalDirectories] : undefined;
  return (input) =>
    createTransport({
      ...input,
      ...(environment ? { environment } : {}),
      ...(extras ? { additionalDirectories: extras } : {}),
    });
}

/** Core Claude Agent SDK query options shared across create/resume session openings. */
export function buildClaudeQueryCoreOptions(input: {
  cwd: string;
  additionalDirectories?: readonly string[] | undefined;
  openMode: "create" | "resume";
  sessionId: string;
  model?: string | undefined;
  thinkingEnabled: boolean;
}) {
  return {
    cwd: input.cwd,
    ...(input.additionalDirectories?.length
      ? { additionalDirectories: [...input.additionalDirectories] }
      : {}),
    ...(input.openMode === "resume" ? { resume: input.sessionId } : { sessionId: input.sessionId }),
    ...(input.model ? { model: input.model } : {}),
    thinking: input.thinkingEnabled
      ? ({ type: "adaptive", display: "summarized" } as const)
      : ({ type: "disabled" } as const),
  };
}

function configuredHomeDirectory(environment: NodeJS.ProcessEnv): string | undefined {
  const home = (process.platform === "win32" ? environment.USERPROFILE : environment.HOME)?.trim();
  return home ? path.resolve(home) : undefined;
}

/**
 * Resolves the Claude config directory for an adapter environment, honoring an explicit
 * `CLAUDE_CONFIG_DIR` first and then a platform-appropriate `HOME`/`USERPROFILE` fallback.
 */
export function resolveClaudeConfigRoot(environment: NodeJS.ProcessEnv): string {
  const configured = environment.CLAUDE_CONFIG_DIR?.trim();
  if (configured) return path.resolve(configured);
  const home = configuredHomeDirectory(environment) ?? os.homedir();
  return path.join(home, ".claude");
}

function sdkEnvironmentOverrides(environment: NodeJS.ProcessEnv): {
  configDir: string | undefined;
  projectDirName: string | undefined;
} {
  const configured = environment.CLAUDE_CONFIG_DIR?.trim();
  if (configured) {
    return {
      configDir: path.resolve(configured),
      projectDirName: environment.CLAUDE_CODE_PROJECT_DIR_NAME,
    };
  }
  const home = configuredHomeDirectory(environment);
  if (home && home !== path.resolve(os.homedir())) {
    return {
      configDir: path.join(home, ".claude"),
      projectDirName: undefined,
    };
  }
  return {
    configDir: undefined,
    projectDirName: undefined,
  };
}

/**
 * Runs a Claude Agent SDK session management call with `process.env.CLAUDE_CONFIG_DIR`
 * (and `CLAUDE_CODE_PROJECT_DIR_NAME`) scoped to `environment`.
 *
 * The SDK's `deleteSession`, `forkSession`, `getSessionInfo`, and `getSubagentMessages`
 * resolve local storage paths exclusively from `process.env` across async I/O boundaries.
 * Calls are serialized on a module-wide queue and restore `process.env` in `finally` so
 * concurrent adapters with distinct environments cannot race or leak global state.
 */
export async function withClaudeSdkConfigEnvironment<T>(
  environment: NodeJS.ProcessEnv,
  run: (loadedSdk: typeof ClaudeAgentSdk) => Promise<T>,
): Promise<T> {
  const loadedSdk = await loadClaudeSdk();
  const previous = sdkConfigEnvQueue;
  let release!: () => void;
  sdkConfigEnvQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    const { configDir, projectDirName } = sdkEnvironmentOverrides(environment);
    const hadConfigDir = Object.prototype.hasOwnProperty.call(process.env, "CLAUDE_CONFIG_DIR");
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    const hadProjectDirName = Object.prototype.hasOwnProperty.call(
      process.env,
      "CLAUDE_CODE_PROJECT_DIR_NAME",
    );
    const previousProjectDirName = process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
    try {
      if (configDir !== undefined) {
        process.env.CLAUDE_CONFIG_DIR = configDir;
      } else {
        delete process.env.CLAUDE_CONFIG_DIR;
      }
      if (projectDirName !== undefined) {
        process.env.CLAUDE_CODE_PROJECT_DIR_NAME = projectDirName;
      } else {
        delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
      }
      return await run(loadedSdk);
    } finally {
      if (hadConfigDir && previousConfigDir !== undefined) {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      } else {
        delete process.env.CLAUDE_CONFIG_DIR;
      }
      if (hadProjectDirName && previousProjectDirName !== undefined) {
        process.env.CLAUDE_CODE_PROJECT_DIR_NAME = previousProjectDirName;
      } else {
        delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
      }
    }
  } finally {
    release();
  }
}
