import type * as CopilotSdk from "@microsoft/copilot-sdk";
import type { CopilotClient } from "@microsoft/copilot-sdk";
import { withNodeRuntimeOnPath } from "@codexhost/harness-discovery";
import { resolveCopilotExecutable } from "./command.js";

let sdk: Promise<typeof CopilotSdk> | undefined;

export interface CopilotClientInput {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  sessionEnvironment?: NodeJS.ProcessEnv;
  command?: string;
}

export function copilotEnvironment(
  base: NodeJS.ProcessEnv,
  override: NodeJS.ProcessEnv = {},
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    for (const existing of Object.keys(merged)) {
      if (
        existing === key ||
        (platform === "win32" && existing.toLowerCase() === key.toLowerCase())
      )
        Reflect.deleteProperty(merged, existing);
    }
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/** Each client owns one explicit local CLI and its complete child environment. */
export async function createCopilotClient(input: CopilotClientInput): Promise<CopilotClient> {
  const merged = copilotEnvironment(input.environment, input.sessionEnvironment);
  const environment = Object.fromEntries(
    Object.entries(withNodeRuntimeOnPath(merged)).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const executable = resolveCopilotExecutable({
    environment,
    ...(input.command === undefined ? {} : { command: input.command }),
  });
  const { CopilotClient, RuntimeConnection } = await (sdk ??= import("@microsoft/copilot-sdk"));
  return new CopilotClient({
    runtime: RuntimeConnection.forSpawnedStdio({
      path: executable,
      env: environment,
      workingDirectory: input.cwd,
    }),
    mode: "coding-agent",
    github: { useLoggedInUser: true },
    observability: { logLevel: "none" },
  });
}
