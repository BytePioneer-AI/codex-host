import type { ContributorEntry } from "./contributors-data.js";

export interface ContributorAvatarEntry {
  img: HTMLImageElement | null;
  avatarUrl: string;
  loaded: boolean;
  failed: boolean;
  loading: boolean;
  color: string;
  initials: string;
}

/** Stable cache key independent of rank-derived numeric `ContributorEntry.id`. */
export function contributorAvatarKey(contributor: Pick<ContributorEntry, "login">): string {
  return contributor.login.trim().toLowerCase();
}

export interface ReconcilablePoolBody {
  id: number;
  data: ContributorEntry;
  baseR: number;
  r: number;
  mass: number;
  invMass: number;
  state: "active" | "exiting";
}

/**
 * Reconcile existing physics bodies against a refreshed dataset by stable `login` key so
 * rank-derived `id` renumbering between bundled and remote snapshots never swaps identities.
 */
export function reconcilePoolBodiesByLogin<T extends ReconcilablePoolBody>(
  bodies: readonly T[],
  bodyById: Map<number, T>,
  nextContributors: readonly ContributorEntry[],
  computeRadius: (c: ContributorEntry) => number,
  onBodyRemoved: (stale: T) => void,
): number {
  const prevByLogin = new Map<string, T>();
  for (const body of bodies) {
    prevByLogin.set(contributorAvatarKey(body.data), body);
  }
  bodyById.clear();
  const matched = new Set<string>();
  let maxRadius = 0;
  for (const c of nextContributors) {
    const key = contributorAvatarKey(c);
    const existing = prevByLogin.get(key);
    if (!existing) continue;
    matched.add(key);
    existing.id = c.id;
    existing.data = c;
    const nextR = computeRadius(c);
    existing.baseR = nextR;
    existing.r = nextR;
    existing.mass = Math.max(1, nextR * nextR * 0.0085);
    existing.invMass = 1 / existing.mass;
    if (nextR > maxRadius) maxRadius = nextR;
    bodyById.set(c.id, existing);
  }
  for (const [key, stale] of prevByLogin) {
    if (matched.has(key)) continue;
    stale.state = "exiting";
    onBodyRemoved(stale);
  }
  return maxRadius;
}

export const MAX_CONCURRENT_CONTRIBUTOR_AVATARS = 4;
export const INITIAL_CONTRIBUTOR_AVATAR_BUDGET = 24;
const SHARED_AVATAR_CACHE_LIMIT = 250;

const sharedLoadedAvatars = new Map<string, HTMLImageElement>();

function rememberSharedAvatar(url: string, img: HTMLImageElement): void {
  sharedLoadedAvatars.delete(url);
  sharedLoadedAvatars.set(url, img);
  while (sharedLoadedAvatars.size > SHARED_AVATAR_CACHE_LIMIT) {
    const oldest = sharedLoadedAvatars.keys().next().value;
    if (oldest === undefined) break;
    sharedLoadedAvatars.delete(oldest);
  }
}

export function clearSharedContributorAvatarCache(): void {
  sharedLoadedAvatars.clear();
}

export function renderPoolAvatarNode(
  doc: Document,
  container: HTMLElement,
  contributor: ContributorEntry,
  av: ContributorAvatarEntry | undefined,
  alt: string,
  fallbackInitials: string,
  onPrioritize: (contributor: ContributorEntry) => void,
): void {
  if (av && av.loaded && av.img) {
    const img = doc.createElement("img");
    img.src = contributor.avatar;
    img.alt = alt;
    img.loading = "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    container.append(img);
  } else {
    onPrioritize(contributor);
    container.textContent = fallbackInitials;
  }
}

export interface ContributorsAvatarLoaderOptions {
  readonly imageCtor: typeof Image | null;
  readonly getColor: (login: string) => string;
  readonly getInitials: (login: string) => string;
  readonly maxConcurrent?: number | undefined;
  readonly initialBudget?: number | undefined;
  readonly useSharedCache?: boolean | undefined;
}

/**
 * Viewport-gated, bounded-concurrency (`<= 4`) avatar loader for the About contributors pool.
 * Loads only top prominent contributors initially (preventing 150+ concurrent GitHub requests on
 * mount) and loads additional contributors on demand when hovered, focused, or searched.
 */
export class ContributorsAvatarLoader {
  readonly cache = new Map<string, ContributorAvatarEntry>();
  private readonly queuedKeys = new Set<string>();
  private queue: ContributorEntry[] = [];
  private activeLoads = 0;
  private visible = true;
  private disposed = false;
  private readonly maxConcurrent: number;
  private readonly initialBudget: number;
  private readonly useSharedCache: boolean;

  constructor(private readonly options: ContributorsAvatarLoaderOptions) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? MAX_CONCURRENT_CONTRIBUTOR_AVATARS);
    this.initialBudget = Math.max(0, options.initialBudget ?? INITIAL_CONTRIBUTOR_AVATAR_BUDGET);
    this.useSharedCache = options.useSharedCache ?? options.imageCtor === globalThis.Image;
  }

  get(contributor: Pick<ContributorEntry, "login">): ContributorAvatarEntry | undefined {
    return this.cache.get(contributorAvatarKey(contributor));
  }

  private ensureEntry(contributor: ContributorEntry): ContributorAvatarEntry {
    const key = contributorAvatarKey(contributor);
    const existing = this.cache.get(key);
    if (existing && existing.avatarUrl === contributor.avatar) {
      return existing;
    }
    const sharedImg = this.useSharedCache ? sharedLoadedAvatars.get(contributor.avatar) : undefined;
    const entry: ContributorAvatarEntry = {
      img: sharedImg ?? null,
      avatarUrl: contributor.avatar,
      loaded: Boolean(sharedImg && sharedImg.naturalWidth > 0),
      failed: false,
      loading: false,
      color: this.options.getColor(contributor.login),
      initials: this.options.getInitials(contributor.login),
    };
    this.cache.set(key, entry);
    return entry;
  }

  prepare(contributors: readonly ContributorEntry[]): void {
    const ordered = [...contributors].sort((a, b) => b.contributions - a.contributions);
    let budgeted = 0;
    for (const c of ordered) {
      const entry = this.ensureEntry(c);
      if (!entry.loaded && !entry.failed && !entry.loading && budgeted < this.initialBudget) {
        budgeted += 1;
        this.enqueue(c, false);
      }
    }
    this.pump();
  }

  prioritize(contributor: ContributorEntry): void {
    if (this.disposed) return;
    const entry = this.ensureEntry(contributor);
    if (entry.loaded || entry.failed || entry.loading) return;
    this.enqueue(contributor, true);
    this.pump();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) this.pump();
  }

  dispose(): void {
    this.disposed = true;
    this.queue.length = 0;
    this.queuedKeys.clear();
  }

  private enqueue(contributor: ContributorEntry, front: boolean): void {
    const key = contributorAvatarKey(contributor);
    if (this.queuedKeys.has(key)) {
      const idx = this.queue.findIndex((item) => contributorAvatarKey(item) === key);
      if (idx >= 0) {
        this.queue[idx] = contributor;
        if (front && idx > 0) {
          this.queue.splice(idx, 1);
          this.queue.unshift(contributor);
        }
      }
      return;
    }
    this.queuedKeys.add(key);
    if (front) this.queue.unshift(contributor);
    else this.queue.push(contributor);
  }

  private pump(): void {
    const ImageCtor = this.options.imageCtor;
    if (this.disposed || !this.visible || !ImageCtor) return;
    while (this.activeLoads < this.maxConcurrent && this.queue.length > 0) {
      const c = this.queue.shift()!;
      const key = contributorAvatarKey(c);
      this.queuedKeys.delete(key);
      const entry = this.cache.get(key);
      if (!entry || entry.avatarUrl !== c.avatar || entry.loaded || entry.failed || entry.loading) {
        continue;
      }
      entry.loading = true;
      this.activeLoads += 1;
      const img = new ImageCtor();
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.onload = () => {
        if (this.cache.get(key) === entry) {
          entry.img = img;
          entry.loaded = img.naturalWidth > 0;
          entry.loading = false;
          if (entry.loaded && this.useSharedCache) {
            rememberSharedAvatar(c.avatar, img);
          }
        }
        this.activeLoads = Math.max(0, this.activeLoads - 1);
        this.pump();
      };
      img.onerror = () => {
        if (this.cache.get(key) === entry) {
          entry.failed = true;
          entry.loading = false;
        }
        this.activeLoads = Math.max(0, this.activeLoads - 1);
        this.pump();
      };
      img.src = c.avatar;
    }
  }
}
