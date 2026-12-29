import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { resolveHarnessExecutable } from "./resolve.js";
import { withNodeRuntimeOnPath } from "./node-runtime.js";
import {
  DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
  fetchInstallationText,
  installationVersion,
  quoteManualCommandArg,
  runInstallationCommand,
} from "./installation.js";

function referencesNpmBin(shim: string, name: string, bin: string): boolean {
  if (bin.includes("..")) return false;
  const target = `node_modules/${name}/${bin.replace(/^\.\//, "")}`.toLowerCase();
  const text = shim.replaceAll("\\", "/").toLowerCase();
  return text.includes(`%dp0%/${target}"`) || text.includes(`%~dp0/${target}"`);
}

export interface NpmInstallationOptions {
  /** Release line that supersedes an older package name; its registry entry is authoritative. */
  successor?: string;
  /** Package allowed to run its postinstall script (e.g. to place a platform binary). */
  allowScripts?: string;
}

function withAllowedScripts(environment: NodeJS.ProcessEnv, allowScripts?: string) {
  if (!allowScripts) return environment;
  const existing = environment.npm_config_allow_scripts?.trim();
  if (!existing) return { ...environment, npm_config_allow_scripts: allowScripts };
  const entries = existing
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.includes(allowScripts)) return environment;
  return { ...environment, npm_config_allow_scripts: [...entries, allowScripts].join(",") };
}

/** Match the CLI's real package, never a different npm prefix found by chance on PATH. */
export async function npmInstallation(
  command: string,
  packages: readonly string[],
  environment: NodeJS.ProcessEnv,
  options: NpmInstallationOptions = {},
) {
  let selected = await realpath(command);
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(selected)) {
    const shim = (await readFile(selected, "utf8")).replaceAll("\\", "/");
    const root = path.dirname(selected);
    for (const name of packages) {
      const directory = path.join(root, "node_modules", ...name.split("/"));
      const metadata = await readFile(path.join(directory, "package.json"), "utf8")
        .then((text) => JSON.parse(text) as { bin?: string | Record<string, string> })
        .catch(() => null);
      const bins =
        typeof metadata?.bin === "string" ? [metadata.bin] : Object.values(metadata?.bin ?? {});
      const bin = bins.find((entry) => referencesNpmBin(shim, name, entry));
      if (bin) {
        selected = await realpath(path.join(directory, bin));
        break;
      }
    }
  }
  let directory = path.dirname(selected);
  for (let depth = 0; depth < 8; depth++) {
    const metadata = await readFile(path.join(directory, "package.json"), "utf8")
      .then(
        (text) =>
          JSON.parse(text) as {
            name?: string;
            version?: string;
            bin?: string | Record<string, string>;
          },
      )
      .catch(() => null);
    if (metadata?.name && packages.includes(metadata.name)) {
      const name = metadata.name;
      const currentVersion = installationVersion(metadata.version);
      const tracked = options.successor && options.successor !== name ? options.successor : name;
      const segments = name.split("/");
      let modules = directory;
      for (let index = 0; index < segments.length; index++) modules = path.dirname(modules);
      const prefix =
        process.platform === "win32" ? path.dirname(modules) : path.dirname(path.dirname(modules));
      const globalRoot =
        process.platform === "win32"
          ? path.join(prefix, "node_modules")
          : path.join(prefix, "lib", "node_modules");
      const env = withNodeRuntimeOnPath(environment);
      const npm = resolveHarnessExecutable(
        { id: "npm", command: "npm", installRoots: { posix: [], windows: [] } },
        { environment: env },
      );
      let globalInstall = modules === globalRoot;
      if (process.platform === "win32") {
        // Windows local/global modules have identical layouts. Require a prefix-level
        // npm launcher pointing at this bin, and reject project-owned/ambiguous prefixes.
        const project = (
          await Promise.all(
            ["package.json", "package-lock.json", "npm-shrinkwrap.json"].map((file) =>
              readFile(path.join(prefix, file), "utf8").then(
                () => true,
                (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
              ),
            ),
          )
        ).some(Boolean);
        const bins =
          typeof metadata.bin === "string"
            ? { [name.split("/").at(-1) ?? name]: metadata.bin }
            : (metadata.bin ?? {});
        const launchers = await Promise.all(
          Object.entries(bins).map(async ([bin, entry]) => {
            if (path.basename(bin) !== bin || entry.includes("..")) return false;
            const target = await realpath(path.join(directory, entry)).catch(() => "");
            if (target.toLowerCase() !== selected.toLowerCase()) return false;
            const shim = await readFile(path.join(prefix, `${bin}.cmd`), "utf8").catch(() => "");
            return referencesNpmBin(shim, name, entry);
          }),
        );
        globalInstall = globalInstall && !project && launchers.some(Boolean);
      }
      const canUpdate = globalInstall && !!npm;
      const migrating = tracked !== name;
      const prefixFlag = /[\r\n]/u.test(prefix)
        ? undefined
        : `--prefix ${quoteManualCommandArg(prefix)}`;
      const manualUpdateCommand = prefixFlag
        ? migrating
          ? `npm uninstall -g ${prefixFlag} ${name} && npm install -g ${prefixFlag} ${tracked}@latest`
          : `npm install -g ${prefixFlag} ${tracked}@latest`
        : undefined;
      return {
        prefix,
        currentVersion,
        canUpdate,
        manualUpdateCommand,
        latest: async () => {
          const data = JSON.parse(
            await fetchInstallationText(
              `https://registry.npmjs.org/${encodeURIComponent(tracked)}/latest`,
            ),
          ) as { version?: string };
          return installationVersion(data.version);
        },
        update: async (version: string) => {
          if (!canUpdate || !npm)
            throw new Error("Use the original package manager to update this installation");
          const targetVersion = installationVersion(version);
          // Two global packages claiming the same bin collide with EEXIST, and removing
          // the predecessor afterward unlinks the successor's bin in the same prefix.
          if (migrating)
            await runInstallationCommand(
              npm.executable,
              ["uninstall", "--global", "--prefix", prefix, name],
              env,
              DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
              undefined,
              { displayCommand: manualUpdateCommand ?? null },
            );
          try {
            await runInstallationCommand(
              npm.executable,
              ["install", "--global", "--prefix", prefix, `${tracked}@${targetVersion}`],
              withAllowedScripts(env, options.allowScripts),
              DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
              undefined,
              { displayCommand: manualUpdateCommand ?? null },
            );
          } catch (error) {
            if (migrating)
              await runInstallationCommand(
                npm.executable,
                ["install", "--global", "--prefix", prefix, `${name}@${currentVersion}`],
                env,
                DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
                undefined,
                { displayCommand: manualUpdateCommand ?? null },
              ).catch(() => undefined);
            throw error;
          }
        },
      };
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return null;
}
