/** Environment-isolated, authenticated preview of the packed Web application. */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { defaultWebDataDirectory } from "./data-paths.ts";
import {
  hostRestartMode,
  type HostRestartOptions,
} from "../../../tools/dev-desktop/host-restart.mjs";

const exec = promisify(execFile);

/** The selected Host data directory, or undefined for the default one. */
function hostDataDirectory(
  options: Pick<PreviewOptions, "ch-data" | "ch-control-directory">,
): string | undefined {
  if (options["ch-data"]) return resolve(options["ch-data"]);
  return options["ch-control-directory"]
    ? dirname(resolve(options["ch-control-directory"]))
    : undefined;
}

/** Drop what an earlier saved proxy injected; the resolver returns every value that still applies. */
function withoutAppliedProxy(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = Object.keys(environment).map((name) => name.toUpperCase());
  if (!names.includes("CODEXHOST_APP_PROXY_URL")) return environment;
  return Object.fromEntries(
    Object.entries(environment).filter(
      ([name]) =>
        !/^(CODEXHOST_APP_PROXY_.+|(HTTP|HTTPS|ALL|NO)_PROXY|NODE_USE_ENV_PROXY)$/iu.test(name),
    ),
  );
}

/**
 * Apply the same native proxy policy as the shared Host and background Web, before Node starts.
 * The data directory only tells the resolver where the saved proxy is; Web receives it as an argument.
 */
export async function previewProxyEnvironment(
  launcher: string,
  environment: NodeJS.ProcessEnv,
  options: Pick<PreviewOptions, "ch-data" | "ch-control-directory">,
  run = async (command: string, args: string[], env: NodeJS.ProcessEnv) => {
    const { stdout } = await exec(command, args, {
      env,
      timeout: 10_000,
      windowsHide: true,
    });
    return stdout;
  },
): Promise<NodeJS.ProcessEnv> {
  const data = hostDataDirectory(options);
  const proxy = JSON.parse(
    await run(launcher, ["proxy-environment"], {
      ...environment,
      ...(data ? { CODEXHOST_DATA_DIR: data } : {}),
    }),
  ) as Record<string, string>;
  return { ...withoutAppliedProxy(environment), ...proxy };
}

/** Optional preview paths, port and comma-separated Harness ids. */
export interface PreviewOptions extends HostRestartOptions {
  host?: string;
  port?: string;
  /** Comma-separated proxy addresses allowed to set forwarding headers. */
  "trusted-proxy"?: string;
  "public-url"?: string;
  relay?: string;
  data?: string;
  workspace?: string;
  harness?: string;
  "ch-cdp"?: string;
  "ch-control-directory"?: string;
  "ch-launcher"?: string;
  "ch-host-runtime"?: string;
  "ch-data"?: string;
  "ch-codex-home"?: string;
  "ch-plugins"?: string;
  /** Serve the Web UI from this source checkout and reload rebuilt bundles (development only). */
  "dev-web-ui"?: string;
  /** Start Web with built-in UI plugins only, leaving saved choices intact. */
  "safe-mode"?: boolean;
}

/**
 * Build the child process arguments and environment without Desktop routing state.
 * @param distribution Directory containing app/server.mjs and bundled adapters.
 * @param options Preview storage, workspace and port overrides.
 * @param environment Parent environment; credentials and PATH are preserved.
 * @returns Explicit server arguments and a new environment with Host variables and Node injection removed.
 */
export function previewLaunch(
  distribution: string,
  options: PreviewOptions,
  environment: NodeJS.ProcessEnv,
): {
  args: string[];
  env: NodeJS.ProcessEnv;
} {
  hostRestartMode(options);
  const harnesses = [...new Set((options.harness ?? "all").split(",").map((id) => id.trim()))];
  for (const id of harnesses) {
    if (!/^[a-z0-9][a-z0-9-]*$/u.test(id)) {
      throw new Error(`Harness ${id || "(empty)"} is not allowed in the isolated preview`);
    }
  }
  const env = Object.fromEntries(
    Object.entries(environment).filter(([key]) => {
      const name = key.toUpperCase();
      // Deliberate external-client Host settings, not inherited routing.
      if (
        name === "CODEXHOST_EXTERNAL_CLIENT_PORT" ||
        name === "CODEXHOST_CLIENT_EVENT_RETENTION_DAYS"
      )
        return true;
      // Lets the proxy resolver recognize and replace an earlier saved proxy.
      if (name.startsWith("CODEXHOST_APP_PROXY_")) return true;
      return (
        !name.startsWith("CODEXHOST_") &&
        !["CODEX_CLI_PATH", "NODE_OPTIONS", "NODE_PATH"].includes(name)
      );
    }),
  );
  const publicUrl = options["public-url"] ?? environment.CODEXHOST_WEB_PUBLIC_URL;
  return {
    env,
    args: [
      resolve(distribution, "app/server.mjs"),
      ...(options["ch-cdp"] ? ["--ch-cdp", options["ch-cdp"]] : []),
      ...(options["ch-control-directory"]
        ? ["--ch-control-directory", resolve(options["ch-control-directory"])]
        : []),
      ...(options["ch-data"] ? ["--ch-data", resolve(options["ch-data"])] : []),
      ...(["ch-launcher", "ch-host-runtime", "ch-codex-home", "ch-plugins"] as const).flatMap(
        (key) => (options[key] ? [`--${key}`, options[key] as string] : []),
      ),
      "--host",
      options.host ?? "0.0.0.0",
      "--port",
      options.port ?? "4400",
      ...(options["trusted-proxy"] ? ["--trusted-proxy", options["trusted-proxy"]] : []),
      ...(publicUrl === undefined ? [] : ["--public-url", publicUrl]),
      ...(options.relay === undefined ? [] : ["--relay", options.relay]),
      "--adapters",
      resolve(distribution, "adapters"),
      "--harness",
      harnesses.join(","),
      "--data",
      resolve(options.data ?? defaultWebDataDirectory(hostDataDirectory(options))),
      "--workspace",
      resolve(options.workspace ?? join(homedir(), "codexhost-web-preview-workspace")),
      ...(options["dev-web-ui"] ? ["--dev-web-ui", resolve(options["dev-web-ui"])] : []),
      ...(options["safe-mode"] ? ["--safe-mode"] : []),
    ],
  };
}
