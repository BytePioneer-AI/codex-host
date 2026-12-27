/**
 * Strict allowlisted `node:vm` execution sandbox for `run-code` (zero host objects/prototypes
 * exposed to guest code, JSON-cloned data returns, VM-realm errors, immediate abort revocation),
 * plus strict remote-peer loopback URL classification.
 */

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import * as vm from "node:vm";
import { imageSize } from "image-size";
import type { FrameLocator, Locator, Page } from "playwright-core";
import type {
  SidebarBrowserActionKind,
  SidebarBrowserDevicePreset,
  SidebarBrowserInlineFile,
  SidebarBrowserTargetRect,
  SidebarBrowserViewportMode,
} from "@codexhost/shared-contracts";
import type { RemoteLoopbackHost } from "./peer-port-forward-client.ts";
import { UserTakeoverError, type SidebarBrowserTab } from "./sidebar-browser-tab.ts";

export const DEFAULT_SANDBOX_ACTION_TIMEOUT_MS = 6_000;
const SANDBOX_BOUNDING_BOX_PROBE_MS = 120;

const SANDBOX_ACTION_FEEDBACK: Readonly<
  Record<string, { readonly kind: SidebarBrowserActionKind; readonly label: string }>
> = {
  click: { kind: "click", label: "Click element" },
  dblclick: { kind: "click", label: "Double-click element" },
  tap: { kind: "click", label: "Tap element" },
  hover: { kind: "hover", label: "Hover element" },
  fill: { kind: "fill", label: "Fill input" },
  clear: { kind: "fill", label: "Clear input" },
  type: { kind: "type", label: "Type text" },
  pressSequentially: { kind: "type", label: "Type text" },
  press: { kind: "press", label: "Press key" },
  check: { kind: "check", label: "Check option" },
  uncheck: { kind: "check", label: "Uncheck option" },
  setChecked: { kind: "check", label: "Toggle option" },
  selectOption: { kind: "select", label: "Select option" },
};

export type SandboxActionReporter = (
  kind: SidebarBrowserActionKind,
  text: string,
  targetRect?: SidebarBrowserTargetRect,
) => void;

type SandboxViewport = { readonly width: number; readonly height: number };

interface SandboxActionFeedback {
  readonly report: SandboxActionReporter;
  readonly page: Page;
  readonly getViewport?: (() => SandboxViewport) | undefined;
}

const isValidViewport = (v: SandboxViewport | null | undefined): v is SandboxViewport =>
  v != null && Number.isFinite(v.width) && Number.isFinite(v.height) && v.width > 0 && v.height > 0;

function resolveSandboxViewport(feedback: SandboxActionFeedback): SandboxViewport {
  const current = feedback.getViewport?.();
  if (isValidViewport(current)) return current;
  const fallback =
    typeof feedback.page.viewportSize === "function" ? feedback.page.viewportSize() : null;
  return isValidViewport(fallback) ? fallback : { width: 1280, height: 800 };
}

function toSandboxTargetRect(
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  feedback: SandboxActionFeedback,
): SidebarBrowserTargetRect | undefined {
  if (
    !Number.isFinite(box.x) ||
    !Number.isFinite(box.y) ||
    !Number.isFinite(box.width) ||
    !Number.isFinite(box.height) ||
    box.width <= 0 ||
    box.height <= 0
  ) {
    return undefined;
  }
  const { width: viewportWidth, height: viewportHeight } = resolveSandboxViewport(feedback);
  return {
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    viewportWidth,
    viewportHeight,
  };
}

const pointToSandboxTargetRect = (
  x: unknown,
  y: unknown,
  feedback: SandboxActionFeedback,
): SidebarBrowserTargetRect | undefined =>
  typeof x === "number" && typeof y === "number"
    ? toSandboxTargetRect({ x, y, width: 1, height: 1 }, feedback)
    : undefined;

async function probeSandboxLocatorRect(
  locator: Locator,
  feedback: SandboxActionFeedback,
  signal: AbortSignal,
): Promise<SidebarBrowserTargetRect | undefined> {
  if (signal.aborted || typeof locator.boundingBox !== "function") return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const boxPromise = Promise.resolve(
      locator.boundingBox({ timeout: SANDBOX_BOUNDING_BOX_PROBE_MS, signal }),
    );
    boxPromise.catch(() => undefined);
    const box = await new Promise<Awaited<ReturnType<Locator["boundingBox"]>>>((resolve) => {
      if (signal.aborted) {
        resolve(null);
        return;
      }
      onAbort = () => resolve(null);
      timer = setTimeout(() => resolve(null), SANDBOX_BOUNDING_BOX_PROBE_MS);
      signal.addEventListener("abort", onAbort, { once: true });
      boxPromise.then(resolve, () => resolve(null));
    });
    return box && !signal.aborted ? toSandboxTargetRect(box, feedback) : undefined;
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

export interface SandboxScreenshotRequest {
  readonly out?: string | undefined;
  readonly fullPage?: boolean | undefined;
  readonly signal: AbortSignal;
}

export interface SandboxScreenshotResult {
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly device: SidebarBrowserDevicePreset;
}

export interface PersistedTabScreenshot extends SandboxScreenshotResult {
  readonly inlineFile?: SidebarBrowserInlineFile | undefined;
}

export type SandboxViewportRequest =
  | { readonly device: "phone" | "desktop" }
  | { readonly viewportMode: "auto" }
  | { readonly viewport: { readonly width: number; readonly height: number } };

export interface SandboxViewportResult {
  readonly width: number;
  readonly height: number;
  readonly device: SidebarBrowserDevicePreset;
  readonly viewportMode: SidebarBrowserViewportMode;
}

export interface SandboxExecutionOptions {
  readonly code: string;
  readonly page: Page;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly assertActive: () => void;
  readonly captureScreenshot?:
    ((request: SandboxScreenshotRequest) => Promise<SandboxScreenshotResult>) | undefined;
  readonly setViewport?:
    | ((request: SandboxViewportRequest, signal: AbortSignal) => Promise<SandboxViewportResult>)
    | undefined;
  readonly getViewport?: (() => { readonly width: number; readonly height: number }) | undefined;
  readonly reportAction?: SandboxActionReporter | undefined;
}

export async function persistTabScreenshot(options: {
  readonly tab: SidebarBrowserTab;
  readonly png: Buffer;
  readonly isRemote: boolean;
  readonly out?: string | undefined;
  readonly includeInlineFile?: boolean | undefined;
}): Promise<PersistedTabScreenshot> {
  const { tab, png, isRemote, out, includeInlineFile } = options;
  const artifactsDir = resolve(tab.artifactsDirectory);
  let outPath: string;
  if (!isRemote && out !== undefined) {
    outPath = resolve(out);
  } else {
    const fileName = `shot-${Date.now()}-${randomUUID().slice(0, 8)}.png`;
    outPath = resolve(artifactsDir, fileName);
    const prefix = artifactsDir.endsWith(sep) ? artifactsDir : `${artifactsDir}${sep}`;
    if (!outPath.startsWith(prefix)) {
      throw new Error("Resolved screenshot path escaped tab artifacts directory");
    }
  }
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, png);

  const dims = imageSize(png);
  const viewport = tab.currentViewport();
  const inlineFile: SidebarBrowserInlineFile | undefined =
    includeInlineFile && isRemote
      ? {
          name: basename(outPath),
          encoding: "base64",
          content: png.toString("base64"),
          mediaType: "image/png",
        }
      : undefined;

  return {
    file: outPath,
    width: dims.width ?? viewport.width,
    height: dims.height ?? viewport.height,
    viewport: { width: viewport.width, height: viewport.height },
    device: tab.devicePreset,
    ...(inlineFile === undefined ? {} : { inlineFile }),
  };
}

export function createRunCodeSandboxCallbacks(options: {
  readonly tab: SidebarBrowserTab;
  readonly isRemote: boolean;
  readonly assertActive: () => void;
}): Pick<SandboxExecutionOptions, "captureScreenshot" | "setViewport"> {
  const { tab, isRemote, assertActive } = options;
  return {
    captureScreenshot: async ({ out, fullPage, signal }) => {
      assertActive();
      if (tab.pendingDialog !== undefined) {
        throw new Error(
          `Page is paused by a native ${tab.pendingDialog.type} dialog; handle it before capturing a screenshot.`,
        );
      }
      const png = await tab.captureScreenshot({ fullPage: fullPage === true, signal });
      assertActive();
      const persisted = await persistTabScreenshot({ tab, png, isRemote, out });
      assertActive();
      return {
        file: persisted.file,
        width: persisted.width,
        height: persisted.height,
        viewport: persisted.viewport,
        device: persisted.device,
      };
    },
    setViewport: async (request, signal) => {
      assertActive();
      await racePromiseWithAbort(tab.applyAgentViewport(request), signal, assertActive);
      assertActive();
      const viewport = tab.currentViewport();
      return {
        width: viewport.width,
        height: viewport.height,
        device: tab.devicePreset,
        viewportMode: tab.viewportMode,
      };
    },
  };
}

export interface SandboxExecutionResult {
  readonly value: unknown;
  readonly logs: readonly string[];
}

interface RealmHelpers {
  readonly cloneIntoVm: (value: unknown) => unknown;
  readonly createVmArray: (items: readonly unknown[]) => unknown;
  readonly createVmError: (message: string) => unknown;
  readonly createVmPromise: <T>(work: () => Promise<T>) => unknown;
  readonly wrapHostFn: (fn: (...args: unknown[]) => unknown) => unknown;
}

function toSafeCloneable(value: unknown, depth = 0): unknown {
  if (depth > 12) return undefined;
  if (value === null || value === undefined) return value;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return value;
  if (kind === "number") return Number.isFinite(value) ? value : null;
  if (kind === "bigint") return String(value);
  if (kind === "function" || kind === "symbol") return undefined;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    const limit = Math.min(value.length, 500);
    for (let i = 0; i < limit; i += 1) {
      out.push(toSafeCloneable(value[i], depth + 1));
    }
    return out;
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return Buffer.from(value).toString("base64");
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 200) break;
      const cloned = toSafeCloneable(v, depth + 1);
      if (cloned !== undefined) {
        out[k] = cloned;
        count += 1;
      }
    }
    return out;
  }
  return undefined;
}

function createRealmHelpers(
  context: vm.Context,
  onTakeoverError: (error: UserTakeoverError) => void,
): RealmHelpers {
  const vmJsonParse = vm.runInContext("JSON.parse", context) as (text: string) => unknown;
  const vmErrorCtor = vm.runInContext("Error", context) as new (message: string) => Error;
  const vmPromiseFactory = vm.runInContext(
    `(function(exec) { return new Promise(exec); })`,
    context,
  ) as (exec: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => void) => unknown;
  const vmFnWrapper = vm.runInContext(
    `(function(hostFn) {
      return function(...args) {
        return hostFn(...args);
      };
    })`,
    context,
  ) as (hostFn: (...args: unknown[]) => unknown) => unknown;
  const vmArrayFactory = vm.runInContext(
    `(function(length, getItem) {
      const out = [];
      for (let i = 0; i < length; i += 1) {
        out.push(getItem(i));
      }
      return out;
    })`,
    context,
  ) as (length: number, getItem: (index: number) => unknown) => unknown;

  const cloneIntoVm = (value: unknown): unknown => {
    if (value === undefined || value === null) return value;
    const kind = typeof value;
    if (kind === "string" || kind === "boolean") return value;
    if (kind === "number") return Number.isFinite(value) ? value : null;
    try {
      const json = JSON.stringify(toSafeCloneable(value));
      return json === undefined ? undefined : vmJsonParse(json);
    } catch {
      return undefined;
    }
  };

  const createVmError = (message: string): unknown => new vmErrorCtor(String(message));

  const toVmError = (error: unknown): unknown => {
    if (error instanceof UserTakeoverError) {
      onTakeoverError(error);
      return createVmError(error.message);
    }
    const msg = error instanceof Error ? error.message : String(error);
    return createVmError(msg);
  };

  const wrapHostFn = (fn: (...args: unknown[]) => unknown): unknown => {
    const guarded = (...args: unknown[]): unknown => {
      try {
        return fn(...args);
      } catch (error) {
        throw toVmError(error);
      }
    };
    return vmFnWrapper(guarded);
  };

  const createVmPromise = <T>(work: () => Promise<T>): unknown => {
    return vmPromiseFactory((resolve, reject) => {
      void Promise.resolve()
        .then(work)
        .then(
          (result) => resolve(result),
          (error) => reject(toVmError(error)),
        );
    });
  };

  const createVmArray = (items: readonly unknown[]): unknown =>
    vmArrayFactory(items.length, (index) => items[index]);

  return { cloneIntoVm, createVmArray, createVmError, createVmPromise, wrapHostFn };
}

function resolveDefaultActionTimeout(timeoutMs: number): number {
  return Math.max(1, Math.min(DEFAULT_SANDBOX_ACTION_TIMEOUT_MS, Math.floor(timeoutMs)));
}

function injectCallOptions(
  args: unknown[],
  optionsIndex: number,
  signal: AbortSignal,
  timeoutMs: number,
  useFastFailTimeout: boolean,
): unknown[] {
  const next = args.slice();
  while (next.length < optionsIndex) next.push(undefined);
  const existing = next[optionsIndex];
  const base =
    existing !== undefined && typeof existing === "object" && existing !== null
      ? { ...(existing as Record<string, unknown>) }
      : {};
  const maxTimeout = Math.max(1, Math.floor(timeoutMs));
  if (typeof base.timeout === "number" && Number.isFinite(base.timeout) && base.timeout > 0) {
    base.timeout = Math.min(maxTimeout, Math.floor(base.timeout));
  } else if (useFastFailTimeout) {
    base.timeout = resolveDefaultActionTimeout(maxTimeout);
  }
  base.signal = signal;
  next[optionsIndex] = base;
  return next;
}

function parseScreenshotOptions(raw: unknown): {
  readonly out?: string | undefined;
  readonly fullPage?: boolean | undefined;
} {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("page.screenshot(opts) expects an options object");
  }
  const opts = raw as { out?: unknown; fullPage?: unknown };
  let out: string | undefined;
  if (opts.out !== undefined) {
    if (typeof opts.out !== "string" || opts.out.trim().length === 0 || opts.out.includes("\0")) {
      throw new Error("page.screenshot({ out }) requires a non-empty file path string");
    }
    out = opts.out.trim();
  }
  let fullPage: boolean | undefined;
  if (opts.fullPage !== undefined) {
    if (typeof opts.fullPage !== "boolean") {
      throw new Error("page.screenshot({ fullPage }) requires a boolean");
    }
    fullPage = opts.fullPage;
  }
  return {
    ...(out === undefined ? {} : { out }),
    ...(fullPage === undefined ? {} : { fullPage }),
  };
}

function parseSetViewportTarget(target: unknown): SandboxViewportRequest {
  if (target === "phone") return { device: "phone" };
  if (target === "desktop") return { device: "desktop" };
  if (target === "auto") return { viewportMode: "auto" };
  if (typeof target === "object" && target !== null && !Array.isArray(target)) {
    const { width, height } = target as { width?: unknown; height?: unknown };
    if (
      typeof width === "number" &&
      Number.isFinite(width) &&
      Number.isInteger(width) &&
      width >= 1 &&
      width <= 4096 &&
      typeof height === "number" &&
      Number.isFinite(height) &&
      Number.isInteger(height) &&
      height >= 1 &&
      height <= 4096
    ) {
      return { viewport: { width, height } };
    }
    throw new Error(
      "page.setViewport({ width, height }) requires positive finite integers between 1 and 4096",
    );
  }
  throw new Error(
    'page.setViewport(target) expects "phone", "desktop", "auto", or { width, height }',
  );
}

function sanitizeWaitForFunctionOptions(
  raw: unknown,
  maxTimeoutMs: number,
  signal: AbortSignal,
): { polling?: number | "raf"; timeout?: number; signal: AbortSignal } {
  const out: { polling?: number | "raf"; timeout?: number; signal: AbortSignal } = { signal };
  if (typeof raw !== "object" || raw === null) return out;
  const opts = raw as Record<string, unknown>;
  if (
    opts.polling === "raf" ||
    (typeof opts.polling === "number" && Number.isFinite(opts.polling) && opts.polling > 0)
  ) {
    out.polling = opts.polling;
  }
  if (typeof opts.timeout === "number" && Number.isFinite(opts.timeout) && opts.timeout > 0) {
    out.timeout = Math.min(Math.max(1, Math.floor(maxTimeoutMs)), Math.floor(opts.timeout));
  }
  return out;
}

function sleepAbortable(
  ms: number,
  signal: AbortSignal,
  assertActive: () => void,
  maxWaitMs = 30_000,
): Promise<void> {
  assertActive();
  const bounded = Math.max(0, Math.min(maxWaitMs, Math.floor(ms)));
  if (bounded === 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new UserTakeoverError());
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      try {
        assertActive();
        resolve();
      } catch (error) {
        reject(error);
      }
    }, bounded);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function buildObject(entries: Record<string, unknown>): Record<string, unknown> {
  const obj = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(entries)) {
    obj[key] = value;
  }
  return Object.freeze(obj);
}

function sanitizePointOption(value: unknown): { x: number; y: number } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as { x?: unknown; y?: unknown };
  if (
    typeof record.x === "number" &&
    Number.isFinite(record.x) &&
    typeof record.y === "number" &&
    Number.isFinite(record.y)
  ) {
    return { x: record.x, y: record.y };
  }
  return undefined;
}

function sanitizeDragToOptions(
  raw: unknown,
  maxTimeoutMs: number,
  signal: AbortSignal,
): Parameters<Locator["dragTo"]>[1] {
  const boundedMax = Math.max(1, Math.floor(maxTimeoutMs));
  const out: NonNullable<Parameters<Locator["dragTo"]>[1]> = {
    timeout: resolveDefaultActionTimeout(boundedMax),
    signal,
  };
  if (typeof raw !== "object" || raw === null) return out;
  const opts = raw as Record<string, unknown>;
  if (typeof opts.force === "boolean") out.force = opts.force;
  if (typeof opts.noWaitAfter === "boolean") out.noWaitAfter = opts.noWaitAfter;
  if (typeof opts.trial === "boolean") out.trial = opts.trial;
  if (opts.scroll === "auto" || opts.scroll === "none") out.scroll = opts.scroll;
  if (typeof opts.steps === "number" && Number.isInteger(opts.steps) && opts.steps >= 1) {
    out.steps = Math.min(200, opts.steps);
  }
  if (typeof opts.timeout === "number" && Number.isFinite(opts.timeout) && opts.timeout > 0) {
    out.timeout = Math.min(boundedMax, Math.floor(opts.timeout));
  }
  const sourcePosition = sanitizePointOption(opts.sourcePosition);
  if (sourcePosition !== undefined) out.sourcePosition = sourcePosition;
  const targetPosition = sanitizePointOption(opts.targetPosition);
  if (targetPosition !== undefined) out.targetPosition = targetPosition;
  return out;
}

function createWhitelistedLocator(
  locator: Locator,
  signal: AbortSignal,
  timeoutMs: number,
  assertActive: () => void,
  realm: RealmHelpers,
  locatorRegistry: WeakMap<object, Locator>,
  actionFeedback: SandboxActionFeedback | undefined,
): Record<string, unknown> {
  const asyncAction = (
    method: string,
    signalOptIdx: number | undefined,
    cloneResult = true,
    fastFailTimeout = false,
  ): unknown =>
    realm.wrapHostFn((...args: unknown[]) =>
      realm.createVmPromise(async () => {
        assertActive();
        const fn = (locator as unknown as Record<string, unknown>)[method];
        if (typeof fn !== "function") {
          throw new Error(`Unsupported locator method: ${method}`);
        }
        const feedback = SANDBOX_ACTION_FEEDBACK[method];
        if (actionFeedback !== undefined && feedback !== undefined) {
          const rect = await probeSandboxLocatorRect(locator, actionFeedback, signal);
          assertActive();
          actionFeedback.report(feedback.kind, feedback.label, rect);
        }
        const callArgs =
          signalOptIdx === undefined
            ? args
            : injectCallOptions(args, signalOptIdx, signal, timeoutMs, fastFailTimeout);
        const result = await racePromiseWithAbort(
          (fn as (...a: unknown[]) => Promise<unknown>).apply(locator, callArgs),
          signal,
          assertActive,
        );
        assertActive();
        return cloneResult ? realm.cloneIntoVm(result) : undefined;
      }),
    );

  const chainLocator = (method: string): unknown =>
    realm.wrapHostFn((...args: unknown[]) => {
      assertActive();
      const fn = (locator as unknown as Record<string, unknown>)[method];
      if (typeof fn !== "function") {
        throw new Error(`Unsupported locator method: ${method}`);
      }
      const next = (fn as (...a: unknown[]) => Locator).apply(locator, args);
      return createWhitelistedLocator(
        next,
        signal,
        timeoutMs,
        assertActive,
        realm,
        locatorRegistry,
        actionFeedback,
      );
    });

  const combineLocator = (method: "or" | "and"): unknown =>
    realm.wrapHostFn((other: unknown) => {
      assertActive();
      const otherLocator =
        typeof other === "object" && other !== null ? locatorRegistry.get(other) : undefined;
      if (otherLocator === undefined) {
        throw new Error(
          `locator.${method}(other) requires a locator created from the same sandbox page`,
        );
      }
      return createWhitelistedLocator(
        locator[method](otherLocator),
        signal,
        timeoutMs,
        assertActive,
        realm,
        locatorRegistry,
        actionFeedback,
      );
    });

  const proxy = buildObject({
    // Chained locators (allowlisted only — never exposes `.page()`, `.context()`, or raw handles)
    locator: chainLocator("locator"),
    getByRole: chainLocator("getByRole"),
    getByText: chainLocator("getByText"),
    getByLabel: chainLocator("getByLabel"),
    getByPlaceholder: chainLocator("getByPlaceholder"),
    getByAltText: chainLocator("getByAltText"),
    getByTitle: chainLocator("getByTitle"),
    getByTestId: chainLocator("getByTestId"),
    first: chainLocator("first"),
    last: chainLocator("last"),
    nth: chainLocator("nth"),
    filter: chainLocator("filter"),
    or: combineLocator("or"),
    and: combineLocator("and"),
    all: realm.wrapHostFn(() =>
      realm.createVmPromise(async () => {
        assertActive();
        const items = await racePromiseWithAbort(locator.all(), signal, assertActive);
        assertActive();
        const wrapped = items.map((item) =>
          createWhitelistedLocator(
            item,
            signal,
            timeoutMs,
            assertActive,
            realm,
            locatorRegistry,
            actionFeedback,
          ),
        );
        return realm.createVmArray(wrapped);
      }),
    ),
    frameLocator: realm.wrapHostFn((selector: unknown) => {
      assertActive();
      return createWhitelistedFrameLocator(
        locator.frameLocator(String(selector)),
        signal,
        timeoutMs,
        assertActive,
        realm,
        locatorRegistry,
        actionFeedback,
      );
    }),
    // Actions with AbortSignal propagation and fast-fail default timeout
    click: asyncAction("click", 0, false, true),
    dblclick: asyncAction("dblclick", 0, false, true),
    dragTo: realm.wrapHostFn((target: unknown, opts?: unknown) =>
      realm.createVmPromise(async () => {
        assertActive();
        const targetLocator =
          typeof target === "object" && target !== null ? locatorRegistry.get(target) : undefined;
        if (targetLocator === undefined) {
          throw new Error(
            "locator.dragTo(target) requires a target locator created from the same sandbox page",
          );
        }
        let toRect: SidebarBrowserTargetRect | undefined;
        if (actionFeedback !== undefined) {
          const fromRect = await probeSandboxLocatorRect(locator, actionFeedback, signal);
          toRect = await probeSandboxLocatorRect(targetLocator, actionFeedback, signal);
          assertActive();
          actionFeedback.report("drag", "Drag element", fromRect);
        }
        const safeOpts = sanitizeDragToOptions(opts, timeoutMs, signal);
        await racePromiseWithAbort(locator.dragTo(targetLocator, safeOpts), signal, assertActive);
        assertActive();
        if (actionFeedback !== undefined && toRect !== undefined) {
          actionFeedback.report("drag", "Drop element", toRect);
        }
      }),
    ),
    fill: asyncAction("fill", 1, false, true),
    type: asyncAction("type", 1, false, true),
    pressSequentially: asyncAction("pressSequentially", 1, false, true),
    press: asyncAction("press", 1, false, true),
    hover: asyncAction("hover", 0, false, true),
    focus: asyncAction("focus", 0, false, true),
    blur: asyncAction("blur", 0, false, true),
    clear: asyncAction("clear", 0, false, true),
    check: asyncAction("check", 0, false, true),
    uncheck: asyncAction("uncheck", 0, false, true),
    setChecked: asyncAction("setChecked", 1, false, true),
    selectOption: asyncAction("selectOption", 1, true, true),
    selectText: asyncAction("selectText", 0, false, true),
    tap: asyncAction("tap", 0, false, true),
    scrollIntoViewIfNeeded: asyncAction("scrollIntoViewIfNeeded", 0, false, true),
    waitFor: asyncAction("waitFor", 0, false, false),
    // Data inspection (strictly JSON-cloned into VM)
    count: asyncAction("count", undefined, true, false),
    innerText: asyncAction("innerText", 0, true, true),
    innerHTML: asyncAction("innerHTML", 0, true, true),
    textContent: asyncAction("textContent", 0, true, true),
    allInnerTexts: asyncAction("allInnerTexts", undefined, true, false),
    allTextContents: asyncAction("allTextContents", undefined, true, false),
    inputValue: asyncAction("inputValue", 0, true, true),
    getAttribute: asyncAction("getAttribute", 1, true, true),
    isVisible: asyncAction("isVisible", 0, true, true),
    isHidden: asyncAction("isHidden", 0, true, true),
    isEnabled: asyncAction("isEnabled", 0, true, true),
    isDisabled: asyncAction("isDisabled", 0, true, true),
    isEditable: asyncAction("isEditable", 0, true, true),
    isChecked: asyncAction("isChecked", 0, true, true),
    boundingBox: asyncAction("boundingBox", 0, true, true),
    ariaSnapshot: asyncAction("ariaSnapshot", 0, true, false),
    evaluate: asyncAction("evaluate", undefined, true, false),
    evaluateAll: asyncAction("evaluateAll", undefined, true, false),
  });
  locatorRegistry.set(proxy, locator);
  return proxy;
}

function createWhitelistedFrameLocator(
  frameLocator: FrameLocator,
  signal: AbortSignal,
  timeoutMs: number,
  assertActive: () => void,
  realm: RealmHelpers,
  locatorRegistry: WeakMap<object, Locator>,
  actionFeedback: SandboxActionFeedback | undefined,
): Record<string, unknown> {
  const chainLocator = (method: string): unknown =>
    realm.wrapHostFn((...args: unknown[]) => {
      assertActive();
      const fn = (frameLocator as unknown as Record<string, unknown>)[method];
      if (typeof fn !== "function") {
        throw new Error(`Unsupported frameLocator method: ${method}`);
      }
      const next = (fn as (...a: unknown[]) => Locator).apply(frameLocator, args);
      return createWhitelistedLocator(
        next,
        signal,
        timeoutMs,
        assertActive,
        realm,
        locatorRegistry,
        actionFeedback,
      );
    });

  return buildObject({
    locator: chainLocator("locator"),
    getByRole: chainLocator("getByRole"),
    getByText: chainLocator("getByText"),
    getByLabel: chainLocator("getByLabel"),
    getByPlaceholder: chainLocator("getByPlaceholder"),
    getByAltText: chainLocator("getByAltText"),
    getByTitle: chainLocator("getByTitle"),
    getByTestId: chainLocator("getByTestId"),
    frameLocator: realm.wrapHostFn((selector: unknown) => {
      assertActive();
      return createWhitelistedFrameLocator(
        frameLocator.frameLocator(String(selector)),
        signal,
        timeoutMs,
        assertActive,
        realm,
        locatorRegistry,
        actionFeedback,
      );
    }),
  });
}

function createWhitelistedKeyboard(
  page: Page,
  signal: AbortSignal,
  assertActive: () => void,
  realm: RealmHelpers,
): Record<string, unknown> {
  const kb = page.keyboard;
  return buildObject({
    press: realm.wrapHostFn((key: unknown, opts?: unknown) =>
      realm.createVmPromise(async () => {
        assertActive();
        await kb.press(
          String(key),
          opts && typeof opts === "object" ? (opts as { delay?: number }) : undefined,
        );
        assertActive();
      }),
    ),
    down: realm.wrapHostFn((key: unknown) =>
      realm.createVmPromise(async () => {
        assertActive();
        await kb.down(String(key));
        assertActive();
      }),
    ),
    up: realm.wrapHostFn((key: unknown) =>
      realm.createVmPromise(async () => {
        assertActive();
        await kb.up(String(key));
        assertActive();
      }),
    ),
    insertText: realm.wrapHostFn((text: unknown) =>
      realm.createVmPromise(async () => {
        assertActive();
        await kb.insertText(String(text));
        assertActive();
      }),
    ),
    type: realm.wrapHostFn((text: unknown, opts?: unknown) =>
      realm.createVmPromise(async () => {
        assertActive();
        const chars = Array.from(String(text ?? ""));
        const delayMs =
          opts &&
          typeof opts === "object" &&
          typeof (opts as { delay?: unknown }).delay === "number"
            ? Math.max(0, Math.min(2000, (opts as { delay: number }).delay))
            : 0;
        for (const ch of chars) {
          assertActive();
          await kb.type(ch);
          if (delayMs > 0) {
            await sleepAbortable(delayMs, signal, assertActive);
          }
        }
        assertActive();
      }),
    ),
  });
}

function createWhitelistedMouse(
  page: Page,
  assertActive: () => void,
  realm: RealmHelpers,
  actionFeedback: SandboxActionFeedback | undefined,
): Record<string, unknown> {
  const mouse = page.mouse;
  const callMouse = (method: "move" | "click" | "dblclick" | "down" | "up" | "wheel"): unknown =>
    realm.wrapHostFn((...args: unknown[]) =>
      realm.createVmPromise(async () => {
        assertActive();
        if (actionFeedback !== undefined) {
          if (method === "click" || method === "dblclick") {
            actionFeedback.report(
              "click",
              method === "dblclick" ? "Double-click point" : "Click point",
              pointToSandboxTargetRect(args[0], args[1], actionFeedback),
            );
          } else if (method === "move") {
            actionFeedback.report(
              "hover",
              "Move pointer",
              pointToSandboxTargetRect(args[0], args[1], actionFeedback),
            );
          } else if (method === "wheel") {
            actionFeedback.report("scroll", "Scroll page");
          }
        }
        await (mouse[method] as (...a: unknown[]) => Promise<void>)(...args);
        assertActive();
      }),
    );

  return buildObject({
    move: callMouse("move"),
    click: callMouse("click"),
    dblclick: callMouse("dblclick"),
    down: callMouse("down"),
    up: callMouse("up"),
    wheel: callMouse("wheel"),
  });
}

function createWhitelistedPage(
  page: Page,
  signal: AbortSignal,
  timeoutMs: number,
  assertActive: () => void,
  realm: RealmHelpers,
  callbacks: Pick<
    SandboxExecutionOptions,
    "captureScreenshot" | "setViewport" | "getViewport" | "reportAction"
  >,
): Record<string, unknown> {
  const locatorRegistry = new WeakMap<object, Locator>();
  const actionFeedback: SandboxActionFeedback | undefined =
    callbacks.reportAction === undefined
      ? undefined
      : { report: callbacks.reportAction, page, getViewport: callbacks.getViewport };
  const asyncAction = (
    method: string,
    signalOptIdx: number | undefined,
    cloneResult = true,
    fastFailTimeout = false,
  ): unknown =>
    realm.wrapHostFn((...args: unknown[]) =>
      realm.createVmPromise(async () => {
        assertActive();
        const fn = (page as unknown as Record<string, unknown>)[method];
        if (typeof fn !== "function") {
          throw new Error(`Unsupported page method: ${method}`);
        }
        if (actionFeedback !== undefined) {
          if (method === "goto" && typeof args[0] === "string") {
            actionFeedback.report("navigate", `Opening ${args[0]}`);
          } else {
            const feedback = SANDBOX_ACTION_FEEDBACK[method];
            if (feedback !== undefined && typeof args[0] === "string") {
              let rect: SidebarBrowserTargetRect | undefined;
              try {
                const raw = typeof page.locator === "function" ? page.locator(args[0]) : undefined;
                const target =
                  raw !== undefined && typeof raw.first === "function" ? raw.first() : raw;
                if (target !== undefined) {
                  rect = await probeSandboxLocatorRect(target, actionFeedback, signal);
                }
              } catch {
                rect = undefined;
              }
              assertActive();
              actionFeedback.report(feedback.kind, feedback.label, rect);
            }
          }
        }
        const callArgs =
          signalOptIdx === undefined
            ? args
            : injectCallOptions(args, signalOptIdx, signal, timeoutMs, fastFailTimeout);
        const result = await racePromiseWithAbort(
          (fn as (...a: unknown[]) => Promise<unknown>).apply(page, callArgs),
          signal,
          assertActive,
        );
        assertActive();
        return cloneResult ? realm.cloneIntoVm(result) : undefined;
      }),
    );

  const locatorFactory = (method: string): unknown =>
    realm.wrapHostFn((...args: unknown[]) => {
      assertActive();
      const fn = (page as unknown as Record<string, unknown>)[method];
      if (typeof fn !== "function") {
        throw new Error(`Unsupported page locator factory: ${method}`);
      }
      const next = (fn as (...a: unknown[]) => Locator).apply(page, args);
      return createWhitelistedLocator(
        next,
        signal,
        timeoutMs,
        assertActive,
        realm,
        locatorRegistry,
        actionFeedback,
      );
    });

  return buildObject({
    // Navigation & basic page info
    url: realm.wrapHostFn(() => {
      assertActive();
      return realm.cloneIntoVm(page.url());
    }),
    title: asyncAction("title", undefined, true, false),
    content: asyncAction("content", undefined, true, false),
    viewportSize: realm.wrapHostFn(() => {
      assertActive();
      return realm.cloneIntoVm(page.viewportSize());
    }),
    setViewport: realm.wrapHostFn((target: unknown) =>
      realm.createVmPromise(async () => {
        assertActive();
        if (callbacks.setViewport === undefined) {
          throw new Error("page.setViewport is unavailable in this sandbox context");
        }
        const request = parseSetViewportTarget(target);
        const result = await callbacks.setViewport(request, signal);
        assertActive();
        return realm.cloneIntoVm(result);
      }),
    ),
    screenshot: realm.wrapHostFn((opts?: unknown) =>
      realm.createVmPromise(async () => {
        assertActive();
        if (callbacks.captureScreenshot === undefined) {
          throw new Error("page.screenshot is unavailable in this sandbox context");
        }
        const parsed = parseScreenshotOptions(opts);
        const result = await callbacks.captureScreenshot({ ...parsed, signal });
        assertActive();
        return realm.cloneIntoVm(result);
      }),
    ),
    goto: asyncAction("goto", 1, false, false),
    reload: asyncAction("reload", 0, false, false),
    goBack: asyncAction("goBack", 0, false, false),
    goForward: asyncAction("goForward", 0, false, false),
    // Allowlisted locator / frame factories
    locator: locatorFactory("locator"),
    getByRole: locatorFactory("getByRole"),
    getByText: locatorFactory("getByText"),
    getByLabel: locatorFactory("getByLabel"),
    getByPlaceholder: locatorFactory("getByPlaceholder"),
    getByAltText: locatorFactory("getByAltText"),
    getByTitle: locatorFactory("getByTitle"),
    getByTestId: locatorFactory("getByTestId"),
    getByRef: locatorFactory("getByRef"),
    frameLocator: realm.wrapHostFn((selector: unknown) => {
      assertActive();
      return createWhitelistedFrameLocator(
        page.frameLocator(String(selector)),
        signal,
        timeoutMs,
        assertActive,
        realm,
        locatorRegistry,
        actionFeedback,
      );
    }),
    // Input devices
    keyboard: createWhitelistedKeyboard(page, signal, assertActive, realm),
    mouse: createWhitelistedMouse(page, assertActive, realm, actionFeedback),
    // Direct selector actions (all propagate AbortSignal with fast-fail default timeout)
    click: asyncAction("click", 1, false, true),
    dblclick: asyncAction("dblclick", 1, false, true),
    fill: asyncAction("fill", 2, false, true),
    type: asyncAction("type", 2, false, true),
    press: asyncAction("press", 2, false, true),
    hover: asyncAction("hover", 1, false, true),
    focus: asyncAction("focus", 1, false, true),
    check: asyncAction("check", 1, false, true),
    uncheck: asyncAction("uncheck", 1, false, true),
    setChecked: asyncAction("setChecked", 2, false, true),
    selectOption: asyncAction("selectOption", 2, true, true),
    tap: asyncAction("tap", 1, false, true),
    // Inspection & waits (strictly JSON-cloned; no raw Response/JSHandle/Context exposure)
    innerText: asyncAction("innerText", 1, true, true),
    innerHTML: asyncAction("innerHTML", 1, true, true),
    textContent: asyncAction("textContent", 1, true, true),
    inputValue: asyncAction("inputValue", 1, true, true),
    getAttribute: asyncAction("getAttribute", 2, true, true),
    isVisible: asyncAction("isVisible", 1, true, true),
    isHidden: asyncAction("isHidden", 1, true, true),
    isEnabled: asyncAction("isEnabled", 1, true, true),
    isDisabled: asyncAction("isDisabled", 1, true, true),
    isEditable: asyncAction("isEditable", 1, true, true),
    isChecked: asyncAction("isChecked", 1, true, true),
    ariaSnapshot: asyncAction("ariaSnapshot", 0, true, false),
    ariaSnapshotJSON: asyncAction("ariaSnapshotJSON", 0, true, false),
    evaluate: asyncAction("evaluate", undefined, true, false),
    waitForLoadState: asyncAction("waitForLoadState", 1, false, false),
    waitForURL: asyncAction("waitForURL", 1, false, false),
    waitForFunction: realm.wrapHostFn((fnOrExpr: unknown, arg?: unknown, opts?: unknown) =>
      realm.createVmPromise(async () => {
        assertActive();
        if (typeof fnOrExpr !== "function" && typeof fnOrExpr !== "string") {
          throw new Error("page.waitForFunction expects a function or string expression");
        }
        const safeOpts = sanitizeWaitForFunctionOptions(opts, timeoutMs, signal);
        const handle = await racePromiseWithAbort(
          page.waitForFunction(
            fnOrExpr as Parameters<Page["waitForFunction"]>[0],
            toSafeCloneable(arg),
            safeOpts,
          ),
          signal,
          assertActive,
        );
        let cloned: unknown;
        try {
          if (handle && typeof (handle as { jsonValue?: unknown }).jsonValue === "function") {
            cloned = await (handle as { jsonValue: () => Promise<unknown> })
              .jsonValue()
              .catch(() => undefined);
          } else {
            cloned = handle;
          }
        } finally {
          if (handle && typeof (handle as { dispose?: unknown }).dispose === "function") {
            await (handle as { dispose: () => Promise<void> }).dispose().catch(() => undefined);
          }
        }
        assertActive();
        return realm.cloneIntoVm(cloned);
      }),
    ),
    waitForSelector: realm.wrapHostFn((selector: unknown, opts?: unknown) =>
      realm.createVmPromise(async () => {
        assertActive();
        const safeOpts =
          opts && typeof opts === "object" ? { ...(opts as Record<string, unknown>) } : {};
        if (
          typeof safeOpts.timeout === "number" &&
          Number.isFinite(safeOpts.timeout) &&
          safeOpts.timeout > 0
        ) {
          safeOpts.timeout = Math.min(
            Math.max(1, Math.floor(timeoutMs)),
            Math.floor(safeOpts.timeout),
          );
        }
        await racePromiseWithAbort(
          page
            .locator(String(selector))
            .first()
            .waitFor({ ...safeOpts, signal }),
          signal,
          assertActive,
        );
        assertActive();
      }),
    ),
    waitForTimeout: realm.wrapHostFn((ms: unknown) =>
      realm.createVmPromise(() =>
        sleepAbortable(
          typeof ms === "number" && Number.isFinite(ms) ? ms : 0,
          signal,
          assertActive,
          Math.max(30_000, Math.min(120_000, timeoutMs)),
        ),
      ),
    ),
  });
}

function racePromiseWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  assertActive: () => void,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new UserTakeoverError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new UserTakeoverError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        try {
          assertActive();
          resolve(value);
        } catch (error) {
          reject(error);
        }
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function raceWithTimeoutAndSignal<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
  }
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      const err = new Error(`run-code timed out after ${timeoutMs}ms`);
      err.name = "TimeoutError";
      reject(err);
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function buildWrappedSandboxSource(trimmed: string): string {
  const isArrow = /^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/u.test(trimmed);
  if (isArrow) {
    return `"use strict";\n(async (page, signal) => {\n  const __fn = (${trimmed});\n  return await __fn(page, signal);\n})(page, signal);`;
  }
  if (/^(?:async\s+)?function\b/u.test(trimmed)) {
    const candidate = trimmed.replace(/;+\s*$/u, "").trimEnd();
    if (candidate.endsWith("}")) {
      try {
        // Accept single function expressions (`function(page) {}`, `async function run(page) {}`)
        // while keeping multi-statement scripts (`function helper() {}\nreturn helper();`) as bodies.
        new vm.Script(`"use strict";\nconst __fn = (${candidate});`);
        return `"use strict";\n(async (page, signal) => {\n  const __fn = (${candidate});\n  return await __fn(page, signal);\n})(page, signal);`;
      } catch {
        // Fall through to statement-body wrapping.
      }
    }
  }
  return `"use strict";\n(async (page, signal) => {\n${trimmed}\n})(page, signal);`;
}

/**
 * Execute user-provided `run-code` script inside a strict allowlisted `node:vm` context.
 * No host prototypes, Playwright handles, `process`, `require`, `Buffer`, `eval`, or `Function`
 * can cross into the guest realm; all page actions propagate `signal` and re-verify `assertActive`.
 */
export async function executeInBrowserSandbox(
  options: SandboxExecutionOptions,
): Promise<SandboxExecutionResult> {
  options.assertActive();

  const logs: string[] = [];
  let observedTakeoverError: UserTakeoverError | undefined;

  const sandbox = Object.create(null) as Record<string, unknown>;
  const context = vm.createContext(sandbox, {
    name: "codexhost-sidebar-browser-sandbox",
    codeGeneration: { strings: false, wasm: false },
  });

  const realm = createRealmHelpers(context, (err) => {
    observedTakeoverError = err;
  });

  const pushLog = (level: string, args: unknown[]) => {
    if (logs.length >= 100) return;
    const text = args
      .map((item) => {
        if (typeof item === "string") return item;
        try {
          return JSON.stringify(toSafeCloneable(item));
        } catch {
          return String(item);
        }
      })
      .join(" ");
    logs.push(`[${level}] ${text.slice(0, 512)}`);
  };

  const safeConsole = buildObject({
    log: realm.wrapHostFn((...args: unknown[]) => pushLog("log", args)),
    info: realm.wrapHostFn((...args: unknown[]) => pushLog("info", args)),
    warn: realm.wrapHostFn((...args: unknown[]) => pushLog("warn", args)),
    error: realm.wrapHostFn((...args: unknown[]) => pushLog("error", args)),
    debug: realm.wrapHostFn((...args: unknown[]) => pushLog("debug", args)),
  });

  const safeSignal = buildObject({
    isAborted: realm.wrapHostFn(() => options.signal.aborted),
  });
  Object.defineProperty(sandbox, "signal", {
    value: Object.freeze(
      Object.create(null, {
        aborted: {
          enumerable: true,
          get: realm.wrapHostFn(() => options.signal.aborted) as () => boolean,
        },
        isAborted: {
          enumerable: true,
          value: safeSignal.isAborted,
        },
      }),
    ),
    enumerable: true,
    writable: false,
    configurable: false,
  });

  sandbox.page = createWhitelistedPage(
    options.page,
    options.signal,
    options.timeoutMs,
    options.assertActive,
    realm,
    {
      captureScreenshot: options.captureScreenshot,
      setViewport: options.setViewport,
      getViewport: options.getViewport,
      reportAction: options.reportAction,
    },
  );
  sandbox.console = safeConsole;
  sandbox.URL = realm.wrapHostFn((input: unknown, base?: unknown) => {
    const parsed =
      base === undefined ? new URL(String(input)) : new URL(String(input), String(base));
    return realm.cloneIntoVm({
      href: parsed.href,
      origin: parsed.origin,
      protocol: parsed.protocol,
      host: parsed.host,
      hostname: parsed.hostname,
      port: parsed.port,
      pathname: parsed.pathname,
      search: parsed.search,
      hash: parsed.hash,
    });
  });

  const trimmed = options.code.trim();
  const wrappedSource = buildWrappedSandboxSource(trimmed);

  const script = new vm.Script(wrappedSource, { filename: "sidebar-browser-run-code.js" });
  const executionPromise = Promise.resolve(
    script.runInContext(context, {
      timeout: Math.max(100, options.timeoutMs),
      breakOnSigint: false,
    }),
  );

  try {
    const rawValue = await racePromiseWithAbort(
      executionPromise,
      options.signal,
      options.assertActive,
    );
    return { value: toSafeCloneable(rawValue), logs };
  } catch (error) {
    if (observedTakeoverError !== undefined) {
      throw observedTakeoverError;
    }
    throw error;
  }
}

export type RemotePeerLoopbackClassification =
  | { readonly kind: "external" }
  | {
      readonly kind: "forwardable";
      readonly parsed: URL;
      readonly remoteHost: RemoteLoopbackHost;
      readonly remotePort: number;
    }
  | {
      readonly kind: "rejected";
      readonly code: "INVALID_ARGUMENT" | "FORWARD_FAILED";
      readonly message: string;
    };

function normalizeHostname(rawHostname: string): string {
  let host = rawHostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

function isLocalOrLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "0.0.0.0" || host === "::" || host === "0:0:0:0:0:0:0:0") return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (/^127(?:\.\d{1,3}){3}$/u.test(host)) return true;
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice("::ffff:".length);
    if (
      mapped === "0.0.0.0" ||
      /^127(?:\.\d{1,3}){3}$/u.test(mapped) ||
      /^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/u.test(mapped) ||
      mapped === "0:0"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Strict classifier for URLs opened on behalf of a remote Peer.
 * Guarantees no loopback or local-interface variant can ever bypass port forwarding and fall back
 * to the Hub machine's own localhost/local ports.
 */
export function classifyRemotePeerUrl(parsed: URL): RemotePeerLoopbackClassification {
  const host = normalizeHostname(parsed.hostname);
  if (!isLocalOrLoopbackHost(host)) {
    return { kind: "external" };
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return {
      kind: "rejected",
      code: "INVALID_ARGUMENT",
      message: "Remote peer loopback URLs with embedded credentials are not supported.",
    };
  }

  const remoteHost: RemoteLoopbackHost | undefined =
    host === "localhost"
      ? "localhost"
      : host === "127.0.0.1"
        ? "127.0.0.1"
        : host === "::1"
          ? "::1"
          : undefined;
  if (remoteHost === undefined) {
    return {
      kind: "rejected",
      code: "FORWARD_FAILED",
      message: `Remote peer local host "${parsed.hostname}" cannot be forwarded safely; refusing to fall back to Hub localhost.`,
    };
  }

  const remotePort = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === "https:"
      ? 443
      : 80;
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    return {
      kind: "rejected",
      code: "INVALID_ARGUMENT",
      message: `Invalid remote peer loopback port in URL: ${parsed.href}`,
    };
  }

  return {
    kind: "forwardable",
    parsed,
    remoteHost,
    remotePort,
  };
}
