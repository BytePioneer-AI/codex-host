import {
  VERSION_MANAGER_ROOTS,
  environmentValue,
  resolveHarnessExecutable,
  type HarnessDiscoveryDependencies,
  type HarnessDiscoverySpec,
} from "@codexhost/harness-discovery";
import {
  FEATURED_ACP_REGISTRY_AGENTS,
  customAcpAgentConfigSchema,
  featuredAcpRegistryAgentByHarnessId,
  renderFeaturedAcpSvg,
  type CustomAcpAgentConfig,
} from "@codexhost/shared-contracts";

const FEATURED_ACP_INSTALL_ROOTS = {
  posix: [
    "~/.local/bin",
    "~/.npm-global/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    VERSION_MANAGER_ROOTS,
  ],
  windows: ["${APPDATA}/npm", "${LOCALAPPDATA}/Microsoft/WinGet/Links", VERSION_MANAGER_ROOTS],
} as const;

export interface DetectLocalFeaturedAcpAgentsOptions {
  /** When set, only probe featured agents whose harness ID appears in this set. */
  readonly onlyIds?: ReadonlySet<string>;
  readonly platform?: NodeJS.Platform;
  /** Override whether standard install roots (outside PATH) are probed. Defaults to true when HOME/USERPROFILE is present. */
  readonly includeInstallRoots?: boolean;
  readonly dependencies?: HarnessDiscoveryDependencies;
}

/**
 * Pure filesystem PATH / install-root detection for CodexHost's audited first-party featured ACP
 * CLIs. Mirrors how built-in Harnesses auto-promote already-installed local CLIs without spawning
 * any subprocesses during discovery.
 *
 * Explicit entries in `acp-agents.json` (enabled or disabled) always take precedence and suppress
 * auto-detection for the same Harness ID.
 */
export function detectLocalFeaturedAcpAgents(
  environment: Readonly<Record<string, string | undefined>>,
  configuredAgents: readonly CustomAcpAgentConfig[],
  options: DetectLocalFeaturedAcpAgentsOptions = {},
): CustomAcpAgentConfig[] {
  const pathValue = environmentValue(environment, "PATH");
  if (!pathValue || pathValue.trim().length === 0) return [];

  const configuredIds = new Set<string>(configuredAgents.map((agent) => agent.id));
  const homeDirectory =
    environmentValue(environment, "HOME") ?? environmentValue(environment, "USERPROFILE");
  const includeInstallRoots =
    options.includeInstallRoots ?? (homeDirectory !== undefined && homeDirectory.trim().length > 0);
  const platform = options.platform ?? process.platform;
  const detected: CustomAcpAgentConfig[] = [];

  for (const featured of FEATURED_ACP_REGISTRY_AGENTS) {
    if (configuredIds.has(featured.harnessId)) continue;
    if (options.onlyIds !== undefined && !options.onlyIds.has(featured.harnessId)) continue;

    const spec: HarnessDiscoverySpec = {
      id: featured.harnessId,
      command: featured.localCli.command,
      ...(includeInstallRoots ? { installRoots: FEATURED_ACP_INSTALL_ROOTS } : {}),
    };
    const resolution = resolveHarnessExecutable(
      spec,
      {
        environment,
        platform,
        ...(homeDirectory ? { homeDirectory } : {}),
      },
      options.dependencies,
    );
    if (!resolution) continue;

    detected.push(
      customAcpAgentConfigSchema.parse({
        id: featured.harnessId,
        name: featured.name,
        command: resolution.executable,
        args: [...featured.localCli.args],
        ...(featured.localCli.env ? { env: { ...featured.localCli.env } } : {}),
        enabled: true,
      }),
    );
  }

  return detected;
}

/**
 * Synthesizes an inline `data:image/svg+xml;base64,...` icon directly from the audited vector
 * definition for featured ACP Harness IDs so packaged builds never depend on extra unbundled files.
 */
export function featuredAcpIconDataUrl(harnessId: string): string | undefined {
  const featured = featuredAcpRegistryAgentByHarnessId(harnessId);
  if (!featured) return undefined;
  const svg = renderFeaturedAcpSvg(featured);
  if (!svg) return undefined;
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}
