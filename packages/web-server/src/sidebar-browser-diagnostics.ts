/**
 * Pre-navigation diagnostics recorder for one collaborative sidebar browser tab.
 *
 * Attached immediately after `context.newPage()` and before any `page.goto()` so every console
 * entry, uncaught `pageerror`, and network request/failure is captured in bounded in-memory ring
 * buffers (200 entries each) and appended to rotated NDJSON files under the tab artifact directory.
 */

import { createHash } from "node:crypto";
import { appendFile, mkdir, rename, stat, unlink } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { ConsoleMessage, Page, Request, Response } from "playwright-core";
import type {
  SidebarBrowserConsoleItem,
  SidebarBrowserConsoleParams,
  SidebarBrowserNetworkParams,
  SidebarBrowserNetworkSummaryItem,
} from "@codexhost/shared-contracts";

const RING_CAPACITY = 200;
const MAX_CONSOLE_TEXT_CHARS = 2048;
const MAX_BODY_PREVIEW_BYTES = 512;
const MAX_NDJSON_BYTES = 2 * 1024 * 1024;
const DEFAULT_QUERY_LIMIT = 50;
const DEFAULT_QUERY_MAX_BYTES = 16 * 1024;
const DEFAULT_SETTLE_QUIET_MS = 150;
const BODY_PREVIEW_WAIT_MS = 300;
const TRACKED_SETTLE_RESOURCE_TYPES = new Set(["fetch", "xhr", "document", "script"]);
const STREAMING_CONTENT_TYPE_TOKENS = [
  "text/event-stream",
  "application/x-ndjson",
  "application/stream+json",
  "multipart/x-mixed-replace",
];

interface TrackedRequest {
  readonly item: {
    seq: number;
    actionSeq?: number;
    method: string;
    url: string;
    resourceType: string;
    status?: number;
    ok?: boolean;
    failureText?: string;
    durationMs?: number;
    bodyPreview?: string;
    timestamp: number;
    kind: "ok" | "httpError" | "networkFailure" | "pending";
  };
  readonly startedAt: number;
  readonly openSeq: number;
  settled: boolean;
  bodyPromise?: Promise<void>;
}

export interface ActionDiagnosticsWindow {
  readonly actionSeq: number;
  readonly startConsoleSeq: number;
  readonly startNetworkSeq: number;
  readonly tracked: Set<TrackedRequest>;
  readonly startedAt: number;
}

export interface SettledActionDiagnostics {
  readonly settled: boolean;
  readonly failedRequests: SidebarBrowserNetworkSummaryItem[];
  readonly pendingRequests: SidebarBrowserNetworkSummaryItem[];
  readonly pageErrors: string[];
  readonly consoleErrors: string[];
}

export interface DiagnosticsQueryResult<T> {
  readonly items: T[];
  readonly total: number;
  readonly truncated: boolean;
  readonly logFile: string;
}

/**
 * Convert an arbitrary `tabKey` into a single traversal-safe directory name.
 * Strips dots and non-alphanumeric characters and appends a deterministic hash so special segments
 * like `.` or `..` can never escape the artifact root or collide with each other.
 */
export function sanitizeTabArtifactSegment(tabKey: string): string {
  const hash = createHash("sha256").update(tabKey).digest("hex").slice(0, 12);
  const cleaned = tabKey
    .replace(/[^A-Za-z0-9_-]/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 80);
  return cleaned.length > 0 ? `tab-${cleaned}-${hash}` : `tab-${hash}`;
}

/** Resolve a tab's artifact directory and assert strict containment inside `artifactsRoot`. */
export function resolveTabArtifactsDirectory(artifactsRoot: string, tabKey: string): string {
  const resolvedRoot = resolve(artifactsRoot);
  const target = resolve(resolvedRoot, sanitizeTabArtifactSegment(tabKey));
  const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
  if (!target.startsWith(prefix)) {
    throw new Error(`Resolved tab artifact directory escaped artifacts root for "${tabKey}"`);
  }
  return target;
}

function truncateChars(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  const buf = Buffer.from(value, "utf8");
  if (buf.byteLength <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function normalizeConsoleLevel(type: string): SidebarBrowserConsoleItem["level"] {
  switch (type) {
    case "error":
    case "assert":
      return "error";
    case "warning":
      return "warn";
    case "info":
      return "info";
    case "debug":
    case "trace":
      return "debug";
    default:
      return "log";
  }
}

function getHeaderIgnoreCase(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lowerName = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName) return value;
  }
  return undefined;
}

function isStreamingContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const lower = contentType.toLowerCase();
  return STREAMING_CONTENT_TYPE_TOKENS.some((token) => lower.includes(token));
}

function isStreamingRequestHeaders(headers: Record<string, string> | undefined): boolean {
  const accept = getHeaderIgnoreCase(headers, "accept");
  if (accept && accept.toLowerCase().includes("text/event-stream")) {
    return true;
  }
  const upgrade = getHeaderIgnoreCase(headers, "upgrade");
  return Boolean(upgrade && upgrade.trim().length > 0);
}

function isTextualContentType(contentType: string | undefined): boolean {
  if (!contentType) return true;
  if (isStreamingContentType(contentType)) return false;
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith("text/") ||
    lower.includes("json") ||
    lower.includes("xml") ||
    lower.includes("javascript") ||
    lower.includes("ecmascript") ||
    lower.includes("form-urlencoded") ||
    lower.includes("graphql")
  );
}

function buildMatcher(pattern: string | undefined): ((value: string) => boolean) | undefined {
  if (!pattern) return undefined;
  try {
    const regex = new RegExp(pattern, "iu");
    return (value) => regex.test(value);
  } catch {
    const needle = pattern.toLowerCase();
    return (value) => value.toLowerCase().includes(needle);
  }
}

class RingBuffer<T> {
  private readonly entries: T[] = [];

  constructor(private readonly capacity: number) {}

  push(item: T): void {
    this.entries.push(item);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
  }

  values(): readonly T[] {
    return this.entries;
  }
}

class RotatedNdjsonWriter {
  private queue: Promise<void> = Promise.resolve();
  private dirReady = false;
  private approxBytes = -1;

  constructor(
    private readonly directory: string,
    readonly filePath: string,
  ) {}

  append(entry: unknown): void {
    const line = `${JSON.stringify(entry)}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");
    this.queue = this.queue
      .then(async () => {
        if (!this.dirReady) {
          await mkdir(this.directory, { recursive: true });
          this.dirReady = true;
        }
        if (this.approxBytes < 0) {
          const info = await stat(this.filePath).catch(() => undefined);
          this.approxBytes = info?.size ?? 0;
        }
        if (this.approxBytes + lineBytes > MAX_NDJSON_BYTES) {
          const rotated = `${this.filePath}.1`;
          await unlink(rotated).catch(() => undefined);
          await rename(this.filePath, rotated).catch(() => undefined);
          this.approxBytes = 0;
        }
        await appendFile(this.filePath, line, "utf8");
        this.approxBytes += lineBytes;
      })
      .catch(() => undefined);
  }

  flush(): Promise<void> {
    return this.queue;
  }
}

export interface BrowserDiagnosticsLogOptions {
  readonly artifactsDirectory: string;
  readonly rewriteUrl?: (url: string) => string;
}

export class BrowserDiagnosticsLog {
  private readonly consoleItems = new RingBuffer<{
    item: SidebarBrowserConsoleItem;
    openSeq: number;
  }>(RING_CAPACITY);
  private readonly networkItems = new RingBuffer<{
    item: SidebarBrowserNetworkSummaryItem;
    openSeq: number;
  }>(RING_CAPACITY);
  private readonly consoleWriter: RotatedNdjsonWriter;
  private readonly networkWriter: RotatedNdjsonWriter;
  private readonly inFlight = new Map<Request, TrackedRequest>();
  private readonly activeWindows = new Set<ActionDiagnosticsWindow>();
  private readonly windowListeners = new Set<(resetQuietClock: boolean) => void>();
  private consoleSeq = 0;
  private networkSeq = 0;
  private openSeq = 0;
  private openStartConsoleSeq = 0;
  private openStartNetworkSeq = 0;
  private currentActionSeq: number | undefined;
  private detached = false;

  private readonly onConsole: (message: ConsoleMessage) => void;
  private readonly onPageError: (error: Error) => void;
  private readonly onRequest: (request: Request) => void;
  private readonly onResponse: (response: Response) => void;
  private readonly onRequestFailed: (request: Request) => void;

  constructor(
    private readonly page: Page,
    private readonly options: BrowserDiagnosticsLogOptions,
  ) {
    this.consoleWriter = new RotatedNdjsonWriter(
      options.artifactsDirectory,
      join(options.artifactsDirectory, "console.ndjson"),
    );
    this.networkWriter = new RotatedNdjsonWriter(
      options.artifactsDirectory,
      join(options.artifactsDirectory, "network.ndjson"),
    );

    this.onConsole = (message) => this.recordConsole(message);
    this.onPageError = (error) => this.recordPageError(error);
    this.onRequest = (request) => this.recordRequest(request);
    this.onResponse = (response) => this.recordResponse(response);
    this.onRequestFailed = (request) => this.recordRequestFailed(request);

    page.on("console", this.onConsole);
    page.on("pageerror", this.onPageError);
    page.on("request", this.onRequest);
    page.on("response", this.onResponse);
    page.on("requestfailed", this.onRequestFailed);
  }

  get consoleLogFile(): string {
    return this.consoleWriter.filePath;
  }

  get networkLogFile(): string {
    return this.networkWriter.filePath;
  }

  get currentOpenSeq(): number {
    return this.openSeq;
  }

  /** Advance the navigation window boundary right before a new main-document navigation. */
  beginOpenNavigation(): number {
    this.openSeq += 1;
    this.openStartConsoleSeq = this.consoleSeq;
    this.openStartNetworkSeq = this.networkSeq;
    return this.openSeq;
  }

  setActionSeq(actionSeq: number | undefined): void {
    this.currentActionSeq = actionSeq;
  }

  beginActionWindow(actionSeq: number): ActionDiagnosticsWindow {
    this.currentActionSeq = actionSeq;
    const window: ActionDiagnosticsWindow = {
      actionSeq,
      startConsoleSeq: this.consoleSeq,
      startNetworkSeq: this.networkSeq,
      tracked: new Set(),
      startedAt: Date.now(),
    };
    this.activeWindows.add(window);
    return window;
  }

  endActionWindow(window: ActionDiagnosticsWindow): void {
    this.activeWindows.delete(window);
  }

  /**
   * Wait for requests initiated during `window` (`fetch`, `xhr`, `document`, `script`) to settle
   * within `settleMs`. Returns immediately when `settleMs <= 0`, skips long-lived streaming/SSE
   * connections, and exits early after `150ms` of quiet if no tracked short requests remain.
   */
  async waitForSettle(
    window: ActionDiagnosticsWindow,
    settleMs: number,
    signal?: AbortSignal,
  ): Promise<SettledActionDiagnostics> {
    try {
      if (!(settleMs > 0) || signal?.aborted) {
        return this.summarizeWindow(window);
      }

      const deadline = Date.now() + settleMs;
      let lastEventAt = Date.now();
      await new Promise<void>((resolve) => {
        let finished = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const finish = () => {
          if (finished) return;
          finished = true;
          if (timer !== undefined) clearTimeout(timer);
          this.windowListeners.delete(onWindowEvent);
          signal?.removeEventListener("abort", finish);
          resolve();
        };

        const check = () => {
          if (finished) return;
          if (signal?.aborted) {
            finish();
            return;
          }
          const now = Date.now();
          const remaining = deadline - now;
          if (remaining <= 0) {
            finish();
            return;
          }
          const hasPending = [...window.tracked].some((req) => !req.settled);
          if (timer !== undefined) clearTimeout(timer);
          if (hasPending) {
            lastEventAt = now;
            timer = setTimeout(check, remaining);
          } else {
            const quietElapsed = now - lastEventAt;
            const quietRemaining = DEFAULT_SETTLE_QUIET_MS - quietElapsed;
            if (quietRemaining <= 0) {
              finish();
              return;
            }
            timer = setTimeout(check, Math.min(quietRemaining, remaining));
          }
        };

        const onWindowEvent = (resetQuietClock: boolean) => {
          if (resetQuietClock) {
            lastEventAt = Date.now();
          }
          check();
        };

        this.windowListeners.add(onWindowEvent);
        signal?.addEventListener("abort", finish, { once: true });
        check();
      });

      // Wait briefly for body previews on failed HTTP responses captured during this action.
      const previewPromises: Promise<void>[] = [];
      for (const req of window.tracked) {
        if (req.bodyPromise) previewPromises.push(req.bodyPromise);
      }
      if (previewPromises.length > 0 && !signal?.aborted) {
        let previewTimer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        try {
          await Promise.race([
            Promise.allSettled(previewPromises),
            new Promise<void>((resolve) => {
              previewTimer = setTimeout(resolve, BODY_PREVIEW_WAIT_MS);
              if (signal) {
                onAbort = resolve;
                signal.addEventListener("abort", onAbort, { once: true });
              }
            }),
          ]);
        } finally {
          if (previewTimer !== undefined) clearTimeout(previewTimer);
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        }
      }

      return this.summarizeWindow(window);
    } finally {
      this.activeWindows.delete(window);
    }
  }

  /** Fast synchronous error snapshot for mid-batch inspection without waiting for settle. */
  peekWindowErrors(window: ActionDiagnosticsWindow): SettledActionDiagnostics {
    return this.summarizeWindow(window);
  }

  private summarizeWindow(window: ActionDiagnosticsWindow): SettledActionDiagnostics {
    const failedRequests: SidebarBrowserNetworkSummaryItem[] = [];
    const pendingRequests: SidebarBrowserNetworkSummaryItem[] = [];
    const seenNetworkSeqs = new Set<number>();

    for (const req of window.tracked) {
      seenNetworkSeqs.add(req.item.seq);
      const snapshot = this.toPublicNetworkItem(req.item);
      if (!req.settled) {
        pendingRequests.push(snapshot);
      } else if (req.item.kind === "httpError" || req.item.kind === "networkFailure") {
        failedRequests.push(snapshot);
      }
    }

    // Include any non-tracked resource failures (e.g. failed subresource) recorded since window start.
    for (const entry of this.networkItems.values()) {
      if (entry.item.seq <= window.startNetworkSeq || seenNetworkSeqs.has(entry.item.seq)) continue;
      if (entry.item.kind === "httpError" || entry.item.kind === "networkFailure") {
        failedRequests.push(entry.item);
      }
    }

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    for (const entry of this.consoleItems.values()) {
      if (entry.item.seq <= window.startConsoleSeq) continue;
      if (entry.item.source === "pageerror" || entry.item.level === "pageerror") {
        pageErrors.push(entry.item.text);
      } else if (entry.item.level === "error") {
        consoleErrors.push(entry.item.text);
      }
    }

    return {
      settled: pendingRequests.length === 0,
      failedRequests,
      pendingRequests,
      pageErrors,
      consoleErrors,
    };
  }

  queryConsole(
    params: SidebarBrowserConsoleParams = {},
  ): DiagnosticsQueryResult<SidebarBrowserConsoleItem> {
    const sinceOpen = params.sinceOpen !== false;
    const level = params.level ?? "all";
    const matcher = buildMatcher(params.grep);
    const limit = Math.min(Math.max(1, params.limit ?? DEFAULT_QUERY_LIMIT), RING_CAPACITY);

    const filtered: SidebarBrowserConsoleItem[] = [];
    for (const entry of this.consoleItems.values()) {
      const item = entry.item;
      if (sinceOpen && item.seq <= this.openStartConsoleSeq) continue;
      if (
        params.sinceAction !== undefined &&
        (item.actionSeq === undefined || item.actionSeq < params.sinceAction)
      ) {
        continue;
      }
      if (level === "error" && item.level !== "error" && item.level !== "pageerror") continue;
      if (
        level === "warn" &&
        item.level !== "warn" &&
        item.level !== "error" &&
        item.level !== "pageerror"
      ) {
        continue;
      }
      if (matcher && !matcher(item.text)) continue;
      filtered.push(item);
    }

    const total = filtered.length;
    const bounded = applyByteAndCountBudget(filtered, limit, DEFAULT_QUERY_MAX_BYTES);
    return {
      items: bounded.items,
      total,
      truncated: bounded.truncated,
      logFile: this.consoleWriter.filePath,
    };
  }

  queryNetwork(
    params: SidebarBrowserNetworkParams = {},
  ): DiagnosticsQueryResult<SidebarBrowserNetworkSummaryItem> {
    const sinceOpen = params.sinceOpen !== false;
    const statusFilter = params.status ?? "all";
    const typeFilter =
      params.types && params.types.length > 0
        ? new Set(
            params.types.map((t) => {
              const lower = t.toLowerCase();
              return lower === "doc" ? "document" : lower;
            }),
          )
        : undefined;
    const matcher = buildMatcher(params.grep);
    const limit = Math.min(Math.max(1, params.limit ?? DEFAULT_QUERY_LIMIT), RING_CAPACITY);

    const filtered: SidebarBrowserNetworkSummaryItem[] = [];
    for (const entry of this.networkItems.values()) {
      const item = entry.item;
      if (sinceOpen && item.seq <= this.openStartNetworkSeq) continue;
      if (
        params.sinceAction !== undefined &&
        (item.actionSeq === undefined || item.actionSeq < params.sinceAction)
      ) {
        continue;
      }
      if (typeFilter && !typeFilter.has(item.resourceType.toLowerCase())) continue;
      if (statusFilter === "4xx") {
        if (item.status === undefined || item.status < 400 || item.status >= 500) continue;
      } else if (statusFilter === "5xx") {
        if (item.status === undefined || item.status < 500) continue;
      } else if (statusFilter === "failed") {
        if (item.kind !== "httpError" && item.kind !== "networkFailure") continue;
      }
      if (
        matcher &&
        !matcher(
          `${item.method} ${item.url} ${item.status ?? ""} ${item.failureText ?? ""} ${item.bodyPreview ?? ""}`,
        )
      ) {
        continue;
      }
      filtered.push(item);
    }

    const total = filtered.length;
    const bounded = applyByteAndCountBudget(filtered, limit, DEFAULT_QUERY_MAX_BYTES);
    return {
      items: bounded.items,
      total,
      truncated: bounded.truncated,
      logFile: this.networkWriter.filePath,
    };
  }

  errorCounts(sinceOpen = true): {
    consoleErrors: number;
    pageErrors: number;
    failedRequests: number;
  } {
    let consoleErrors = 0;
    let pageErrors = 0;
    let failedRequests = 0;
    for (const entry of this.consoleItems.values()) {
      if (sinceOpen && entry.item.seq <= this.openStartConsoleSeq) continue;
      if (entry.item.source === "pageerror" || entry.item.level === "pageerror") pageErrors += 1;
      else if (entry.item.level === "error") consoleErrors += 1;
    }
    for (const entry of this.networkItems.values()) {
      if (sinceOpen && entry.item.seq <= this.openStartNetworkSeq) continue;
      if (entry.item.kind === "httpError" || entry.item.kind === "networkFailure") {
        failedRequests += 1;
      }
    }
    return { consoleErrors, pageErrors, failedRequests };
  }

  async flush(): Promise<void> {
    await Promise.all([this.consoleWriter.flush(), this.networkWriter.flush()]);
  }

  dispose(): void {
    if (this.detached) return;
    this.detached = true;
    this.page.off("console", this.onConsole);
    this.page.off("pageerror", this.onPageError);
    this.page.off("request", this.onRequest);
    this.page.off("response", this.onResponse);
    this.page.off("requestfailed", this.onRequestFailed);
    this.inFlight.clear();
    this.activeWindows.clear();
    this.windowListeners.clear();
  }

  private rewriteUrl(url: string): string {
    return this.options.rewriteUrl ? this.options.rewriteUrl(url) : url;
  }

  private recordConsole(message: ConsoleMessage): void {
    const location = message.location();
    const item: SidebarBrowserConsoleItem = {
      seq: ++this.consoleSeq,
      ...(this.currentActionSeq === undefined ? {} : { actionSeq: this.currentActionSeq }),
      level: normalizeConsoleLevel(message.type()),
      source: "console",
      text: truncateChars(message.text(), MAX_CONSOLE_TEXT_CHARS),
      ...(location.url ? { url: this.rewriteUrl(location.url) } : {}),
      ...(location.lineNumber >= 0 ? { lineNumber: location.lineNumber } : {}),
      ...(location.columnNumber >= 0 ? { columnNumber: location.columnNumber } : {}),
      timestamp: Date.now(),
    };
    this.consoleItems.push({ item, openSeq: this.openSeq });
    this.consoleWriter.append(item);
  }

  private recordPageError(error: Error): void {
    const rawText = error.stack ? `${error.message}\n${error.stack}` : error.message;
    const item: SidebarBrowserConsoleItem = {
      seq: ++this.consoleSeq,
      ...(this.currentActionSeq === undefined ? {} : { actionSeq: this.currentActionSeq }),
      level: "pageerror",
      source: "pageerror",
      text: truncateChars(rawText || String(error), MAX_CONSOLE_TEXT_CHARS),
      timestamp: Date.now(),
    };
    this.consoleItems.push({ item, openSeq: this.openSeq });
    this.consoleWriter.append(item);
  }

  private recordRequest(request: Request): void {
    const resourceType = request.resourceType();
    const requestHeaders = typeof request.headers === "function" ? request.headers() : undefined;
    const isStreamingRequest = isStreamingRequestHeaders(requestHeaders);
    const record: TrackedRequest = {
      item: {
        seq: ++this.networkSeq,
        ...(this.currentActionSeq === undefined ? {} : { actionSeq: this.currentActionSeq }),
        method: request.method(),
        url: this.rewriteUrl(request.url()),
        resourceType,
        timestamp: Date.now(),
        kind: "pending",
      },
      startedAt: performance.now(),
      openSeq: this.openSeq,
      settled: false,
    };
    this.inFlight.set(request, record);
    if (TRACKED_SETTLE_RESOURCE_TYPES.has(resourceType) && !isStreamingRequest) {
      for (const window of this.activeWindows) {
        window.tracked.add(record);
      }
      this.notifyWindowListeners(true);
    }
  }

  private recordResponse(response: Response): void {
    const request = response.request();
    const record = this.inFlight.get(request);
    if (!record) return;
    this.inFlight.delete(request);

    const status = response.status();
    const responseHeaders = typeof response.headers === "function" ? response.headers() : undefined;
    const contentType = getHeaderIgnoreCase(responseHeaders, "content-type");
    const isError = status >= 400;
    const isStreamingResponse = !isError && (status === 101 || isStreamingContentType(contentType));

    record.item.status = status;
    record.item.ok = !isError;
    record.item.durationMs = Math.max(0, Math.round(performance.now() - record.startedAt));
    record.item.kind = isError ? "httpError" : "ok";
    record.settled = true;

    let wasTrackedInAnyWindow = false;
    for (const window of this.activeWindows) {
      if (isStreamingResponse) {
        if (window.tracked.delete(record)) {
          wasTrackedInAnyWindow = true;
        }
      } else if (window.tracked.has(record)) {
        wasTrackedInAnyWindow = true;
      } else if (isError && record.item.seq > window.startNetworkSeq) {
        // Ensure failed streaming/subresource requests still surface error body previews in the window.
        window.tracked.add(record);
      }
    }

    const finalize = () => {
      const publicItem = this.toPublicNetworkItem(record.item);
      this.networkItems.push({ item: publicItem, openSeq: record.openSeq });
      this.networkWriter.append(publicItem);
    };

    if (isError && isTextualContentType(contentType)) {
      record.bodyPromise = response
        .text()
        .then((body) => {
          const preview = truncateUtf8Bytes(body.trim(), MAX_BODY_PREVIEW_BYTES);
          if (preview.length > 0) record.item.bodyPreview = preview;
        })
        .catch(() => undefined)
        .finally(() => {
          finalize();
        });
    } else {
      finalize();
    }
    if (wasTrackedInAnyWindow) {
      this.notifyWindowListeners(!isStreamingResponse);
    }
  }

  private recordRequestFailed(request: Request): void {
    const record = this.inFlight.get(request);
    if (!record) return;
    this.inFlight.delete(request);

    record.item.ok = false;
    record.item.failureText = request.failure()?.errorText ?? "net::ERR_FAILED";
    record.item.durationMs = Math.max(0, Math.round(performance.now() - record.startedAt));
    record.item.kind = "networkFailure";
    record.settled = true;

    let wasTrackedInAnyWindow = false;
    for (const window of this.activeWindows) {
      if (window.tracked.has(record)) {
        wasTrackedInAnyWindow = true;
      }
    }

    const publicItem = this.toPublicNetworkItem(record.item);
    this.networkItems.push({ item: publicItem, openSeq: record.openSeq });
    this.networkWriter.append(publicItem);
    if (wasTrackedInAnyWindow) {
      this.notifyWindowListeners(true);
    }
  }

  private toPublicNetworkItem(item: TrackedRequest["item"]): SidebarBrowserNetworkSummaryItem {
    return {
      seq: item.seq,
      ...(item.actionSeq === undefined ? {} : { actionSeq: item.actionSeq }),
      method: item.method,
      url: item.url,
      resourceType: item.resourceType,
      ...(item.status === undefined ? {} : { status: item.status }),
      ...(item.ok === undefined ? {} : { ok: item.ok }),
      ...(item.failureText === undefined ? {} : { failureText: item.failureText }),
      ...(item.durationMs === undefined ? {} : { durationMs: item.durationMs }),
      ...(item.bodyPreview === undefined ? {} : { bodyPreview: item.bodyPreview }),
      timestamp: item.timestamp,
      kind: item.kind,
    };
  }

  private notifyWindowListeners(resetQuietClock: boolean): void {
    for (const listener of [...this.windowListeners]) {
      listener(resetQuietClock);
    }
  }
}

function applyByteAndCountBudget<T>(
  items: readonly T[],
  limit: number,
  maxBytes: number,
): { items: T[]; truncated: boolean } {
  const sliced = items.length > limit ? items.slice(items.length - limit) : [...items];
  let truncated = items.length > limit;
  const kept: T[] = [];
  let usedBytes = 0;
  // Keep the most recent entries within the byte budget.
  for (let i = sliced.length - 1; i >= 0; i -= 1) {
    const candidate = sliced[i]!;
    const bytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
    if (kept.length > 0 && usedBytes + bytes > maxBytes) {
      truncated = true;
      break;
    }
    kept.push(candidate);
    usedBytes += bytes;
  }
  kept.reverse();
  return { items: kept, truncated };
}
