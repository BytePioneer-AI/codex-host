import os from "node:os";
import path from "node:path";

import type * as ClaudeAgentSdk from "@anthropic-ai/claude-agent-sdk";

let sdk: Promise<typeof ClaudeAgentSdk> | undefined;
let sdkConfigEnvQueue: Promise<void> = Promise.resolve();

export function loadClaudeSdk() {
  return (sdk ??= import("@anthropic-ai/claude-agent-sdk"));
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
