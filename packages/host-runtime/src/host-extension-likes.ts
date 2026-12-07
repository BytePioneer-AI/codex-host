import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { hostExtensionsRoot, resolveHostExtensionStatsUrl } from "@codexhost/harness-plugin-files";
import {
  EXTENSION_LIKES_MAX_PER_EXTENSION,
  desktopExtensionHttpUrlSchema,
  hostExtensionIdSchema,
  type HostExtensionsCatalogResult,
  type HostExtensionsLikeResult,
} from "@codexhost/shared-contracts";
import { errorMessage } from "./desktop-rpc.js";

const LIKES_FETCH_TIMEOUT_MS = 4_000;
const LOCAL_LIKES_SCHEMA_VERSION = 2;
const LOCAL_LIKES_FILENAME = ".likes.json";

const localLikesRecordSchema = z.record(
  hostExtensionIdSchema,
  z.number().int().min(0).max(EXTENSION_LIKES_MAX_PER_EXTENSION),
);

const localLikesFileSchema = z.object({
  version: z.literal(LOCAL_LIKES_SCHEMA_VERSION),
  likes: localLikesRecordSchema,
});

const remoteLikePostResponseSchema = z.object({
  likes: z.number().int().nonnegative(),
});

async function atomicWrite(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

function buildExtensionLikeUrl(statsUrl: string | undefined): URL | undefined {
  const parsed = desktopExtensionHttpUrlSchema.safeParse(statsUrl);
  if (!parsed.success) return undefined;
  const url = new URL(parsed.data);
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}/extensions/like`;
  url.search = "";
  url.hash = "";
  return url;
}

export interface HostExtensionLikesStoreOptions {
  readonly dataDir: string;
  readonly resolveStatsUrl?: (() => string | undefined) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly diagnose?: ((message: string) => void) | undefined;
}

/** Manages local per-extension like quotas and anonymous remote like reporting. */
export class HostExtensionLikesStore {
  readonly #likesFile: string;
  readonly #resolveStatsUrl: () => string | undefined;
  readonly #fetchImpl: typeof fetch | undefined;
  readonly #diagnose: (message: string) => void;
  readonly #remoteLikes = new Map<string, number>();
  readonly #knownMinLikes = new Map<string, number>();
  readonly #memoryMyLikes = new Map<string, number>();
  #likeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: HostExtensionLikesStoreOptions) {
    this.#likesFile = join(hostExtensionsRoot(options.dataDir), LOCAL_LIKES_FILENAME);
    this.#resolveStatsUrl = options.resolveStatsUrl ?? (() => resolveHostExtensionStatsUrl());
    this.#fetchImpl = options.fetchImpl;
    this.#diagnose = options.diagnose ?? (() => undefined);
  }

  async attachToCatalog(
    catalog: HostExtensionsCatalogResult,
  ): Promise<HostExtensionsCatalogResult> {
    const myLikes = await this.#readLocalLikes();
    const mergedLikes: Record<string, number> = {};

    const hasFreshRemoteLikes =
      catalog.likes !== undefined ||
      catalog.extensions.some(
        (entry) =>
          entry.likes !== undefined && Number.isSafeInteger(entry.likes) && entry.likes >= 0,
      );

    if (hasFreshRemoteLikes) {
      if (catalog.likes) {
        for (const [id, count] of Object.entries(catalog.likes)) {
          if (
            hostExtensionIdSchema.safeParse(id).success &&
            Number.isSafeInteger(count) &&
            count >= 0
          ) {
            this.#remoteLikes.set(id, count);
            mergedLikes[id] = Math.max(mergedLikes[id] ?? 0, count);
          }
        }
      }
      for (const entry of catalog.extensions) {
        if (entry.likes !== undefined && Number.isSafeInteger(entry.likes) && entry.likes >= 0) {
          this.#remoteLikes.set(
            entry.id,
            Math.max(this.#remoteLikes.get(entry.id) ?? 0, entry.likes),
          );
          mergedLikes[entry.id] = Math.max(mergedLikes[entry.id] ?? 0, entry.likes);
        }
      }
    } else {
      // Preserve last-known remote likes when stats.json timed out or failed transiently.
      for (const [id, count] of this.#remoteLikes) {
        mergedLikes[id] = Math.max(mergedLikes[id] ?? 0, count);
      }
    }
    for (const [id, minCount] of this.#knownMinLikes) {
      mergedLikes[id] = Math.max(mergedLikes[id] ?? 0, minCount);
    }
    for (const [id, mine] of Object.entries(myLikes)) {
      if (mine > 0) {
        mergedLikes[id] = Math.max(mergedLikes[id] ?? 0, mine);
      }
    }

    const extensions = catalog.extensions.map((entry) => {
      const likes = mergedLikes[entry.id];
      return likes !== undefined ? { ...entry, likes } : entry;
    });

    return {
      ...catalog,
      extensions,
      likes: mergedLikes,
      myLikes,
    };
  }

  likeExtension(id: string): Promise<HostExtensionsLikeResult> {
    const validId = hostExtensionIdSchema.parse(id);
    const run = this.#likeQueue.then(() => this.#likeExtensionSerialized(validId));
    this.#likeQueue = run.catch(() => undefined);
    return run;
  }

  async #likeExtensionSerialized(id: string): Promise<HostExtensionsLikeResult> {
    const myLikes = await this.#readLocalLikes();
    const currentMy = myLikes[id] ?? 0;
    const currentKnown = Math.max(
      this.#remoteLikes.get(id) ?? 0,
      this.#knownMinLikes.get(id) ?? 0,
      currentMy,
    );

    if (currentMy >= EXTENSION_LIKES_MAX_PER_EXTENSION) {
      return {
        id,
        likes: currentKnown,
        myLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
        maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
        limitReached: true,
      };
    }

    const nextMy = currentMy + 1;
    let nextLikes = currentKnown + 1;
    const likeUrl = buildExtensionLikeUrl(this.#resolveStatsUrl());
    if (likeUrl) {
      const fetchFn = this.#fetchImpl ?? globalThis.fetch;
      let response: Response;
      try {
        response = await fetchFn(likeUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "user-agent": "codexhost-extension-catalog",
          },
          body: JSON.stringify({ id, delta: 1 }),
          credentials: "omit",
          redirect: "error",
          signal: AbortSignal.timeout(LIKES_FETCH_TIMEOUT_MS),
        });
      } catch (error) {
        this.#diagnose(`Extension like report failed for ${id}: ${errorMessage(error)}`);
        throw new Error("Extension like request failed", { cause: error });
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        const message = `Extension like failed: HTTP ${String(response.status)}`;
        this.#diagnose(`Extension like report failed for ${id}: HTTP ${String(response.status)}`);
        throw new Error(message);
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        this.#diagnose(
          `Extension like report returned invalid JSON for ${id}: ${errorMessage(error)}`,
        );
        throw new Error("Extension like failed: invalid response", { cause: error });
      }
      const parsed = remoteLikePostResponseSchema.safeParse(payload);
      if (!parsed.success) {
        this.#diagnose(`Extension like report returned invalid payload for ${id}`);
        throw new Error("Extension like failed: invalid response");
      }
      nextLikes = Math.max(parsed.data.likes, nextLikes);
    }

    const updatedLocal = { ...myLikes, [id]: nextMy };
    this.#memoryMyLikes.set(id, nextMy);
    await this.#writeLocalLikes(updatedLocal);

    this.#knownMinLikes.set(id, nextLikes);
    this.#remoteLikes.set(id, nextLikes);

    return {
      id,
      likes: nextLikes,
      myLikes: nextMy,
      maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
    };
  }

  async #readLocalLikes(): Promise<Record<string, number>> {
    let fromDisk: Record<string, number> = {};
    try {
      const text = await readFile(this.#likesFile, "utf8");
      const parsed = localLikesFileSchema.safeParse(JSON.parse(text));
      if (parsed.success) fromDisk = parsed.data.likes;
    } catch {
      fromDisk = {};
    }
    if (this.#memoryMyLikes.size === 0) return fromDisk;
    const merged: Record<string, number> = { ...fromDisk };
    for (const [id, count] of this.#memoryMyLikes) {
      merged[id] = Math.max(merged[id] ?? 0, count);
    }
    return merged;
  }

  async #writeLocalLikes(likes: Record<string, number>): Promise<void> {
    try {
      await atomicWrite(
        this.#likesFile,
        `${JSON.stringify({ version: LOCAL_LIKES_SCHEMA_VERSION, likes }, null, 2)}\n`,
      );
    } catch (error) {
      this.#diagnose(`Extension likes cache write failed: ${errorMessage(error)}`);
    }
  }
}
