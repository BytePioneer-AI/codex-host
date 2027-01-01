import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  terminateWindowsProcessTree,
  terminateWindowsProcessTreeSync,
} from "@codexhost/harness-discovery";
import type {
  ExtensionBackendServices,
  HostExtensionBackendContext,
} from "@codexhost/shared-contracts";
import {
  extensionHarnessPresentationSchema,
  extensionNotificationEventSchema,
  peerExtensionNotificationSchema,
  type ExtensionActivitySnapshot,
  type ExtensionHarnessPresentation,
  type ExtensionNotificationEvent,
  type ExtensionThreadUnreadSnapshot,
} from "@codexhost/shared-contracts";
import {
  closeExtensionWindowById,
  createExtensionWindows,
  extensionWindowIdForDataDir,
} from "./windows.js";

export type ExtensionBackendEntry = Pick<
  HostExtensionBackendContext,
  "extensionId" | "extensionDir" | "dataDir"
> & {
  url: string;
  hash: string;
  installation: string;
  desktopShell?: string | undefined;
  hostDataDir?: string | undefined;
  watchUnread?: boolean | undefined;
  /** `undefined` means the Host lacks notification subscriptions; otherwise whether the
   * extension manifest grants the `notifications:subscribe` permission. */
  notifications?: "allowed" | "denied" | undefined;
};
export interface ExtensionBackendOptions {
  readSettings(): Promise<Record<string, unknown>>;
  writeSettings(values: Record<string, unknown>): Promise<Record<string, unknown>>;
  diagnose?(message: string): void;
  diagnoseRecoverable?(message: string): void;
  /** Explicit child environment; omitted means no inherited application secrets. */
  env?: NodeJS.ProcessEnv;
  readActivity?(): Promise<ExtensionActivitySnapshot>;
  watchUnread?(
    threadIds: readonly string[],
    receive: (snapshot: ExtensionThreadUnreadSnapshot) => void,
  ): () => void;
  /** Subscribe one extension backend to deduplicated Host notification events. */
  watchNotifications?: ExtensionBackendServices["notifications"]["subscribe"];
  describeHarness?(id: string): Promise<ExtensionHarnessPresentation | null>;
}

type Command =
  | { op: "activate"; entry: ExtensionBackendEntry }
  | { op: "invoke"; method: string; params: unknown }
  | { op: "dispose" };
type Reply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };
type HostPush =
  | { unread: { watchId: number; snapshot: ExtensionThreadUnreadSnapshot } }
  | { notification: { watchId: number; event: ExtensionNotificationEvent } };
type RecoverableDiagnostic = { recoverable: string };
type HostCall =
  | { op: "read" }
  | { op: "write"; values: Record<string, unknown> }
  | { op: "activity" }
  | { op: "watchUnread"; watchId: number; threadIds: string[] }
  | { op: "unwatchUnread"; watchId: number }
  | { op: "watchNotifications"; watchId: number; includeRemote?: boolean }
  | { op: "unwatchNotifications"; watchId: number }
  | { op: "harness"; harnessId: string }
  | { op: "showHost"; route: string }
  | { op: "windowOpen"; options: { url: string; width: number; height: number } }
  | { op: "windowClose" };
type HostCallLane = keyof typeof HOST_CALL_LIMITS;

type BackendExports = { activate?: (context: HostExtensionBackendContext) => unknown };

const MAX_IPC_BYTES = 2 * 1024 * 1024;
const HOST_CALL_LIMITS = {
  settings: 4,
  activity: 4,
  harness: 16,
  window: 4,
} as const;
export const BACKEND_ENTRY_CHANGED = "Backend entry changed since discovery";
const IPC_ERRORS = {
  invalidJson: "Backend IPC message is not JSON-serializable",
  tooLarge: "Backend IPC message exceeds 2 MiB",
  settingsLimit: `Too many pending backend settings requests (limit: ${HOST_CALL_LIMITS.settings})`,
  activityLimit: `Too many pending backend activity requests (limit: ${HOST_CALL_LIMITS.activity})`,
  harnessLimit: `Too many pending backend harness requests (limit: ${HOST_CALL_LIMITS.harness})`,
  windowLimit: `Too many pending backend window requests (limit: ${HOST_CALL_LIMITS.window})`,
};

function hostCallLane(op: HostCall["op"]): HostCallLane {
  if (
    op === "activity" ||
    op === "watchUnread" ||
    op === "unwatchUnread" ||
    op === "watchNotifications" ||
    op === "unwatchNotifications"
  )
    return "activity";
  if (op === "harness") return "harness";
  if (op === "showHost" || op === "windowOpen" || op === "windowClose") return "window";
  return "settings";
}

function laneLimitError(lane: HostCallLane, errors: typeof IPC_ERRORS): string {
  if (lane === "activity") return errors.activityLimit;
  if (lane === "harness") return errors.harnessLimit;
  if (lane === "window") return errors.windowLimit;
  return errors.settingsLimit;
}

function checkedUnreadThreadIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 256) throw new Error("Invalid unread Thread ids");
  const ids: string[] = [];
  for (const id of value) {
    if (typeof id !== "string" || !id || id.length > 1024)
      throw new Error("Invalid unread Thread ids");
    ids.push(id);
  }
  return [...new Set(ids)];
}

/** Return only Host-defined IPC errors, not arbitrary extension error details. */
export function backendIpcErrorMessage(error: unknown): string | undefined {
  return error instanceof Error
    ? Object.values(IPC_ERRORS).find((message) => message === error.message)
    : undefined;
}

// Self-contained child entry point: the release Host ships as a single ESM bundle.
function backendChild(
  importEntry: (url: string) => Promise<BackendExports & { default?: BackendExports }>,
  maxIpcBytes: number,
  hostCallLimits: typeof HOST_CALL_LIMITS,
  errors: typeof IPC_ERRORS,
  entryChanged: string,
  windows: typeof createExtensionWindows,
) {
  const pendingCalls = new Map<
    number,
    { lane: HostCallLane; resolve(value: unknown): void; reject(error: Error): void }
  >();
  const inFlightByLane: Record<HostCallLane, number> = {
    settings: 0,
    activity: 0,
    harness: 0,
    window: 0,
  };
  const laneWaiters: Record<HostCallLane, Array<() => void>> = {
    settings: [],
    activity: [],
    harness: [],
    window: [],
  };
  const releaseLane = (lane: HostCallLane) => {
    inFlightByLane[lane]--;
    laneWaiters[lane].shift()?.();
  };
  const laneFor = (op: HostCall["op"]): HostCallLane => {
    if (
      op === "activity" ||
      op === "watchUnread" ||
      op === "unwatchUnread" ||
      op === "watchNotifications" ||
      op === "unwatchNotifications"
    )
      return "activity";
    if (op === "harness") return "harness";
    if (op === "showHost" || op === "windowOpen" || op === "windowClose") return "window";
    return "settings";
  };
  const limitErrorFor = (lane: HostCallLane): string => {
    if (lane === "activity") return errors.activityLimit;
    if (lane === "harness") return errors.harnessLimit;
    if (lane === "window") return errors.windowLimit;
    return errors.settingsLimit;
  };
  const handlers = new Map<string, (params: unknown) => unknown>();
  const unreadWatchers = new Map<number, (snapshot: ExtensionThreadUnreadSnapshot) => void>();
  const notificationWatchers = new Map<number, (event: ExtensionNotificationEvent) => void>();
  let callId = 0;
  let unreadWatchId = 0;
  let notificationWatchId = 0;
  let dispose: (() => unknown) | undefined;
  let closeWindow: (() => Promise<void>) | undefined;
  const send = (
    message: Reply | RecoverableDiagnostic | { settings: HostCall & { id: number } },
  ) => {
    let text: string;
    try {
      text = JSON.stringify(message, (_key, value: unknown) => {
        if (
          value === undefined ||
          typeof value === "function" ||
          typeof value === "symbol" ||
          (typeof value === "number" && !Number.isFinite(value))
        )
          throw new TypeError("Not a JSON value");
        return value;
      });
    } catch {
      throw new TypeError(errors.invalidJson);
    }
    if (Buffer.byteLength(text) > maxIpcBytes) throw new RangeError(errors.tooLarge);
    // Send the checked JSON, not the original object (getters/toJSON may change it).
    if (!process.send || !process.connected) throw new Error("Backend IPC channel is closed");
    process.send(text, undefined, undefined, () => undefined);
  };
  const reportBackendError = (operation: string, error: unknown) => {
    const detail =
      error instanceof Error && error.message ? error.message : "Backend operation failed";
    try {
      send({ recoverable: `${operation}: ${detail}`.slice(0, 512) });
    } catch {
      // The owner channel is already gone; there is no recipient for diagnostics.
    }
  };
  const callHost = (command: HostCall, waitForSlot = false): Promise<unknown> =>
    new Promise<unknown>((resolve, reject) => {
      const lane = laneFor(command.op);
      if (inFlightByLane[lane] >= hostCallLimits[lane]) {
        if (waitForSlot) {
          laneWaiters[lane].push(() => {
            void callHost(command, true).then(resolve, reject);
          });
          return;
        }
        reject(new Error(limitErrorFor(lane)));
        return;
      }
      const id = ++callId;
      inFlightByLane[lane]++;
      pendingCalls.set(id, { lane, resolve, reject });
      try {
        send({ settings: { ...command, id } });
      } catch (error) {
        pendingCalls.delete(id);
        releaseLane(lane);
        reject(error);
      }
    });
  const loadEntry = async ({ url, hash, installation, extensionDir }: ExtensionBackendEntry) => {
    const { registerHooks } = process.getBuiltinModule("node:module");
    const { createHash } = process.getBuiltinModule("node:crypto");
    const { statSync } = process.getBuiltinModule("node:fs");
    let checked = false;
    // Hash the loader's exact entry bytes before evaluation, without a second file open.
    const hook = registerHooks({
      load(resolved, context, nextLoad) {
        if (checked) return nextLoad(resolved, context);
        if (resolved !== url) throw new Error(entryChanged);
        const result = nextLoad(resolved, context);
        const bytes = result.source;
        const info = statSync(extensionDir, { bigint: true, throwIfNoEntry: false });
        if (
          bytes == null ||
          !info ||
          `${info.dev}:${info.ino}` !== installation ||
          createHash("sha256")
            .update(bytes instanceof ArrayBuffer ? Buffer.from(bytes) : bytes)
            .digest("hex") !== hash
        )
          throw new Error(entryChanged);
        checked = true;
        return result;
      },
    });
    try {
      return await importEntry(url);
    } catch (error) {
      if (
        !checked &&
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ERR_MODULE_NOT_FOUND")
      )
        throw new Error(entryChanged);
      throw error;
    } finally {
      hook.deregister();
    }
  };
  const run = async (command: Command): Promise<unknown> => {
    if (command.op === "activate") {
      const { extensionId, extensionDir, dataDir } = command.entry;
      const windowService = windows(command.entry.desktopShell, dataDir, command.entry.hostDataDir);
      let openedWindow = false;
      closeWindow = async () => {
        if (!openedWindow) return;
        openedWindow = false;
        await callHost({ op: "windowClose" }, true).catch(() => undefined);
      };
      const module = await loadEntry(command.entry);
      const owner = typeof module.activate === "function" ? module : module.default;
      if (typeof owner?.activate !== "function")
        throw new Error("Expected an activate(ctx) export");
      let registering = true;
      const context: HostExtensionBackendContext = {
        extensionId,
        extensionDir,
        dataDir,
        readSettings: () => callHost({ op: "read" }) as Promise<Record<string, unknown>>,
        writeSettings: (values) =>
          callHost({ op: "write", values }) as Promise<Record<string, unknown>>,
        activity: {
          read: () => callHost({ op: "activity" }) as Promise<ExtensionActivitySnapshot>,
          ...(command.entry.watchUnread
            ? {
                watchUnread: (
                  threadIds: readonly string[],
                  receive: (snapshot: ExtensionThreadUnreadSnapshot) => void,
                ) => {
                  const ids = [...new Set(threadIds)];
                  if (
                    ids.length > 256 ||
                    ids.some((id) => typeof id !== "string" || !id || id.length > 1024)
                  )
                    throw new Error("Invalid unread Thread ids");
                  const watchId = ++unreadWatchId;
                  unreadWatchers.set(watchId, receive);
                  void callHost({ op: "watchUnread", watchId, threadIds: ids }).catch((error) => {
                    reportBackendError("Unread subscription", error);
                    if (!unreadWatchers.delete(watchId)) return;
                    try {
                      receive(Object.freeze(Object.fromEntries(ids.map((id) => [id, null]))));
                    } catch {
                      // Extension callbacks are untrusted; a thrown callback is not a Host failure.
                    }
                  });
                  let stopped = false;
                  return () => {
                    if (stopped) return;
                    stopped = true;
                    unreadWatchers.delete(watchId);
                    void callHost({ op: "unwatchUnread", watchId }, true).catch((error) => {
                      reportBackendError("Unread unsubscribe", error);
                    });
                  };
                },
              }
            : {}),
        },
        harnesses: {
          describe: (harnessId) =>
            callHost({ op: "harness", harnessId }) as Promise<ExtensionHarnessPresentation | null>,
        },
        windows: {
          get available() {
            return windowService.available;
          },
          get clickThroughSupported() {
            return windowService.clickThroughSupported;
          },
          open: async (options) => {
            openedWindow = true;
            await callHost({ op: "windowOpen", options });
          },
          close: async () => {
            openedWindow = false;
            await callHost({ op: "windowClose" }, true);
          },
          showHost: async (route = "/") => {
            await callHost({ op: "showHost", route });
          },
        },
        ...(command.entry.notifications === undefined
          ? {}
          : {
              notifications: {
                subscribe: (
                  listener: (event: ExtensionNotificationEvent) => void,
                  options?: { includeRemote?: boolean },
                ) => {
                  if (command.entry.notifications !== "allowed")
                    throw new Error("Extension permission notifications:subscribe is required");
                  if (typeof listener !== "function")
                    throw new TypeError("Invalid notification listener");
                  const watchId = ++notificationWatchId;
                  notificationWatchers.set(watchId, listener);
                  void callHost({
                    op: "watchNotifications",
                    watchId,
                    ...(options?.includeRemote === true ? { includeRemote: true } : {}),
                  }).catch((error) => {
                    reportBackendError("Notification subscription", error);
                    notificationWatchers.delete(watchId);
                  });
                  let stopped = false;
                  return () => {
                    if (stopped) return;
                    stopped = true;
                    notificationWatchers.delete(watchId);
                    void callHost({ op: "unwatchNotifications", watchId }, true).catch((error) => {
                      reportBackendError("Notification unsubscribe", error);
                    });
                  };
                },
              },
            }),
        handle: (method, handler) => {
          if (!registering) throw new Error("Register handlers during activate(ctx)");
          if (
            typeof method !== "string" ||
            !method.trim() ||
            method.trim().length > 128 ||
            typeof handler !== "function"
          )
            throw new Error("Invalid backend method or handler");
          const name = method.trim();
          if (handlers.has(name)) throw new Error(`Duplicate backend method: ${name}`);
          handlers.set(name, handler);
        },
      };
      try {
        const result = await owner.activate(context);
        if (typeof result === "function") dispose = () => result();
        else if (
          result &&
          typeof result === "object" &&
          "dispose" in result &&
          typeof result.dispose === "function"
        )
          dispose = result.dispose.bind(result);
        return [...handlers.keys()];
      } finally {
        registering = false;
      }
    }
    if (command.op === "dispose") {
      handlers.clear();
      unreadWatchers.clear();
      notificationWatchers.clear();
      await dispose?.();
      await closeWindow?.();
      return null;
    }
    const handler = handlers.get(command.method);
    if (!handler) throw new Error("Backend method is not registered");
    return (await handler(command.params)) ?? null;
  };
  process.on("disconnect", () => {
    // The IPC owner vanished without running its exit hooks.
    if (process.platform === "win32") {
      const { spawnSync } = process.getBuiltinModule("node:child_process");
      const path = process.getBuiltinModule("node:path");
      spawnSync(
        path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
        ["/PID", String(process.pid), "/T", "/F"],
        { windowsHide: true, stdio: "ignore", timeout: 2_000 },
      );
    } else {
      process.kill(-process.pid, "SIGKILL");
    }
    process.exit();
  });
  process.on("message", async (message: string | { reply: Reply } | HostPush) => {
    if (typeof message !== "string") {
      if ("unread" in message) {
        const receive = unreadWatchers.get(message.unread.watchId);
        if (!receive) return;
        try {
          receive(Object.freeze(message.unread.snapshot));
        } catch {
          unreadWatchers.delete(message.unread.watchId);
        }
        return;
      }
      if ("notification" in message) {
        const watchId = message.notification.watchId;
        const receive = notificationWatchers.get(watchId);
        if (!receive) return;
        try {
          // Awaited so an async listener's rejection is contained like a synchronous throw.
          await Promise.resolve(receive(Object.freeze(message.notification.event)));
        } catch {
          if (notificationWatchers.delete(watchId))
            void callHost({ op: "unwatchNotifications", watchId }, true).catch(() => undefined);
        }
        return;
      }
      const reply = message.reply;
      const pending = pendingCalls.get(reply.id);
      if (!pending) return;
      pendingCalls.delete(reply.id);
      releaseLane(pending.lane);
      if (reply.ok) pending.resolve(reply.value);
      else pending.reject(new Error(reply.error));
      return;
    }
    const command: Command & { id: number } = JSON.parse(message);
    try {
      const value = await run(command);
      send({ id: command.id, ok: true, value });
    } catch (error) {
      if (!process.connected) return;
      const details =
        error instanceof Error && typeof error.message === "string"
          ? error.message
          : "Backend threw a non-Error value";
      send({ id: command.id, ok: false, error: details.slice(0, 512) });
    }
  });
}

// One exit listener regardless of the number of extensions. Host signals go
// through the owner's normal async shutdown, which awaits stop() first.
const reapOnExit = new Set<() => void>();
const reapAll = () => {
  for (const reap of reapOnExit) reap();
};

/**
 * Compose the child bootstrap once and hand it to Node as a temp module file.
 * Windows caps a command line at 32767 characters, so the backend source and its
 * constants cannot travel through `--eval`.
 */
let bootstrapFile: string | undefined;
function backendBootstrapFile(): string {
  if (bootstrapFile !== undefined) return bootstrapFile;
  const directory = mkdtempSync(path.join(tmpdir(), "codexhost-extension-backend-"));
  const file = path.join(directory, "bootstrap.mjs");
  writeFileSync(
    file,
    `(${backendChild.toString()})(url => import(url), ${MAX_IPC_BYTES}, ${JSON.stringify(HOST_CALL_LIMITS)}, ${JSON.stringify(IPC_ERRORS)}, ${JSON.stringify(BACKEND_ENTRY_CHANGED)}, ${createExtensionWindows.toString()})`,
    "utf8",
  );
  process.once("exit", () => {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Temp dir cleanup must never change the Host exit code.
    }
  });
  bootstrapFile = file;
  return file;
}

export class ExtensionBackendProcess {
  readonly #child;
  readonly #env: NodeJS.ProcessEnv;
  readonly #closed: Promise<void>;
  readonly #pending = new Map<number, (reply: Reply) => void>();
  readonly #hostCalls = new Set<Promise<unknown>>();
  readonly #windowCleanups = new Set<Promise<void>>();
  readonly #openWindowIds = new Set<string>();
  readonly #unreadWatches = new Map<number, () => void>();
  readonly #notificationWatches = new Map<number, () => void>();
  readonly #inFlightByLane: Record<HostCallLane, number> = {
    settings: 0,
    activity: 0,
    harness: 0,
    window: 0,
  };
  #nextId = 0;
  #stopping = false;
  #activated = false;
  #reaped = false;
  #stop: Promise<void> | undefined;
  readonly #methods = new Set<string>();
  #entry: ExtensionBackendEntry | undefined;
  #windowService: ExtensionBackendServices["windows"] | undefined;

  constructor(options: ExtensionBackendOptions) {
    this.#env = {
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
      USERPROFILE: process.env.USERPROFILE,
      HOME: process.env.HOME,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      DISPLAY: process.env.DISPLAY,
      WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
      XDG_SESSION_TYPE: process.env.XDG_SESSION_TYPE,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      CODEXHOST_LAUNCHER_EXECUTABLE: process.env.CODEXHOST_LAUNCHER_EXECUTABLE,
      CODEXHOST_RUNTIME_CACHE_DIR: process.env.CODEXHOST_RUNTIME_CACHE_DIR,
      CODEXHOST_SHELL_APP_DIR: process.env.CODEXHOST_SHELL_APP_DIR,
      ...options.env,
      NODE_OPTIONS: undefined,
    };
    this.#child = spawn(
      process.execPath,
      ["--unhandled-rejections=strict", "--max-old-space-size=128", backendBootstrapFile()],
      {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "advanced",
        env: this.#env,
        detached: process.platform !== "win32",
        windowsHide: true,
      },
    );
    if (!reapOnExit.size) process.on("exit", reapAll);
    reapOnExit.add(this.#killTreeSync);
    this.#closed = new Promise((resolve) =>
      this.#child.once("close", () => {
        reapOnExit.delete(this.#killTreeSync);
        if (!reapOnExit.size) process.off("exit", reapAll);
        resolve();
      }),
    );
    const failed = (message: string) => {
      this.#methods.clear();
      this.#clearUnreadWatches();
      this.#clearNotificationWatches();
      void this.#cleanupOrphanWindows();
      for (const [id, finish] of this.#pending) finish({ id, ok: false, error: message });
      if (!this.#stopping) options.diagnose?.(message);
    };
    this.#child.on("error", (error) => failed(error.message));
    this.#child.on("disconnect", () => {
      void this.#cleanupOrphanWindows();
    });
    this.#child.on("exit", (code, signal) => {
      void this.#killTreeAsync();
      failed(`Backend exited (${signal ?? code})`);
    });
    this.#child.on("message", (text: unknown) => {
      if (typeof text !== "string" || Buffer.byteLength(text) > MAX_IPC_BYTES) return;
      let message: Reply | RecoverableDiagnostic | { settings: HostCall & { id: number } };
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      if (!message || typeof message !== "object") return;
      if ("recoverable" in message) {
        if (typeof message.recoverable === "string")
          options.diagnoseRecoverable?.(message.recoverable);
        return;
      }
      if (!("settings" in message)) {
        this.#pending.get(message.id)?.(message);
        return;
      }
      const request = message.settings;
      if (
        !request ||
        ![
          "read",
          "write",
          "activity",
          "watchUnread",
          "unwatchUnread",
          "watchNotifications",
          "unwatchNotifications",
          "harness",
          "showHost",
          "windowOpen",
          "windowClose",
        ].includes(request.op)
      )
        return;
      const lane = hostCallLane(request.op);
      if (this.#inFlightByLane[lane] >= HOST_CALL_LIMITS[lane]) {
        this.#sendSettingsReply({
          id: request.id,
          ok: false,
          error: laneLimitError(lane, IPC_ERRORS),
        });
        return;
      }
      this.#inFlightByLane[lane]++;
      const task = Promise.resolve()
        .then(() => {
          if (request.op === "watchUnread" || request.op === "unwatchUnread") {
            const watchId = request.watchId;
            if (!Number.isSafeInteger(watchId) || watchId <= 0)
              throw new Error("Invalid unread watch id");
            if (request.op === "unwatchUnread") {
              this.#unreadWatches.get(watchId)?.();
              this.#unreadWatches.delete(watchId);
              return null;
            }
            if (!options.watchUnread) throw new Error("Host unread watch is unavailable");
            if (this.#unreadWatches.has(watchId)) throw new Error("Duplicate unread watch id");
            const threadIds = checkedUnreadThreadIds(request.threadIds);
            let unsubscribe: () => void = () => undefined;
            const release = () => {
              unsubscribe();
              this.#unreadWatches.delete(watchId);
            };
            this.#unreadWatches.set(watchId, release);
            try {
              unsubscribe = options.watchUnread(threadIds, (snapshot) => {
                if (
                  this.#stopping ||
                  !this.#child.connected ||
                  this.#unreadWatches.get(watchId) !== release
                )
                  return;
                try {
                  this.#child.send({ unread: { watchId, snapshot } }, () => undefined);
                } catch {
                  // The child may disconnect between the connected check and send.
                }
              });
            } catch (error) {
              this.#unreadWatches.delete(watchId);
              throw error;
            }
            return null;
          }
          if (request.op === "watchNotifications" || request.op === "unwatchNotifications") {
            const watchId = request.watchId;
            if (!Number.isSafeInteger(watchId) || watchId <= 0)
              throw new Error("Invalid notification watch id");
            if (request.op === "unwatchNotifications") {
              this.#notificationWatches.get(watchId)?.();
              this.#notificationWatches.delete(watchId);
              return null;
            }
            if (!options.watchNotifications)
              throw new Error("Host notification watch is unavailable");
            // The manifest permission is enforced again at the IPC boundary: an unauthorized or
            // inactive backend cannot subscribe by bypassing the child-side SDK.
            if (this.#stopping || this.#entry?.notifications !== "allowed")
              throw new Error("Extension permission notifications:subscribe is required");
            if (this.#notificationWatches.has(watchId))
              throw new Error("Duplicate notification watch id");
            const includeRemote = request.includeRemote === true;
            let unsubscribe: () => void = () => undefined;
            const release = () => {
              unsubscribe();
              this.#notificationWatches.delete(watchId);
            };
            this.#notificationWatches.set(watchId, release);
            try {
              const receive = (raw: ExtensionNotificationEvent) => {
                if (
                  this.#stopping ||
                  !this.#child.connected ||
                  this.#notificationWatches.get(watchId) !== release
                )
                  return;
                let event: ExtensionNotificationEvent;
                try {
                  if (raw?.sourceHostId !== undefined) {
                    if (!includeRemote) return;
                    event = peerExtensionNotificationSchema.parse(raw);
                  } else {
                    event = extensionNotificationEventSchema.parse(raw);
                  }
                } catch {
                  options.diagnoseRecoverable?.("Notification event rejected");
                  return;
                }
                try {
                  this.#child.send({ notification: { watchId, event } }, () => undefined);
                } catch {
                  // The child may disconnect between the connected check and send.
                }
              };
              unsubscribe = options.watchNotifications(
                receive,
                includeRemote ? { includeRemote } : undefined,
              );
            } catch (error) {
              this.#notificationWatches.delete(watchId);
              throw error;
            }
            return null;
          }
          if (request.op === "harness") {
            if (
              typeof request.harnessId !== "string" ||
              !/^[a-z][a-z0-9._-]{0,127}$/u.test(request.harnessId)
            )
              throw new Error("Invalid Harness identity");
            return Promise.resolve(options.describeHarness?.(request.harnessId)).then((value) =>
              value ? extensionHarnessPresentationSchema.parse(value) : null,
            );
          }
          if (request.op === "showHost") {
            if (!this.#entry || this.#stopping) throw new Error("Backend is not active");
            return this.#getWindowService()
              .showHost(request.route)
              .then(() => null);
          }
          if (request.op === "windowOpen") {
            if (!this.#entry || this.#stopping || this.#reaped)
              throw new Error("Backend is not active");
            const rawOptions = request.options as Partial<{
              url: unknown;
              width: unknown;
              height: unknown;
            }> | null;
            if (
              !rawOptions ||
              typeof rawOptions !== "object" ||
              typeof rawOptions.url !== "string" ||
              typeof rawOptions.width !== "number" ||
              typeof rawOptions.height !== "number"
            ) {
              throw new Error("Invalid window options");
            }
            const windowService = this.#getWindowService();
            const windowId = extensionWindowIdForDataDir(this.#entry.dataDir);
            const wasOpen = this.#openWindowIds.has(windowId);
            if (windowService.available) {
              this.#openWindowIds.add(windowId);
            }
            return windowService
              .open({
                url: rawOptions.url,
                width: rawOptions.width,
                height: rawOptions.height,
              })
              .then(
                () => {
                  if (this.#stopping || !this.#child.connected || this.#reaped) {
                    void this.#cleanupOrphanWindows();
                    throw new Error("Backend is not active");
                  }
                  return null;
                },
                (error) => {
                  if (!wasOpen) {
                    const msg = error instanceof Error ? error.message : "";
                    if (
                      msg.includes("unavailable") ||
                      msg.includes("loopback HTTP URL") ||
                      msg.includes("Invalid window size") ||
                      msg.includes("rejected")
                    ) {
                      this.#openWindowIds.delete(windowId);
                    }
                  }
                  throw error;
                },
              );
          }
          if (request.op === "windowClose") {
            if (!this.#entry) return null;
            const windowId = extensionWindowIdForDataDir(this.#entry.dataDir);
            this.#openWindowIds.delete(windowId);
            return this.#getWindowService()
              .close()
              .then(() => null);
          }
          if (request.op === "activity") {
            return (
              options.readActivity?.() ?? {
                epoch: "",
                revision: 0,
                running: 0,
                waiting: 0,
                sessions: [],
                notifications: [],
              }
            );
          }
          return request.op === "read"
            ? options.readSettings()
            : options.writeSettings(request.values);
        })
        .then(
          (value) => this.#sendSettingsReply({ id: request.id, ok: true, value }),
          (error) =>
            this.#sendSettingsReply({
              id: request.id,
              ok: false,
              error:
                request.op === "windowOpen"
                  ? error instanceof Error && error.message
                    ? error.message.slice(0, 512)
                    : "CodexHost Desktop Shell managed windows are unavailable"
                  : request.op === "windowClose"
                    ? "Could not close the CodexHost Desktop Shell window"
                    : request.op === "showHost"
                      ? "Could not open the CodexHost Desktop Shell window"
                      : request.op === "watchUnread" || request.op === "unwatchUnread"
                        ? "Could not subscribe to Host Thread unread state"
                        : request.op === "watchNotifications" ||
                            request.op === "unwatchNotifications"
                          ? "Could not subscribe to Host notifications"
                          : request.op === "harness"
                            ? "Could not read Harness metadata"
                            : request.op === "activity"
                              ? "Could not read Host activity"
                              : "Could not read or save backend settings",
            }),
        )
        .finally(() => {
          this.#inFlightByLane[lane]--;
          this.#hostCalls.delete(task);
        });
      this.#hostCalls.add(task);
    });
  }

  #sendSettingsReply(reply: Reply) {
    if (this.#child.connected) this.#child.send({ reply }, () => undefined);
  }

  async activate(entry: ExtensionBackendEntry): Promise<void> {
    if (this.#activated || this.#stopping) throw new Error("Backend cannot be activated twice");
    this.#activated = true;
    this.#entry = entry;
    const methods = await this.#request({ op: "activate", entry }, 5_000);
    if (!Array.isArray(methods) || !methods.every((method) => typeof method === "string"))
      throw new Error("Invalid backend activation response");
    if (!this.#child.connected || this.#stopping) throw new Error("Backend is not active");
    for (const method of methods) this.#methods.add(method);
  }

  invoke(method: string, params: unknown): Promise<unknown> {
    if (this.#stopping || !this.#methods.has(method))
      throw new Error("Backend method is not registered");
    if (this.#pending.size >= 32) throw new Error("Too many pending backend calls");
    return this.#request({ op: "invoke", method, params }, 10_000);
  }

  stop(): Promise<void> {
    return (this.#stop ??= this.#dispose());
  }

  async #dispose(): Promise<void> {
    this.#stopping = true;
    try {
      if (!this.#reaped && this.#child.connected) await this.#request({ op: "dispose" }, 1_000);
    } finally {
      await this.terminate();
    }
  }

  #killTreeSync = (): void => {
    const pid = this.#child.pid;
    if (pid === undefined || this.#reaped) return;
    this.#reaped = true;
    if (process.platform !== "win32") {
      try {
        process.kill(-pid, "SIGKILL");
        return;
      } catch {
        // Fall back to the direct child if the group no longer exists.
      }
    } else if (this.#child.exitCode === null && this.#child.signalCode === null) {
      terminateWindowsProcessTreeSync(pid, { timeoutMs: 2_000 });
    }
    try {
      this.#child.kill("SIGKILL");
    } catch {
      // Process may already have exited.
    }
  };

  async #killTreeAsync(): Promise<void> {
    const pid = this.#child.pid;
    if (pid === undefined || this.#reaped) return;
    this.#reaped = true;
    if (process.platform !== "win32") {
      try {
        process.kill(-pid, "SIGKILL");
        return;
      } catch {
        // Fall back to the direct child if the group no longer exists.
      }
    } else if (this.#child.exitCode === null && this.#child.signalCode === null) {
      await terminateWindowsProcessTree(pid, {
        exited: this.#closed,
        hasExited: () => this.#child.exitCode !== null || this.#child.signalCode !== null,
        timeoutMs: 2_000,
      });
    }
    try {
      this.#child.kill("SIGKILL");
    } catch {
      // Process may already have exited.
    }
  }

  #clearUnreadWatches(): void {
    for (const unsubscribe of this.#unreadWatches.values()) unsubscribe();
    this.#unreadWatches.clear();
  }

  #clearNotificationWatches(): void {
    for (const unsubscribe of this.#notificationWatches.values()) unsubscribe();
    this.#notificationWatches.clear();
  }

  #getWindowService(): ExtensionBackendServices["windows"] {
    if (!this.#entry) throw new Error("Backend is not active");
    return (this.#windowService ??= createExtensionWindows(
      this.#entry.desktopShell,
      this.#entry.dataDir,
      this.#entry.hostDataDir,
      this.#env,
    ));
  }

  #effectiveHostDataDir(): string | undefined {
    if (!this.#entry) return undefined;
    if (typeof this.#entry.hostDataDir === "string" && path.isAbsolute(this.#entry.hostDataDir)) {
      return this.#entry.hostDataDir;
    }
    if (typeof this.#entry.dataDir === "string" && path.isAbsolute(this.#entry.dataDir)) {
      return this.#entry.dataDir;
    }
    return undefined;
  }

  #cleanupOrphanWindows(): Promise<void> {
    const windowIds = [...this.#openWindowIds];
    this.#openWindowIds.clear();
    if (windowIds.length === 0) return Promise.resolve();
    const hostDataDir = this.#effectiveHostDataDir();
    const primaryWindowId = this.#entry ? extensionWindowIdForDataDir(this.#entry.dataDir) : null;
    const tasks: Array<Promise<void>> = [];
    if (this.#windowService && primaryWindowId && windowIds.includes(primaryWindowId)) {
      tasks.push(this.#windowService.close().catch(() => undefined));
    }
    if (hostDataDir) {
      for (const windowId of windowIds) {
        if (this.#windowService && windowId === primaryWindowId) continue;
        tasks.push(closeExtensionWindowById(hostDataDir, windowId));
      }
    }
    if (tasks.length === 0) return Promise.resolve();
    const cleanup = Promise.allSettled(tasks).then(() => undefined);
    this.#windowCleanups.add(cleanup);
    void cleanup.finally(() => {
      this.#windowCleanups.delete(cleanup);
    });
    return cleanup;
  }

  async terminate(): Promise<void> {
    this.#stopping = true;
    this.#clearUnreadWatches();
    this.#clearNotificationWatches();
    const orphanCleanup = this.#cleanupOrphanWindows();
    await this.#killTreeAsync();
    await this.#closed;
    await Promise.allSettled([...this.#hostCalls, orphanCleanup, ...this.#windowCleanups]);
  }

  #request(command: Command, timeout: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = ++this.#nextId;
      let text: string;
      try {
        text = JSON.stringify({ ...command, id });
      } catch {
        throw new TypeError(IPC_ERRORS.invalidJson);
      }
      if (Buffer.byteLength(text) > MAX_IPC_BYTES) throw new RangeError(IPC_ERRORS.tooLarge);
      // Send the exact JSON checked above rather than reserializing the input.
      const finish = (reply: Reply) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        if (reply.ok) resolve(reply.value);
        else reject(new Error(reply.error));
      };
      const timer = setTimeout(() => {
        this.#methods.clear();
        void this.#killTreeAsync();
        finish({ id, ok: false, error: `Backend ${command.op} timed out` });
      }, timeout);
      this.#pending.set(id, finish);
      try {
        this.#child.send(text, (error) => {
          if (error) finish({ id, ok: false, error: error.message });
        });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }
}
