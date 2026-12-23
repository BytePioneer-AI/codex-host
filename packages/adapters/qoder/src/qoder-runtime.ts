import type * as QoderAgentSdk from "@qoder-ai/qoder-agent-sdk";
import type * as QoderCnAgentSdk from "@qodercn-ai/qodercn-agent-sdk";

let globalSdk: Promise<typeof QoderAgentSdk> | undefined;
let cnSdk: Promise<typeof QoderCnAgentSdk> | undefined;

export type QoderVariant = "global" | "cn";

// Both distributions expose the same SDK API, but own different CLI/auth/history defaults.
// Select the entire SDK, not just query(), so history and forks stay in the same distribution.
export const QODER_RUNTIMES = {
  global: {
    harnessId: "qoder",
    loadSdk: () => (globalSdk ??= import("@qoder-ai/qoder-agent-sdk")),
    commandEnvironmentVariable: "CODEXHOST_QODER_COMMAND",
    accessTokenEnvironmentVariable: "QODER_PERSONAL_ACCESS_TOKEN",
    exposeTokenUsageEnvironmentVariable: "QODER_EXPOSE_TOKEN_USAGE",
  },
  cn: {
    harnessId: "qoder-cn",
    loadSdk: () => (cnSdk ??= import("@qodercn-ai/qodercn-agent-sdk")),
    commandEnvironmentVariable: "CODEXHOST_QODERCN_COMMAND",
    accessTokenEnvironmentVariable: "QODERCN_PERSONAL_ACCESS_TOKEN",
    exposeTokenUsageEnvironmentVariable: "QODERCN_EXPOSE_TOKEN_USAGE",
  },
} as const;

export function qoderAuthForEnvironment(
  variant: QoderVariant,
  environment: Record<string, string | undefined>,
) {
  const envVar = QODER_RUNTIMES[variant].accessTokenEnvironmentVariable;
  return environment[envVar]
    ? ({ type: "accessToken", accessToken: { envVar } } as const)
    : ({ type: "qodercli" } as const);
}
