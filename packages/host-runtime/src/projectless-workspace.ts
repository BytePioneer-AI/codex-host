import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_CODE,
  PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_PREFIX,
  projectlessWorkspacePreferenceSchema,
  projectlessWorkspaceSettingsSchema,
  type ProjectlessWorkspaceSettings,
} from "@codexhost/shared-contracts";

export interface ProjectlessWorkspace {
  cwd: string;
  workspaceRoot: string;
  outputDirectory: string;
}

const PROJECTLESS_WORKSPACE_SETTINGS_FILE = "projectless-workspace-settings-v1.json";

function projectlessWorkspaceHome(environment: NodeJS.ProcessEnv): string {
  return environment[process.platform === "win32" ? "USERPROFILE" : "HOME"] ?? homedir();
}

function projectlessWorkspaceDefaultRoot(environment: NodeJS.ProcessEnv): string {
  return path.join(projectlessWorkspaceHome(environment), "Documents", "Codex");
}

function projectlessWorkspaceSettingsFile(environment: NodeJS.ProcessEnv): string {
  const dataDirectory = environment.CODEXHOST_DATA_DIR
    ? path.resolve(environment.CODEXHOST_DATA_DIR)
    : path.join(projectlessWorkspaceHome(environment), ".codexhost");
  return path.join(dataDirectory, PROJECTLESS_WORKSPACE_SETTINGS_FILE);
}

/** The Host-owned root preference; existing session directories are never consulted or moved. */
export class ProjectlessWorkspaceSettingsStore {
  readonly #file: string;
  readonly #defaultRoot: string;

  constructor(environment: NodeJS.ProcessEnv) {
    this.#file = projectlessWorkspaceSettingsFile(environment);
    this.#defaultRoot = projectlessWorkspaceDefaultRoot(environment);
  }

  async get(): Promise<ProjectlessWorkspaceSettings> {
    let root: string | null = null;
    try {
      const preference = projectlessWorkspacePreferenceSchema.parse(
        JSON.parse(await readFile(this.#file, "utf8")),
      );
      root = preference.root;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(
          `Could not read the projectless workspace root at ${this.#file}; save a new folder or reset it`,
          { cause: error },
        );
      }
    }
    if (root !== null && !path.isAbsolute(root)) {
      throw new Error(
        `Could not read the projectless workspace root at ${this.#file}: the saved folder must be absolute`,
      );
    }
    return projectlessWorkspaceSettingsSchema.parse({
      root,
      defaultRoot: this.#defaultRoot,
    });
  }

  async effectiveRoot(): Promise<string> {
    return (await this.get()).root ?? this.#defaultRoot;
  }

  async set(root: string | null): Promise<ProjectlessWorkspaceSettings> {
    const preference = projectlessWorkspacePreferenceSchema.parse({ root });
    if (preference.root === null) {
      await rm(this.#file, { force: true });
      return this.get();
    }
    if (!path.isAbsolute(preference.root)) {
      throw new Error("The projectless workspace root must be an absolute folder path");
    }
    const normalized = path.normalize(preference.root);
    const metadata = await lstat(normalized).catch(() => undefined);
    if (metadata === undefined || !metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error("The projectless workspace root must be an existing real folder");
    }
    try {
      const probe = await mkdtemp(path.join(normalized, ".codexhost-probe-"));
      await rmdir(probe);
    } catch (cause) {
      throw new Error("Could not create and remove a folder in the projectless workspace root", {
        cause,
      });
    }
    await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    try {
      await writeFile(
        temporary,
        `${JSON.stringify(projectlessWorkspacePreferenceSchema.parse({ root: normalized }))}\n`,
        { mode: 0o600, flag: "wx" },
      );
      await rename(temporary, this.#file);
    } finally {
      await rm(temporary, { force: true });
    }
    return this.get();
  }
}

/** The execution owner allocates a fresh directory, never an existing project.
 * Match Codex's date/ASCII-prompt-slug layout, exclusive collision handling and
 * root/outputs/work split. These are execution paths, not a project registry. */
export async function allocateProjectlessWorkspace(
  environment: NodeJS.ProcessEnv,
  prompt: string,
  options: { now?: Date; root?: string } = {},
): Promise<ProjectlessWorkspace> {
  const workspaceRoot =
    options.root ?? (await new ProjectlessWorkspaceSettingsStore(environment).effectiveRoot());
  if (!path.isAbsolute(workspaceRoot))
    throw new Error("Projectless workspace root must be absolute");
  const realDirectory = async (directory: string) => {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error("Projectless workspace must be a real directory");
  };
  await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
  await realDirectory(workspaceRoot);
  const date = options.now ?? new Date();
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const parent = path.join(workspaceRoot, day);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await realDirectory(parent);
  const slug = (
    prompt
      .toLowerCase()
      .match(/[a-z0-9]+/gu)
      ?.slice(0, 6)
      .join("-") ?? "new-chat"
  ).slice(0, 80);
  for (let index = 0; index < 105; index++) {
    const name =
      index === 0 ? slug : index < 100 ? `${slug}-${index + 1}` : `${slug}-${randomUUID()}`;
    const cwd = path.join(parent, name);
    try {
      await mkdir(cwd, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    // Never delete an allocated directory after an uncertain Thread creation.
    // The paths may already be referenced by a Native Session.
    const outputDirectory = path.join(cwd, "outputs");
    try {
      await mkdir(outputDirectory, { mode: 0o700 });
      await mkdir(path.join(cwd, "work"), { mode: 0o700 });
      return { cwd, workspaceRoot, outputDirectory };
    } catch {
      return { cwd, workspaceRoot, outputDirectory: cwd };
    }
  }
  throw new Error("Unable to allocate a unique projectless workspace");
}

/** The `thread/start` error every Harness returns when allocation fails before Thread creation. */
export function projectlessWorkspaceAllocationError(error: unknown) {
  return {
    code: PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_CODE,
    message: `${PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_PREFIX}: ${error instanceof Error ? error.message : String(error)}`,
  };
}
