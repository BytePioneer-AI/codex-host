import { execFile } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  environmentValue,
  harnessCandidates,
  isExecutableFile as executableFile,
} from "@codexhost/harness-discovery";
import { HARNESS_ID, MiniMaxError, record } from "./native.js";

const PACKAGE = "@minimax-ai/code";
const spec = {
  id: HARNESS_ID,
  command: "mcode",
  commandEnvironmentVariable: "CODEXHOST_MINIMAX_CODE_COMMAND",
};
export interface Invocation {
  executable: string;
  args: string[];
}

export function containedPath(root: string, file: string): string {
  const real = realpathSync(file);
  const relative = path.relative(root, real);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw new MiniMaxError("invalidRequest", "MiniMax Code path escapes its expected root");
  }
  return real;
}

function readText(file: string): string {
  return readFileSync(file, "utf8").replace(/^\uFEFF/u, "");
}

function readObject(file: string) {
  return record(JSON.parse(readText(file)));
}

function packageEntry(root: string): string {
  const entry = containedPath(root, path.join(root, "cli.js"));
  const pkg = readObject(containedPath(root, path.join(root, "package.json")));
  const bin = record(pkg?.bin)?.mcode;
  if (pkg?.name !== PACKAGE || (bin !== "cli.js" && bin !== "./cli.js")) {
    throw new MiniMaxError("unavailable", "Unrecognized MiniMax Code CLI package");
  }
  return entry;
}

function windowsNodeExecutable(candidate: unknown, platform: NodeJS.Platform): string | undefined {
  if (
    typeof candidate !== "string" ||
    !path.isAbsolute(candidate) ||
    path.extname(candidate).toLowerCase() !== ".exe" ||
    !executableFile(candidate, platform)
  ) {
    return undefined;
  }
  return candidate;
}

function officialWindowsNode(
  installer: Record<string, unknown>,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = windowsNodeExecutable(installer.nodeExecutable, platform);
  if (direct) return direct;
  const npm = installer.npmExecutable;
  if (
    typeof npm !== "string" ||
    !path.isAbsolute(npm) ||
    !["npm.cmd", "npm.exe"].includes(path.basename(npm).toLowerCase())
  ) {
    return undefined;
  }
  return windowsNodeExecutable(path.join(path.dirname(npm), "node.exe"), platform);
}

function officialWindows(root: string, platform: NodeJS.Platform): Invocation {
  root = realpathSync(root);
  const installer = readObject(containedPath(root, path.join(root, "install.json")));
  const release = readText(containedPath(root, path.join(root, "current"))).trim();
  const node = installer ? officialWindowsNode(installer, platform) : undefined;
  if (
    installer?.schemaVersion !== 2 ||
    installer.product !== HARNESS_ID ||
    installer.packageName !== PACKAGE ||
    installer.layoutVersion !== 2 ||
    !/^[0-9A-Za-z][0-9A-Za-z._-]*$/u.test(release) ||
    !node
  ) {
    throw new MiniMaxError("unavailable", "Unrecognized MiniMax Code Windows installation");
  }
  const pkg = containedPath(root, path.join(root, "releases", release, "node_modules", PACKAGE));
  return { executable: node, args: [packageEntry(pkg)] };
}

function resolveCandidate(
  candidate: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Invocation | undefined {
  if (!executableFile(candidate, platform)) return;
  if (platform !== "win32" || path.extname(candidate).toLowerCase() === ".exe") {
    return { executable: path.resolve(candidate), args: [] };
  }
  if (path.basename(candidate).toLowerCase() !== "mcode.cmd") return;
  const root = path.dirname(path.resolve(candidate));
  try {
    return officialWindows(root, platform);
  } catch {
    /* Check npm's global layout. */
  }
  try {
    const pkg = containedPath(realpathSync(root), path.join(root, "node_modules", PACKAGE));
    const adjacent = path.join(root, "node.exe");
    const node = executableFile(adjacent, platform)
      ? adjacent
      : harnessCandidates({ id: HARNESS_ID, command: "node" }, { environment, platform }).find(
          ({ candidate: file }) =>
            path.extname(file).toLowerCase() === ".exe" && executableFile(file, platform),
        )?.candidate;
    if (node) return { executable: path.resolve(node), args: [packageEntry(pkg)] };
  } catch {
    /* An arbitrary shell wrapper is not a supported invocation. */
  }
}

export function resolveMiniMaxCode(
  environment: NodeJS.ProcessEnv,
  command?: string,
  platform: NodeJS.Platform = process.platform,
): Invocation {
  const configured = command ?? environmentValue(environment, spec.commandEnvironmentVariable);
  const candidates = harnessCandidates(spec, {
    environment,
    platform,
    ...(command !== undefined ? { command } : {}),
  });
  let found = false;
  for (const { candidate } of candidates) {
    found ||= executableFile(candidate, platform);
    const invocation = resolveCandidate(candidate, environment, platform);
    if (invocation) return invocation;
  }
  if (platform === "win32" && configured === undefined) {
    for (const root of [
      environmentValue(environment, "MCODE_INSTALL_DIR"),
      path.join(nativeHome(environment, platform), ".minimax-code"),
    ]) {
      if (!root) continue;
      try {
        return officialWindows(root, platform);
      } catch {
        /* Continue to the next installation. */
      }
    }
  }
  if (found || configured !== undefined) {
    throw new MiniMaxError("unavailable", "Cannot launch the configured MiniMax Code executable");
  }
  throw new MiniMaxError("notInstalled", "MiniMax Code CLI was not found");
}

function nativeHome(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  return environmentValue(environment, platform === "win32" ? "USERPROFILE" : "HOME") || homedir();
}

export function dataRoot(environment: NodeJS.ProcessEnv, cwd: string): string {
  const dir = path.resolve(
    cwd,
    environmentValue(environment, "MINIMAX_DATA_DIR") ||
      environmentValue(environment, "MAVIS_DATA_DIR") ||
      path.join(nativeHome(environment), ".minimax"),
  );
  return realPathWithMissingTail(dir);
}

function realPathWithMissingTail(dir: string): string {
  try {
    return realpathSync(dir);
  } catch (error) {
    const parent = path.dirname(dir);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === dir) throw error;
    return path.join(realPathWithMissingTail(parent), path.basename(dir));
  }
}

export async function runMiniMaxCode(
  invocation: Invocation,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)(
      invocation.executable,
      [...invocation.args, ...args],
      {
        env,
        cwd,
        windowsHide: true,
        timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    return stdout;
  } catch {
    throw new MiniMaxError("unavailable", "MiniMax Code CLI inspection failed");
  }
}

export async function cliVersion(
  invocation: Invocation,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<string> {
  const match = /(?:^|\s)(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?=\s|$)/u.exec(
    await runMiniMaxCode(invocation, ["--version"], env, cwd),
  );
  if (!match?.[1])
    throw new MiniMaxError("protocolError", "MiniMax Code did not report a CLI version");
  return match[1];
}
