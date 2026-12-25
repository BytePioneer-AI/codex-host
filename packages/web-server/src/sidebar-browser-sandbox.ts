/**
 * Isolated `node:vm` execution sandbox for `run-code`, recursive guarded Playwright handle proxies
 * enforcing takeover zero-extra-click invariants, and strict remote-peer loopback URL classification.
 */

import * as vm from "node:vm";
import type { Page } from "playwright-core";
import type { RemoteLoopbackHost } from "./peer-port-forward-client.ts";
import { UserTakeoverError } from "./sidebar-browser-tab.ts";

const BLOCKED_PROPS = new Set<string | symbol>([
  "context",
  "browser",
  "constructor",
  "__proto__",
  "prototype",
  "caller",
  "arguments",
]);

/** Locator methods accepting `{ signal?: AbortSignal }` and the index of their options argument. */
const LOCATOR_SIGNAL_OPTIONS_INDEX: Readonly<Record<string, number>> = {
  ariaSnapshot: 0,
  ariaSnapshotJSON: 0,
  blur: 0,
  boundingBox: 0,
  check: 0,
  clear: 0,
  click: 0,
  dblclick: 0,
  focus: 0,
  hover: 0,
  innerHTML: 0,
  innerText: 0,
  inputValue: 0,
  isChecked: 0,
  isDisabled: 0,
  isEditable: 0,
  isEnabled: 0,
  isHidden: 0,
  isVisible: 0,
  screenshot: 0,
  scrollIntoViewIfNeeded: 0,
  selectText: 0,
  tap: 0,
  textContent: 0,
  uncheck: 0,
  waitFor: 0,
  dragTo: 1,
  fill: 1,
  getAttribute: 1,
  press: 1,
  pressSequentially: 1,
  selectOption: 1,
  setChecked: 1,
  setInputFiles: 1,
  type: 1,
};

/** Page/Frame methods accepting `{ signal?: AbortSignal }` and the index of their options argument. */
const PAGE_SIGNAL_OPTIONS_INDEX: Readonly<Record<string, number>> = {
  ariaSnapshot: 0,
  ariaSnapshotJSON: 0,
  goBack: 0,
  goForward: 0,
  reload: 0,
  screenshot: 0,
  check: 1,
  click: 1,
  dblclick: 1,
  focus: 1,
  goto: 1,
  hover: 1,
  innerHTML: 1,
  innerText: 1,
  inputValue: 1,
  isChecked: 1,
  isDisabled: 1,
  isEditable: 1,
  isEnabled: 1,
  isHidden: 1,
  isVisible: 1,
  setContent: 1,
  tap: 1,
  textContent: 1,
  uncheck: 1,
  waitForLoadState: 1,
  waitForResponse: 1,
  waitForURL: 1,
  dragAndDrop: 2,
  fill: 2,
  getAttribute: 2,
  press: 2,
  selectOption: 2,
  setChecked: 2,
  setInputFiles: 2,
  type: 2,
};

type HandleKind = "page" | "frame" | "locator" | "keyboard" | "mouse" | "other";

function childHandleKind(prop: string): HandleKind {
  if (prop === "page") return "page";
  if (prop === "keyboard") return "keyboard";
  if (prop === "mouse" || prop === "touchscreen") return "mouse";
  if (
    prop === "mainFrame" ||
    prop === "frame" ||
    prop === "frames" ||
    prop === "childFrames" ||
    prop === "parentFrame"
  ) {
    return "frame";
  }
  if (
    prop === "locator" ||
    prop.startsWith("getBy") ||
    prop === "first" ||
    prop === "last" ||
    prop === "nth" ||
    prop === "filter" ||
    prop === "and" ||
    prop === "or" ||
    prop === "owner" ||
    prop === "all"
  ) {
    return "locator";
  }
  return "other";
}

/** Playwright methods returning sub-handles (Locator, Frame, Keyboard, Mouse, Page, etc.) to wrap. */
const HANDLE_RETURNING_PROPS = new Set<string>([
  "keyboard",
  "mouse",
  "touchscreen",
  "clock",
  "locator",
  "getByAltText",
  "getByLabel",
  "getByPlaceholder",
  "getByRef",
  "getByRole",
  "getByTestId",
  "getByText",
  "getByTitle",
  "frameLocator",
  "contentFrame",
  "owner",
  "first",
  "last",
  "nth",
  "filter",
  "and",
  "or",
  "page",
  "mainFrame",
  "frame",
  "frames",
  "childFrames",
  "parentFrame",
  "frameElement",
  "elementHandle",
  "elementHandles",
  "all",
]);

export interface RunCodeSandboxOptions {
  readonly code: string;
  readonly page: Page;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly assertActive: () => void;
}

export interface RunCodeSandboxResult {
  readonly value: unknown;
  readonly logs: readonly string[];
}

function isObjectOrFunction(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function isPlainJsonData(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  if (Array.isArray(value)) return value.every(isPlainJsonData);
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function wrapSafeFunction<T extends (...args: unknown[]) => unknown>(fn: T): T {
  return new Proxy(fn, {
    get(_target, prop) {
      if (BLOCKED_PROPS.has(prop)) {
        throw new Error(`Access to "${String(prop)}" is blocked in run-code sandbox.`);
      }
      if (prop === "name" || prop === "length") return Reflect.get(fn, prop);
      return undefined;
    },
    getPrototypeOf() {
      return null;
    },
    setPrototypeOf() {
      return false;
    },
    defineProperty() {
      return false;
    },
    set() {
      return false;
    },
  });
}

function attachAbortSignalToArgs(
  handleKind: HandleKind,
  methodName: string,
  args: unknown[],
  signal: AbortSignal,
): unknown[] {
  const table =
    handleKind === "page" || handleKind === "frame"
      ? PAGE_SIGNAL_OPTIONS_INDEX
      : handleKind === "locator"
        ? LOCATOR_SIGNAL_OPTIONS_INDEX
        : undefined;
  const optIndex = table?.[methodName];
  if (optIndex === undefined) return args;
  const nextArgs = [...args];
  while (nextArgs.length < optIndex) nextArgs.push(undefined);
  const existing = nextArgs[optIndex];
  if (existing === undefined) {
    nextArgs[optIndex] = { signal };
  } else if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
    nextArgs[optIndex] = { ...(existing as Record<string, unknown>), signal };
  }
  return nextArgs;
}

function sleepAbortable(ms: number, signal: AbortSignal, assertActive: () => void): Promise<void> {
  assertActive();
  const bounded = Math.max(0, Number.isFinite(ms) ? ms : 0);
  if (bounded === 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      try {
        assertActive();
        resolve();
      } catch (error) {
        reject(error);
      }
    }, bounded);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new UserTakeoverError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function racePromiseWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  assertActive: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new UserTakeoverError());
      return;
    }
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

function createGuardedHandle<T extends object>(
  target: T,
  handleKind: HandleKind,
  signal: AbortSignal,
  assertActive: () => void,
  cache = new WeakMap<object, object>(),
): T {
  const cached = cache.get(target);
  if (cached !== undefined) return cached as T;

  const wrapReturnValue = (prop: string, value: unknown): unknown => {
    if (value === null || value === undefined) return value;
    const nextKind = childHandleKind(prop);
    if (
      value instanceof Promise ||
      (isObjectOrFunction(value) && typeof (value as PromiseLike<unknown>).then === "function")
    ) {
      return racePromiseWithAbort(
        Promise.resolve(value).then((resolved) => {
          if (HANDLE_RETURNING_PROPS.has(prop)) {
            if (Array.isArray(resolved)) {
              return resolved.map((item) =>
                isObjectOrFunction(item) && !isPlainJsonData(item)
                  ? createGuardedHandle(item, nextKind, signal, assertActive, cache)
                  : item,
              );
            }
            if (isObjectOrFunction(resolved) && !isPlainJsonData(resolved)) {
              return createGuardedHandle(resolved, nextKind, signal, assertActive, cache);
            }
          }
          return resolved;
        }),
        signal,
        assertActive,
      );
    }
    if (HANDLE_RETURNING_PROPS.has(prop)) {
      if (Array.isArray(value)) {
        return value.map((item) =>
          isObjectOrFunction(item) && !isPlainJsonData(item)
            ? createGuardedHandle(item, nextKind, signal, assertActive, cache)
            : item,
        );
      }
      if (isObjectOrFunction(value) && !isPlainJsonData(value)) {
        return createGuardedHandle(value, nextKind, signal, assertActive, cache);
      }
    }
    return value;
  };

  const proxy = new Proxy(target, {
    get(obj, prop) {
      if (BLOCKED_PROPS.has(prop)) {
        throw new Error(`Access to "${String(prop)}" is blocked in run-code sandbox.`);
      }
      if (prop === "opener") {
        return wrapSafeFunction(async () => {
          assertActive();
          return null;
        });
      }
      if (prop === "waitForTimeout") {
        return wrapSafeFunction((ms: unknown) =>
          sleepAbortable(Number(ms ?? 0), signal, assertActive),
        );
      }
      if (handleKind === "keyboard" && prop === "type") {
        return wrapSafeFunction(async (text: unknown, opts?: unknown) => {
          const delay =
            typeof opts === "object" && opts !== null && "delay" in opts
              ? Number((opts as { delay?: unknown }).delay ?? 0)
              : 0;
          const keyboard = obj as unknown as Page["keyboard"];
          for (const char of Array.from(String(text ?? ""))) {
            assertActive();
            await keyboard.type(char);
            if (delay > 0) await sleepAbortable(delay, signal, assertActive);
          }
        });
      }
      const raw = Reflect.get(obj, prop, obj);
      if (typeof raw === "function") {
        const propName = typeof prop === "string" ? prop : "";
        return wrapSafeFunction((...args: unknown[]) => {
          assertActive();
          const prepared = attachAbortSignalToArgs(handleKind, propName, args, signal);
          const result = Reflect.apply(raw as (...fnArgs: unknown[]) => unknown, obj, prepared);
          return wrapReturnValue(propName, result);
        });
      }
      if (typeof prop === "string" && HANDLE_RETURNING_PROPS.has(prop) && isObjectOrFunction(raw)) {
        assertActive();
        return createGuardedHandle(raw, childHandleKind(prop), signal, assertActive, cache);
      }
      return raw;
    },
    getPrototypeOf() {
      return null;
    },
    setPrototypeOf() {
      return false;
    },
    set() {
      return false;
    },
    defineProperty() {
      return false;
    },
  });

  cache.set(target, proxy);
  return proxy;
}

function createSafeUrlConstructor(): unknown {
  return new Proxy(function SafeURL() {}, {
    construct(_target, args) {
      const instance = new URL(
        String(args[0] ?? ""),
        args[1] === undefined ? undefined : String(args[1]),
      );
      return Object.assign(Object.create(null) as Record<string, unknown>, {
        href: instance.href,
        origin: instance.origin,
        protocol: instance.protocol,
        hostname: instance.hostname,
        host: instance.host,
        port: instance.port,
        pathname: instance.pathname,
        search: instance.search,
        hash: instance.hash,
        toString: wrapSafeFunction(() => instance.toString()),
      });
    },
    get(_target, prop) {
      if (BLOCKED_PROPS.has(prop)) {
        throw new Error(`Access to "${String(prop)}" is blocked in run-code sandbox.`);
      }
      return undefined;
    },
    getPrototypeOf() {
      return null;
    },
  });
}

function createSafeSignalView(signal: AbortSignal): object {
  const view = Object.create(null) as Record<string, unknown>;
  Object.defineProperties(view, {
    aborted: {
      enumerable: true,
      get: () => signal.aborted,
    },
    reason: {
      enumerable: true,
      get: () => (signal.aborted ? String(signal.reason ?? "Aborted") : undefined),
    },
  });
  return Object.freeze(view);
}

/**
 * Execute `run-code` inside an isolated `node:vm` context with no host globals (`process`,
 * `require`, `Buffer`, `eval`, `Function`), recursive guarded Playwright handles, synchronous
 * V8 timeout, and immediate takeover/abort rejection.
 */
export async function executeInBrowserSandbox(
  options: RunCodeSandboxOptions,
): Promise<RunCodeSandboxResult> {
  options.assertActive();

  const logs: string[] = [];
  const pushLog = (level: string, args: unknown[]) => {
    if (logs.length >= 100) return;
    const text = args
      .map((item) => {
        if (typeof item === "string") return item;
        try {
          return JSON.stringify(item);
        } catch {
          return String(item);
        }
      })
      .join(" ");
    logs.push(`[${level}] ${text.slice(0, 512)}`);
  };

  const safeConsole = Object.freeze(
    Object.assign(Object.create(null) as Record<string, unknown>, {
      log: wrapSafeFunction((...args: unknown[]) => pushLog("log", args)),
      info: wrapSafeFunction((...args: unknown[]) => pushLog("info", args)),
      warn: wrapSafeFunction((...args: unknown[]) => pushLog("warn", args)),
      error: wrapSafeFunction((...args: unknown[]) => pushLog("error", args)),
      debug: wrapSafeFunction((...args: unknown[]) => pushLog("debug", args)),
    }),
  );

  const guardedPage = createGuardedHandle(
    options.page,
    "page",
    options.signal,
    options.assertActive,
  );
  const safeSignal = createSafeSignalView(options.signal);

  const sandbox = Object.create(null) as Record<string, unknown>;
  sandbox.page = guardedPage;
  sandbox.signal = safeSignal;
  sandbox.console = safeConsole;
  sandbox.URL = createSafeUrlConstructor();

  const context = vm.createContext(sandbox, {
    name: "codexhost-sidebar-browser-sandbox",
    codeGeneration: { strings: false, wasm: false },
  });

  const trimmed = options.code.trim();
  const isFnExpr =
    /^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/u.test(trimmed) ||
    /^(?:async\s+)?function\b/u.test(trimmed);

  const wrappedSource = isFnExpr
    ? `"use strict";\n(async (page, signal) => {\n  const __fn = (${trimmed});\n  return await __fn(page, signal);\n})(page, signal);`
    : `"use strict";\n(async (page, signal) => {\n${trimmed}\n})(page, signal);`;

  const script = new vm.Script(wrappedSource, { filename: "sidebar-browser-run-code.js" });
  const executionPromise = Promise.resolve(
    script.runInContext(context, {
      timeout: Math.max(100, options.timeoutMs),
      breakOnSigint: false,
    }),
  );

  const value = await racePromiseWithAbort(executionPromise, options.signal, options.assertActive);
  return { value, logs };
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
