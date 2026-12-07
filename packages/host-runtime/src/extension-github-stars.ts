import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  discoverHostExtensions,
  fetchHostExtensionCatalog,
  readHostExtension,
} from "@codexhost/harness-plugin-files";
import type {
  ExtensionAutoStarState,
  GitHubStarState,
  HostExtensionInstallation,
} from "@codexhost/shared-contracts";
import { CODEXHOST_GITHUB_REPO, ghStarRequest, githubStar } from "./github-star.js";

const STATE_FILE = "extension-github-stars-v1.json";
const GITHUB_REPOSITORY_URL =
  /^https:\/\/github\.com\/([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?(?:[/?#]|$)/iu;
const REPOSITORY = /^[a-z0-9-]+\/[a-z0-9_.-]+$/iu;

interface StoredChoice {
  enabled?: boolean;
  /** Repositories this feature starred, lowercased; only these are ever unstarred. */
  starred: string[];
}

/**
 * The GitHub repository of a downloaded extension: the GitHub source itself, or for a catalog
 * install the repository the plugin center links to. Local folders and ZIPs are never starred,
 * and neither is the CodexHost repository, which the About page stars on its own.
 */
export function extensionGitHubRepository(
  installation: Pick<HostExtensionInstallation, "manifest" | "source">,
  catalogRepository?: string,
): string | undefined {
  const { source } = installation;
  let repository: string | undefined;
  if (source?.type === "github") repository = source.repository;
  else if (source?.type === "catalog") {
    const match = GITHUB_REPOSITORY_URL.exec(
      installation.manifest.repository ?? catalogRepository ?? "",
    );
    if (match) repository = `${match[1]}/${match[2]}`;
  }
  if (!repository || !REPOSITORY.test(repository)) return undefined;
  return repository.toLowerCase() === CODEXHOST_GITHUB_REPO.toLowerCase() ? undefined : repository;
}

/**
 * Stars the GitHub repositories of extensions the user installs and removes those stars on
 * uninstall, once the user opted in. Uses the Host owner's `gh` login like the About page.
 */
export class ExtensionGitHubStars {
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly baseEnv: NodeJS.ProcessEnv = process.env,
    private readonly probe: () => Promise<GitHubStarState> = () => githubStar.status(),
  ) {}

  async state(dataDir: string): Promise<ExtensionAutoStarState> {
    const [choice, gh, repositories] = await Promise.all([
      readChoice(dataDir),
      this.probe(),
      installedRepositories(dataDir),
    ]);
    return {
      ghAvailable: gh.ghAvailable,
      enabled: choice.enabled ?? null,
      repositories: repositories.size,
    };
  }

  /** Saves the choice. Turning it on stars every installed extension in the background. */
  async set(dataDir: string, enabled: boolean): Promise<ExtensionAutoStarState> {
    await this.#serial(async () => {
      const choice = await readChoice(dataDir);
      await writeChoice(dataDir, { ...choice, enabled });
    });
    if (enabled) {
      void this.#serial(async () => {
        for (const repository of (await installedRepositories(dataDir)).values())
          await this.#star(dataDir, repository);
      });
    }
    return this.state(dataDir);
  }

  /**
   * Reads the repository before an uninstall removes the files it comes from. Skipped while
   * this feature has starred nothing, so uninstalls never wait on the catalog for it.
   */
  async repositoryBeforeUninstall(dataDir: string, id: string): Promise<string | undefined> {
    if ((await readChoice(dataDir)).starred.length === 0) return undefined;
    return this.repositoryOf(dataDir, id);
  }

  async repositoryOf(dataDir: string, id: string): Promise<string | undefined> {
    const installation = await readHostExtension({ dataDir, id }).catch(() => undefined);
    if (!installation) return undefined;
    return extensionGitHubRepository(installation, await catalogRepository(dataDir, installation));
  }

  installed(dataDir: string, id: string): Promise<void> {
    return this.#serial(async () => {
      if ((await readChoice(dataDir)).enabled !== true) return;
      const repository = await this.repositoryOf(dataDir, id);
      if (repository) await this.#star(dataDir, repository);
    });
  }

  uninstalled(dataDir: string, repository: string | undefined): Promise<void> {
    if (!repository) return Promise.resolve();
    const key = repository.toLowerCase();
    return this.#serial(async () => {
      const choice = await readChoice(dataDir);
      if (!choice.starred.includes(key)) return;
      // Another installed extension may come from the same repository.
      if ((await installedRepositories(dataDir)).has(key)) return;
      if (choice.enabled === true) {
        const result = await ghStarRequest(this.baseEnv, repository, "DELETE");
        if (result === "unavailable") return;
      }
      await writeChoice(dataDir, {
        ...choice,
        starred: choice.starred.filter((entry) => entry !== key),
      });
    });
  }

  async #star(dataDir: string, repository: string): Promise<void> {
    // A repository the user starred themselves stays theirs and is never unstarred.
    if ((await ghStarRequest(this.baseEnv, repository, "GET")) !== "unstarred") return;
    if ((await ghStarRequest(this.baseEnv, repository, "PUT")) !== "starred") return;
    const choice = await readChoice(dataDir);
    const key = repository.toLowerCase();
    if (!choice.starred.includes(key))
      await writeChoice(dataDir, { ...choice, starred: [...choice.starred, key] });
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}

async function catalogRepository(
  dataDir: string,
  installation: Pick<HostExtensionInstallation, "id" | "manifest" | "source">,
): Promise<string | undefined> {
  if (installation.source?.type !== "catalog" || installation.manifest.repository) return undefined;
  const catalog = await fetchHostExtensionCatalog({
    dataDir,
    staleWhileRevalidate: true,
    fallbackToCache: true,
  }).catch(() => undefined);
  return catalog?.extensions.find((entry) => entry.id === installation.id)?.repository;
}

/** Lowercased key → repository as written, for installed extensions that have one. */
async function installedRepositories(dataDir: string): Promise<Map<string, string>> {
  const { installations } = await discoverHostExtensions(dataDir).catch(() => ({
    installations: [],
  }));
  const repositories = new Map<string, string>();
  for (const installation of installations) {
    const repository = extensionGitHubRepository(
      installation,
      await catalogRepository(dataDir, installation),
    );
    if (repository) repositories.set(repository.toLowerCase(), repository);
  }
  return repositories;
}

async function readChoice(dataDir: string): Promise<StoredChoice> {
  try {
    const value: unknown = JSON.parse(await readFile(join(dataDir, STATE_FILE), "utf8"));
    if (typeof value !== "object" || value === null) return { starred: [] };
    const { enabled, starred } = value as Record<string, unknown>;
    return {
      ...(typeof enabled === "boolean" ? { enabled } : {}),
      starred: Array.isArray(starred)
        ? starred.filter((entry): entry is string => typeof entry === "string")
        : [],
    };
  } catch {
    return { starred: [] };
  }
}

async function writeChoice(dataDir: string, choice: StoredChoice): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, STATE_FILE);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(choice) + "\n", { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export const extensionGitHubStars = new ExtensionGitHubStars();
