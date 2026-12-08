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
  /** Extension id → repository it resolved to when it was starred, so uninstall reads no network. */
  extensions: Record<string, string>;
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
 * The GitHub repository of a downloaded extension: the GitHub source itself, or for a catalog
 * install the repository the plugin center links to. Local folders and ZIPs are never starred,
 * and neither is the CodexHost repository, which the About page stars on its own.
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
    const raw = installation.manifest.repository ?? catalogRepository ?? "";
    const match = GITHUB_REPOSITORY_URL.exec(raw);
    return match ? normalizeExtensionGitHubRepository(`${match[1]}/${match[2]}`) : undefined;
  }
  return undefined;
}

/**
 * Stars the GitHub repositories of extensions the user installs and removes those stars on
 * uninstall, using the Host owner's `gh` login like the About page.
 *
 * `gh` calls run one at a time on a queue; the choice file has its own short lock so saving the
 * preference never waits for stars in flight, and every queued star re-checks the saved choice.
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

  /** Saves the user's preference (`null` = ask on install, `true` = always, `false` = off). */
  async set(dataDir: string, enabled: boolean | null): Promise<ExtensionAutoStarState> {
    await this.#update(dataDir, (choice) => {
      if (enabled === null) {
        const { enabled: _cleared, ...rest } = choice;
        return rest;
      }
      return { ...choice, enabled };
    });
    return this.state(dataDir);
  }

  installed(
    dataDir: string,
    id: string,
    options?: { readonly starRepository?: boolean | undefined },
  ): Promise<void> {
    return this.#serial(async () => {
      if (options?.starRepository === false) return;
      const choice = await readChoice(dataDir);
      const explicit = options?.starRepository === true;
      if (explicit ? choice.enabled === false : choice.enabled !== true) return;
      const installation = await readHostExtension({ dataDir, id }).catch(() => undefined);
      if (!installation) return;
      const catalog = lazyCatalog(dataDir);
      const repository = extensionGitHubRepository(
        installation,
        await catalogRepository(catalog, installation),
      );
      if (repository) await this.#star(dataDir, id, repository, explicit);
    });
  }

  /** Runs after the uninstall, behind any star still in flight for the same extension. */
  uninstalled(dataDir: string, id: string): Promise<void> {
    return this.#serial(async () => {
      const recorded = (await readChoice(dataDir)).extensions[id];
      if (!recorded) return;
      const key = recorded.toLowerCase();
      const choice = await this.#update(dataDir, (current) => {
        const { [id]: _removed, ...extensions } = current.extensions;
        return { ...current, extensions };
      });
      if (!choice.starred.includes(key) || choice.enabled === false) return;
      // Another installed extension may come from the same repository.
      const discovery = await discoverHostExtensions(dataDir).catch(() => undefined);
      if (!discovery || discovery.extensions.some((extension) => extension.state !== "valid"))
        return;
      const remaining = await installedRepositories(
        dataDir,
        choice.extensions,
        discovery.installations,
      );
      if ([...remaining.values()].some((repository) => repository.toLowerCase() === key)) return;
      await this.#update(dataDir, (current) => ({
        ...current,
        starred: current.starred.filter((entry) => entry !== key),
      }));
      await ghStarRequest(this.baseEnv, recorded, "DELETE");
    });
  }

  async #star(dataDir: string, id: string, repository: string, explicit: boolean): Promise<void> {
    const key = repository.toLowerCase();
    await this.#update(dataDir, (choice) => ({
      ...choice,
      extensions: { ...choice.extensions, [id]: repository },
    }));
    const canStar = async () => {
      const { enabled } = await readChoice(dataDir);
      return explicit ? enabled !== false : enabled === true;
    };
    if (!(await canStar())) return;
    // A repository the user starred themselves stays theirs and is never unstarred.
    if ((await ghStarRequest(this.baseEnv, repository, "GET")) !== "unstarred") return;
    if (!(await canStar())) return;
    if ((await ghStarRequest(this.baseEnv, repository, "PUT")) !== "starred") return;
    await this.#update(dataDir, (choice) =>
      choice.starred.includes(key) ? choice : { ...choice, starred: [...choice.starred, key] },
    );
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  #update(dataDir: string, change: (choice: StoredChoice) => StoredChoice): Promise<StoredChoice> {
    const run = this.#writes.then(async () => {
      const next = change(await readChoice(dataDir));
      await writeChoice(dataDir, next);
      return next;
    });
    this.#writes = run.catch(() => undefined);
    return run;
  }
}

type CatalogLookup = () => Promise<Map<string, string>>;

/** Fetches the catalog at most once per caller, and only when an entry needs it. */
function lazyCatalog(dataDir: string): CatalogLookup {
  let catalog: Promise<Map<string, string>> | undefined;
  return () =>
    (catalog ??= fetchHostExtensionCatalog({
      dataDir,
      staleWhileRevalidate: true,
      fallbackToCache: true,
    }).then(
      (result) => new Map(result.extensions.map((entry) => [entry.id, entry.repository])),
      () => new Map(),
    ));
}

async function catalogRepository(
  catalog: CatalogLookup | undefined,
  installation: Pick<HostExtensionInstallation, "id" | "manifest" | "source">,
): Promise<string | undefined> {
  if (!catalog || installation.source?.type !== "catalog" || installation.manifest.repository)
    return undefined;
  return (await catalog()).get(installation.id);
}

/**
 * Installed extension id → repository. With `recorded`, entries the catalog would resolve come
 * from that record instead, so the lookup stays local.
 */
async function installedRepositories(
  dataDir: string,
  recorded?: Record<string, string>,
  discovered?: Awaited<ReturnType<typeof discoverHostExtensions>>["installations"],
): Promise<Map<string, string>> {
  const installations =
    discovered ??
    (await discoverHostExtensions(dataDir).catch(() => ({ installations: [] }))).installations;
  const catalog = recorded ? undefined : lazyCatalog(dataDir);
  const repositories = new Map<string, string>();
  for (const installation of installations) {
    const repository =
      extensionGitHubRepository(installation, await catalogRepository(catalog, installation)) ??
      recorded?.[installation.id];
    if (repository) repositories.set(installation.id, repository);
  }
  return repositories;
}

async function readChoice(dataDir: string): Promise<StoredChoice> {
  try {
    const value: unknown = JSON.parse(await readFile(join(dataDir, STATE_FILE), "utf8"));
    if (typeof value !== "object" || value === null) return { starred: [], extensions: {} };
    const { enabled, starred, extensions } = value as Record<string, unknown>;
    return {
      ...(typeof enabled === "boolean" ? { enabled } : {}),
      starred: Array.isArray(starred)
        ? starred.filter((entry): entry is string => typeof entry === "string")
        : [],
      extensions:
        typeof extensions === "object" && extensions !== null
          ? Object.fromEntries(
              Object.entries(extensions).filter(
                (entry): entry is [string, string] =>
                  typeof entry[1] === "string" && REPOSITORY.test(entry[1]),
              ),
            )
          : {},
    };
  } catch {
    return { starred: [], extensions: {} };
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
