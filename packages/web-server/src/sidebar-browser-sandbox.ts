/**
 * Strict allowlisted `node:vm` execution sandbox for `run-code` (zero host objects/prototypes
 * exposed to guest code, JSON-cloned data returns, VM-realm errors, immediate abort revocation),
 * plus strict remote-peer loopback URL classification.
 */

import * as vm from "node:vm";
import type { FrameLocator, Locator, Page } from "playwright-core";
import type { RemoteLoopbackHost } from "./peer-port-forward-client.ts";
import { UserTakeoverError } from "./sidebar-browser-tab.ts";

export interface SandboxExecutionOptions {
  readonly code: string;
  readonly page: Page;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly assertActive: () => void;
}

export interface SandboxExecutionResult {
  readonly value: unknown;
  readonly logs: readonly string[];
}

interface RealmHelpers {
  readonly cloneIntoVm: (value: unknown) => unknown;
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
    return value.slice(0, 500).map((item) => toSafeCloneable(item, depth + 1));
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

  return { cloneIntoVm, createVmError, createVmPromise, wrapHostFn };
}

function injectSignalOption(args: unknown[], optionsIndex: number, signal: AbortSignal): unknown[] {
  const next = args.slice();
  while (next.length < optionsIndex) next.push(undefined);
  const existing = next[optionsIndex];
  if (existing !== undefined && typeof existing === "object" && existing !== null) {
    next[optionsIndex] = { ...(existing as Record<string, unknown>), signal };
  } else {
    next[optionsIndex] = { signal };
  }
  return next;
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
  const out: NonNullable<Parameters<Locator["dragTo"]>[1]> = {
    timeout: Math.max(1, maxTimeoutMs),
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
    out.timeout = Math.min(Math.max(1, maxTimeoutMs), Math.floor(opts.timeout));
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
): Record<string, unknown> {
  const asyncAction = (
    method: string,
    signalOptIdx: number | undefined,
    cloneResult = true,
  ): unknown =>
    realm.wrapHostFn((...args: unknown[]) =>
      realm.createVmPromise(async () => {
        assertActive();
        const fn = (locator as unknown as Record<string, unknown>)[method];
        if (typeof fn !== "function") {
          throw new Error(`Unsupported locator method: ${method}`);
        }
        const callArgs =
          signalOptIdx === undefined ? args : injectSignalOption(args, signalOptIdx, signal);
        const result = await (fn as (...a: unknown[]) => Promise<unknown>).apply(locator, callArgs);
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
    frameLocator: realm.wrapHostFn((selector: unknown) => {
      assertActive();
      return createWhitelistedFrameLocator(
        locator.frameLocator(String(selector)),
        signal,
        timeoutMs,
        assertActive,
        realm,
        locatorRegistry,
      );
    }),
    // Actions with AbortSignal propagation
    click: asyncAction("click", 0, false),
    dblclick: asyncAction("dblclick", 0, false),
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
        const safeOpts = sanitizeDragToOptions(opts, timeoutMs, signal);
        await racePromiseWithAbort(locator.dragTo(targetLocator, safeOpts), signal, assertActive);
        assertActive();
      }),
    ),
    fill: asyncAction("fill", 1, false),
    type: asyncAction("type", 1, false),
    pressSequentially: asyncAction("pressSequentially", 1, false),
    press: asyncAction("press", 1, false),
    hover: asyncAction("hover", 0, false),
    focus: asyncAction("focus", 0, false),
    blur: asyncAction("blur", 0, false),
    clear: asyncAction("clear", 0, false),
    check: asyncAction("check", 0, false),
    uncheck: asyncAction("uncheck", 0, false),
    setChecked: asyncAction("setChecked", 1, false),
    selectOption: asyncAction("selectOption", 1, true),
    selectText: asyncAction("selectText", 0, false),
    tap: asyncAction("tap", 0, false),
    scrollIntoViewIfNeeded: asyncAction("scrollIntoViewIfNeeded", 0, false),
    waitFor: asyncAction("waitFor", 0, false),
    // Data inspection (strictly JSON-cloned into VM)
    count: asyncAction("count", undefined, true),
    innerText: asyncAction("innerText", 0, true),
    innerHTML: asyncAction("innerHTML", 0, true),
    textContent: asyncAction("textContent", 0, true),
    allInnerTexts: asyncAction("allInnerTexts", undefined, true),
    allTextContents: asyncAction("allTextContents", undefined, true),
    inputValue: asyncAction("inputValue", 0, true),
    getAttribute: asyncAction("getAttribute", 1, true),
    isVisible: asyncAction("isVisible", 0, true),
    isHidden: asyncAction("isHidden", 0, true),
    isEnabled: asyncAction("isEnabled", 0, true),
    isDisabled: asyncAction("isDisabled", 0, true),
    isEditable: asyncAction("isEditable", 0, true),
    isChecked: asyncAction("isChecked", 0, true),
    boundingBox: asyncAction("boundingBox", 0, true),
    ariaSnapshot: asyncAction("ariaSnapshot", 0, true),
    evaluate: asyncAction("evaluate", undefined, true),
    evaluateAll: asyncAction("evaluateAll", undefined, true),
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
): Record<string, unknown> {
  const mouse = page.mouse;
  const callMouse = (method: "move" | "click" | "dblclick" | "down" | "up" | "wheel"): unknown =>
    realm.wrapHostFn((...args: unknown[]) =>
      realm.createVmPromise(async () => {
        assertActive();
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
): Record<string, unknown> {
  const locatorRegistry = new WeakMap<object, Locator>();
  const asyncAction = (
    method: string,
    signalOptIdx: number | undefined,
    cloneResult = true,
  ): unknown =>
    realm.wrapHostFn((...args: unknown[]) =>
      realm.createVmPromise(async () => {
        assertActive();
        const fn = (page as unknown as Record<string, unknown>)[method];
        if (typeof fn !== "function") {
          throw new Error(`Unsupported page method: ${method}`);
        }
        const callArgs =
          signalOptIdx === undefined ? args : injectSignalOption(args, signalOptIdx, signal);
        const result = await (fn as (...a: unknown[]) => Promise<unknown>).apply(page, callArgs);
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
      );
    });

  return buildObject({
    // Navigation & basic page info
    url: realm.wrapHostFn(() => {
      assertActive();
      return realm.cloneIntoVm(page.url());
    }),
    title: asyncAction("title", undefined, true),
    content: asyncAction("content", undefined, true),
    viewportSize: realm.wrapHostFn(() => {
      assertActive();
      return realm.cloneIntoVm(page.viewportSize());
    }),
    goto: asyncAction("goto", 1, false),
    reload: asyncAction("reload", 0, false),
    goBack: asyncAction("goBack", 0, false),
    goForward: asyncAction("goForward", 0, false),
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
      );
    }),
    // Input devices
    keyboard: createWhitelistedKeyboard(page, signal, assertActive, realm),
    mouse: createWhitelistedMouse(page, assertActive, realm),
    // Direct selector actions (all propagate AbortSignal)
    click: asyncAction("click", 1, false),
    dblclick: asyncAction("dblclick", 1, false),
    fill: asyncAction("fill", 2, false),
    type: asyncAction("type", 2, false),
    press: asyncAction("press", 2, false),
    hover: asyncAction("hover", 1, false),
    focus: asyncAction("focus", 1, false),
    check: asyncAction("check", 1, false),
    uncheck: asyncAction("uncheck", 1, false),
    selectOption: asyncAction("selectOption", 2, true),
    tap: asyncAction("tap", 1, false),
    // Inspection & waits (strictly JSON-cloned; no raw Response/JSHandle/Context exposure)
    innerText: asyncAction("innerText", 1, true),
    innerHTML: asyncAction("innerHTML", 1, true),
    textContent: asyncAction("textContent", 1, true),
    inputValue: asyncAction("inputValue", 1, true),
    getAttribute: asyncAction("getAttribute", 2, true),
    isVisible: asyncAction("isVisible", 1, true),
    isHidden: asyncAction("isHidden", 1, true),
    isEnabled: asyncAction("isEnabled", 1, true),
    isDisabled: asyncAction("isDisabled", 1, true),
    isEditable: asyncAction("isEditable", 1, true),
    isChecked: asyncAction("isChecked", 1, true),
    ariaSnapshot: asyncAction("ariaSnapshot", 0, true),
    ariaSnapshotJSON: asyncAction("ariaSnapshotJSON", 0, true),
    evaluate: asyncAction("evaluate", undefined, true),
    waitForLoadState: asyncAction("waitForLoadState", 1, false),
    waitForURL: asyncAction("waitForURL", 1, false),
    waitForSelector: realm.wrapHostFn((selector: unknown, opts?: unknown) =>
      realm.createVmPromise(async () => {
        assertActive();
        await page
          .locator(String(selector))
          .first()
          .waitFor({
            ...(opts && typeof opts === "object" ? (opts as Record<string, unknown>) : {}),
            signal,
          });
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
