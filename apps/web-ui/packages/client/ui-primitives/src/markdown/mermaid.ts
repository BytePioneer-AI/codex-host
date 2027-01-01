/**
 * Lazy Mermaid rendering with theme-scoped bounded caching, in-flight
 * deduplication, cancellation, and main-thread yielding between diagrams.
 */
import { expandErRelationshipAliases } from "./er-aliases.ts";

/** Maximum rendered Mermaid SVG data URIs retained across views. */
export const MERMAID_CACHE_MAX_ENTRIES = 64;
/** Approximate UTF-16 byte budget for cached Mermaid images (4 MiB). */
export const MERMAID_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const SUSTAINED_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-sustained";

export interface MermaidImage {
  readonly src: string;
  readonly width: number;
  readonly height: number;
}

export interface RenderMermaidOptions {
  /** Cancels this caller's wait; removes the queued render when all callers abort. */
  readonly signal?: AbortSignal | undefined;
}

export interface MermaidCacheStats {
  readonly entries: number;
  readonly bytes: number;
}

/** Estimate resident UTF-16 byte cost for a cached Mermaid entry and its key. */
export function estimateMermaidEntryBytes(key: string, image: MermaidImage): number {
  return (key.length + image.src.length) * 2 + 128;
}

/** Build a theme-isolated cache key so Light and Dark renders never collide. */
export function mermaidCacheKey(code: string, dark: boolean): string {
  return `${dark ? "1" : "0"}\0${code}`;
}

/** Bounded LRU cache for rendered Mermaid passive SVG images (entry + byte budget). */
export class MermaidImageCache {
  private readonly entries = new Map<
    string,
    { readonly image: MermaidImage; readonly bytes: number }
  >();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = MERMAID_CACHE_MAX_ENTRIES,
    private readonly maxBytes = MERMAID_CACHE_MAX_BYTES,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get(key: string): MermaidImage | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.image;
  }

  /** Read without updating LRU order (safe during render initialization). */
  peek(key: string): MermaidImage | undefined {
    return this.entries.get(key)?.image;
  }

  set(key: string, image: MermaidImage): void {
    const bytes = estimateMermaidEntryBytes(key, image);
    if (bytes > this.maxBytes || this.maxEntries <= 0) return;
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
    this.entries.set(key, { image, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.entries().next();
      /* v8 ignore next -- loop condition guarantees at least one entry exists. */
      if (oldest.done) break;
      const [oldestKey, oldestEntry] = oldest.value;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldestEntry.bytes;
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

interface Waiter {
  resolve: (image: MermaidImage) => void;
  reject: (reason: unknown) => void;
  cleanup: () => void;
}

interface RenderJob {
  readonly key: string;
  readonly code: string;
  readonly dark: boolean;
  readonly waiters: Set<Waiter>;
  started: boolean;
}

const imageCache = new MermaidImageCache();
const inFlightJobs = new Map<string, RenderJob>();
const renderQueue: RenderJob[] = [];
let draining = false;
let mermaidModulePromise: Promise<typeof import("mermaid")> | null = null;
let initializedDark: boolean | null = null;
let nextId = 0;

function createAbortError(): Error {
  if (typeof DOMException === "function") {
    return new DOMException("Mermaid render aborted", "AbortError");
  }
  const error = new Error("Mermaid render aborted");
  error.name = "AbortError";
  return error;
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function loadMermaidModule(): Promise<typeof import("mermaid")> {
  if (mermaidModulePromise === null) {
    mermaidModulePromise = import("mermaid").catch((error) => {
      // Allow retrying transient chunk-load failures on a later diagram render.
      mermaidModulePromise = null;
      throw error;
    });
  }
  return mermaidModulePromise;
}

function removeQueuedJob(job: RenderJob): void {
  const index = renderQueue.indexOf(job);
  if (index !== -1) renderQueue.splice(index, 1);
  if (inFlightJobs.get(job.key) === job) inFlightJobs.delete(job.key);
}

function settleWaiters(
  job: RenderJob,
  outcome: { ok: true; image: MermaidImage } | { ok: false; error: unknown },
): void {
  const waiters = [...job.waiters];
  job.waiters.clear();
  for (const waiter of waiters) {
    waiter.cleanup();
    if (outcome.ok) waiter.resolve(outcome.image);
    else waiter.reject(outcome.error);
  }
}

async function executeJob(job: RenderJob): Promise<MermaidImage> {
  const { default: mermaid } = await loadMermaidModule();
  if (initializedDark !== job.dark) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      theme: job.dark ? "dark" : "default",
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      fontFamily: "system-ui, sans-serif",
      maxTextSize: 50_000,
      maxEdges: 500,
      // Diagram directives must not override the host's safety or theme choices.
      secure: [
        "secure",
        "securityLevel",
        "startOnLoad",
        "maxTextSize",
        "maxEdges",
        "suppressErrorRendering",
        "theme",
        "themeVariables",
        "themeCSS",
        "fontFamily",
        "htmlLabels",
        "flowchart",
        "dompurifyConfig",
      ],
    });
    initializedDark = job.dark;
  }
  const container = document.createElement("div");
  container.style.cssText =
    "position:fixed;left:-100000px;top:0;visibility:hidden;contain:layout style";
  document.body.appendChild(container);
  try {
    let source = job.code;
    if (mermaid.detectType(job.code) === "er") {
      try {
        await mermaid.parse(job.code);
      } catch (error) {
        source = expandErRelationshipAliases(job.code);
        if (source === job.code) throw error;
      }
    }
    const { svg } = await mermaid.render(`mermaid-diagram-${++nextId}`, source, container);
    const element = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
    const viewBox = element
      .getAttribute("viewBox")
      ?.trim()
      .split(/[\s,]+/u)
      .map(Number);
    const width = viewBox?.[2];
    const height = viewBox?.[3];
    if (
      width === undefined ||
      height === undefined ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      throw new Error("Mermaid returned no image dimensions");
    }
    element.setAttribute("width", String(width));
    element.setAttribute("height", String(height));
    const image = new XMLSerializer().serializeToString(element);
    return {
      src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(image)}`,
      width,
      height,
    };
  } finally {
    container.remove();
  }
}

async function drainQueue(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (renderQueue.length > 0) {
      // Yield a macrotask before each uncached render so scrolling, input, and paint never stall back-to-back.
      await yieldToMainThread();
      const job = renderQueue.shift();
      if (job === undefined || job.waiters.size === 0) {
        if (job !== undefined && inFlightJobs.get(job.key) === job) {
          inFlightJobs.delete(job.key);
        }
        continue;
      }
      job.started = true;
      try {
        const image = await executeJob(job);
        imageCache.set(job.key, image);
        if (inFlightJobs.get(job.key) === job) inFlightJobs.delete(job.key);
        settleWaiters(job, { ok: true, image });
      } catch (error) {
        if (inFlightJobs.get(job.key) === job) inFlightJobs.delete(job.key);
        settleWaiters(job, { ok: false, error });
      }
    }
  } finally {
    draining = false;
    if (renderQueue.length > 0) void drainQueue();
  }
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener(SUSTAINED_WINDOW_HIDDEN_EVENT, () => {
    resetMermaidCache();
  });
}

/** Return a cached passive Mermaid SVG image without mutating LRU order or scheduling work. */
export function getCachedMermaid(code: string, dark: boolean): MermaidImage | undefined {
  return imageCache.peek(mermaidCacheKey(code, dark));
}

/** Clear the module-wide Mermaid render cache and reset tracked bytes. */
export function resetMermaidCache(): void {
  imageCache.clear();
}

/** Report current entry count and estimated UTF-16 bytes of the Mermaid render cache. */
export function getMermaidCacheStats(): MermaidCacheStats {
  return { entries: imageCache.size, bytes: imageCache.bytes };
}

/**
 * Reset Mermaid scheduler theme state for tests or after external configuration changes.
 * Does not clear the cached ESM import.
 */
export function resetMermaidInitializerState(): void {
  initializedDark = null;
}

/** Render untrusted source to a passive SVG image, never an interactive DOM tree. */
export function renderMermaid(
  code: string,
  dark: boolean,
  options?: RenderMermaidOptions,
): Promise<MermaidImage> {
  const signal = options?.signal;
  if (signal?.aborted) return Promise.reject(createAbortError());

  const key = mermaidCacheKey(code, dark);
  const cached = imageCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);

  let job = inFlightJobs.get(key);
  if (job === undefined) {
    job = {
      key,
      code,
      dark,
      waiters: new Set(),
      started: false,
    };
    inFlightJobs.set(key, job);
    renderQueue.push(job);
    void drainQueue();
  }

  const activeJob = job;
  return new Promise<MermaidImage>((resolve, reject) => {
    const onAbort = (): void => {
      activeJob.waiters.delete(waiter);
      waiter.cleanup();
      if (activeJob.waiters.size === 0 && !activeJob.started) {
        removeQueuedJob(activeJob);
      }
      reject(createAbortError());
    };
    const waiter: Waiter = {
      resolve,
      reject,
      cleanup: () => {
        signal?.removeEventListener("abort", onAbort);
      },
    };
    activeJob.waiters.add(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
