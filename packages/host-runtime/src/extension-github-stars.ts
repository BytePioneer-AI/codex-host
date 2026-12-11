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
  ExtensionStarBackfillResult,
  ExtensionStarBackfillState,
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
  /** Set once the installed-plugins Star prompt has been shown; it never shows again. */
  backfillPrompted?: boolean;
}

const BACKFILL_HIDDEN: ExtensionStarBackfillState = Object.freeze({ show: false, count: 0 });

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
    await this.#update(dataDir, (choice) => ({ ...choice, enabled }));
    return this.state(dataDir);
  }

  /**
   * Whether to show the one-time prompt for plugins installed before the install-time prompt.
   * Hidden once shown, when the user chose "never star", when `gh` is unavailable, or when every
   * installed `catalog` / `github` repository is already starred.
   */
  async backfillState(dataDir: string): Promise<ExtensionStarBackfillState> {
    const choice = await readChoice(dataDir);
    if (choice.backfillPrompted || choice.enabled === false) return BACKFILL_HIDDEN;
    if (!(await this.probe()).ghAvailable) return BACKFILL_HIDDEN;
    const pending = await unstarredRepositories(this.baseEnv, dataDir);
    if (!pending?.length) return BACKFILL_HIDDEN;
    return { show: true, count: pending.length };
  }

  /**
   * Records that the prompt was shown, and for `star` stars every installed plugin repository the
   * user has not starred yet. Repositories already starred are left alone, and a "never star"
   * choice saved while this runs stops the remaining PUTs.
   */
  async backfill(dataDir: string, action: "shown" | "star"): Promise<ExtensionStarBackfillResult> {
    await this.#update(dataDir, (choice) => ({ ...choice, backfillPrompted: true }));
    if (action === "shown") return { status: "done", starred: 0 };
    return this.#serial(async () => {
      const pending = await unstarredRepositories(this.baseEnv, dataDir);
      if (!pending) return { status: "failed", starred: 0 };
      let starred = 0;
      let failed = 0;
      for (const repository of pending) {
        if ((await readChoice(dataDir)).enabled === false) break;
        if ((await ghStarRequest(this.baseEnv, repository, "PUT")) === "starred") starred += 1;
        else failed += 1;
      }
      const status = failed === 0 ? "done" : starred === 0 ? "failed" : "partial";
      return { status, starred };
    });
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

  #update(dataDir: string, change: (choice: StoredChoice) => StoredChoice): Promise<void> {
    const run = this.#writes.then(async () =>
      writeChoice(dataDir, change(await readChoice(dataDir))),
    );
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

/**
 * Distinct repositories of installed `catalog` / `github` plugins that the user has not starred.
 * `undefined` when the plugins cannot be read or `gh` cannot answer for every repository.
 */
async function unstarredRepositories(
  baseEnv: NodeJS.ProcessEnv,
  dataDir: string,
): Promise<string[] | undefined> {
  const discovery = await discoverHostExtensions(dataDir).catch(() => undefined);
  if (!discovery) return undefined;
  const repositories = new Map<string, string>();
  for (const installation of discovery.installations) {
    const repository = extensionGitHubRepository(
      installation,
      await catalogRepository(dataDir, installation),
    );
    if (repository) repositories.set(repository.toLowerCase(), repository);
  }
  const results = await Promise.all(
    [...repositories.values()].map(async (repository) => ({
      repository,
      state: await ghStarRequest(baseEnv, repository, "GET"),
    })),
  );
  if (results.some(({ state }) => state === "unavailable")) return undefined;
  return results.filter(({ state }) => state === "unstarred").map(({ repository }) => repository);
}

async function readChoice(dataDir: string): Promise<StoredChoice> {
  try {
    const value: unknown = JSON.parse(await readFile(join(dataDir, STATE_FILE), "utf8"));
    if (typeof value !== "object" || value === null) return {};
    const { enabled, backfillPrompted } = value as Record<string, unknown>;
    return {
      ...(typeof enabled === "boolean" ? { enabled } : {}),
      ...(backfillPrompted === true ? { backfillPrompted } : {}),
    };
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
