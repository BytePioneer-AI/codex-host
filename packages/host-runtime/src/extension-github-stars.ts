import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fetchHostExtensionCatalog, readHostExtension } from "@codexhost/harness-plugin-files";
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
}

/**
 * Normalizes a GitHub `owner/repo` string or `https://github.com/owner/repo` URL.
 * Rejects non-GitHub inputs and the CodexHost repository itself.
 */
export function normalizeExtensionGitHubRepository(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  let repository: string | undefined;
  if (REPOSITORY.test(trimmed)) {
    repository = trimmed;
  } else {
    const match = GITHUB_REPOSITORY_URL.exec(trimmed);
    if (match) repository = `${match[1]}/${match[2]}`;
  }
  if (!repository || !REPOSITORY.test(repository)) return undefined;
  return repository.toLowerCase() === CODEXHOST_GITHUB_REPO.toLowerCase() ? undefined : repository;
}

/**
 * Resolves the GitHub repository of an installed extension (`github` or `catalog` source only).
 * Local folders, ZIP archives, and the CodexHost repository itself are excluded.
 */
export function extensionGitHubRepository(
  installation: Pick<HostExtensionInstallation, "manifest" | "source">,
  catalogRepository?: string,
): string | undefined {
  const { source } = installation;
  if (source?.type === "github") {
    return REPOSITORY.test(source.repository)
      ? normalizeExtensionGitHubRepository(source.repository)
      : undefined;
  }
  if (source?.type === "catalog") {
    return normalizeExtensionGitHubRepository(
      installation.manifest.repository ?? catalogRepository,
    );
  }
  return undefined;
}

/**
 * One-way GitHub starring for freshly installed `catalog` / `github` plugins through the Host
 * owner's local `gh` login. Uninstalling a plugin never unstars anything.
 */
export class ExtensionGitHubStars {
  #queue: Promise<unknown> = Promise.resolve();
  #writes: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly baseEnv: NodeJS.ProcessEnv = process.env,
    private readonly probe: () => Promise<GitHubStarState> = () => githubStar.status(),
  ) {}

  async state(dataDir: string, repository?: string): Promise<ExtensionAutoStarState> {
    const [choice, gh] = await Promise.all([readChoice(dataDir), this.probe()]);
    const enabled = choice.enabled ?? null;
    if (!gh.ghAvailable) return { ghAvailable: false, enabled };
    // Only query target repository star status when in "ask on install" mode so saved
    // preferences ("always" / "off") proceed without an extra GitHub API roundtrip.
    if (repository !== undefined && enabled === null) {
      const normalized = normalizeExtensionGitHubRepository(repository);
      if (normalized) {
        const current = await ghStarRequest(this.baseEnv, normalized, "GET");
        if (current === "unavailable") return { ghAvailable: false, enabled };
        return { ghAvailable: true, enabled, alreadyStarred: current === "starred" };
      }
    }
    return { ghAvailable: true, enabled };
  }

  /** Saves the user's "Don't ask again" preference (`true` = always star, `false` = never star). */
  async set(dataDir: string, enabled: boolean): Promise<ExtensionAutoStarState> {
    await this.#write(dataDir, { enabled });
    return this.state(dataDir);
  }

  installed(
    dataDir: string,
    id: string,
    options?: { readonly starRepository?: boolean | undefined },
  ): Promise<void> {
    return this.#serial(async () => {
      if (options?.starRepository === false) return;
      const explicit = options?.starRepository === true;
      const canStar = async () => {
        const { enabled } = await readChoice(dataDir);
        return explicit ? enabled !== false : enabled === true;
      };
      if (!(await canStar())) return;
      const installation = await readHostExtension({ dataDir, id }).catch(() => undefined);
      if (!installation) return;
      const repository = extensionGitHubRepository(
        installation,
        await catalogRepository(dataDir, installation),
      );
      if (!repository || !(await canStar())) return;
      await ghStarRequest(this.baseEnv, repository, "PUT");
    });
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  #write(dataDir: string, choice: StoredChoice): Promise<void> {
    const run = this.#writes.then(() => writeChoice(dataDir, choice));
    this.#writes = run.catch(() => undefined);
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

async function readChoice(dataDir: string): Promise<StoredChoice> {
  try {
    const value: unknown = JSON.parse(await readFile(join(dataDir, STATE_FILE), "utf8"));
    if (typeof value !== "object" || value === null) return {};
    const { enabled } = value as Record<string, unknown>;
    return typeof enabled === "boolean" ? { enabled } : {};
  } catch {
    return {};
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
