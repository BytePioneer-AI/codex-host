import type { ContributorEntry } from "./contributors-data.js";

export interface ContributorAvatarEntry {
  img: HTMLImageElement | null;
  loaded: boolean;
  failed: boolean;
  loading: boolean;
  color: string;
  initials: string;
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
  readonly cache = new Map<number, ContributorAvatarEntry>();
  private readonly queuedIds = new Set<number>();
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

  prepare(contributors: readonly ContributorEntry[]): void {
    const ordered = [...contributors].sort((a, b) => b.contributions - a.contributions);
    let budgeted = 0;
    for (const c of ordered) {
      let entry = this.cache.get(c.id);
      if (!entry) {
        const sharedImg = this.useSharedCache ? sharedLoadedAvatars.get(c.avatar) : undefined;
        entry = {
          img: sharedImg ?? null,
          loaded: Boolean(sharedImg && sharedImg.naturalWidth > 0),
          failed: false,
          loading: false,
          color: this.options.getColor(c.login),
          initials: this.options.getInitials(c.login),
        };
        this.cache.set(c.id, entry);
      }
      if (!entry.loaded && !entry.failed && !entry.loading && budgeted < this.initialBudget) {
        budgeted += 1;
        this.enqueue(c, false);
      }
    }
    this.pump();
  }

  prioritize(contributor: ContributorEntry): void {
    if (this.disposed) return;
    let entry = this.cache.get(contributor.id);
    if (!entry) {
      const sharedImg = this.useSharedCache
        ? sharedLoadedAvatars.get(contributor.avatar)
        : undefined;
      entry = {
        img: sharedImg ?? null,
        loaded: Boolean(sharedImg && sharedImg.naturalWidth > 0),
        failed: false,
        loading: false,
        color: this.options.getColor(contributor.login),
        initials: this.options.getInitials(contributor.login),
      };
      this.cache.set(contributor.id, entry);
    }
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
    this.queuedIds.clear();
  }

  private enqueue(contributor: ContributorEntry, front: boolean): void {
    if (this.queuedIds.has(contributor.id)) {
      if (front) {
        const idx = this.queue.findIndex((item) => item.id === contributor.id);
        if (idx > 0) {
          this.queue.splice(idx, 1);
          this.queue.unshift(contributor);
        }
      }
      return;
    }
    this.queuedIds.add(contributor.id);
    if (front) this.queue.unshift(contributor);
    else this.queue.push(contributor);
  }

  private pump(): void {
    const ImageCtor = this.options.imageCtor;
    if (this.disposed || !this.visible || !ImageCtor) return;
    while (this.activeLoads < this.maxConcurrent && this.queue.length > 0) {
      const c = this.queue.shift()!;
      this.queuedIds.delete(c.id);
      const entry = this.cache.get(c.id);
      if (!entry || entry.loaded || entry.failed || entry.loading) continue;
      entry.loading = true;
      this.activeLoads += 1;
      const img = new ImageCtor();
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.onload = () => {
        entry.img = img;
        entry.loaded = img.naturalWidth > 0;
        entry.loading = false;
        if (entry.loaded && this.useSharedCache) {
          rememberSharedAvatar(c.avatar, img);
        }
        this.activeLoads = Math.max(0, this.activeLoads - 1);
        this.pump();
      };
      img.onerror = () => {
        entry.failed = true;
        entry.loading = false;
        this.activeLoads = Math.max(0, this.activeLoads - 1);
        this.pump();
      };
      img.src = c.avatar;
    }
  }
}
