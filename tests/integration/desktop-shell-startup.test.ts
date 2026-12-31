import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import {
  installMainWorldBridge,
  type MainWorldShellEvent,
  type MainWorldWindow,
  type PreloadBridgeTransport,
} from "../../apps/desktop-shell/src/preload/main-world-bridge.ts";

// `jsdom` ships without type declarations and this project has no `@types/jsdom`,
// so resolve it through CommonJS and type the small surface the tests use.
interface JsdomDocumentLike {
  readonly baseURI: string;
}
interface JsdomWindowLike {
  readonly document: JsdomDocumentLike;
  readonly location: { href: string };
  readonly navigator: unknown;
  readonly console: unknown;
  readonly ErrorEvent: new (type: string, init: Record<string, unknown>) => Event;
  readonly Element: new () => unknown;
  readonly CustomEvent: new (type: string, init?: Record<string, unknown>) => Event;
  eval(script: string): unknown;
  setTimeout(handler: () => void, timeout?: number): number;
}
interface JsdomInstance {
  readonly window: JsdomWindowLike;
}
type JsdomConstructor = new (
  html?: string,
  options?: { readonly url?: string; readonly runScripts?: string },
) => JsdomInstance;

const { JSDOM } = createRequire(import.meta.url)("jsdom") as { JSDOM: JsdomConstructor };

const MAIN_PAGE = "http://127.0.0.1:4400/?token=secret";

const HOME_ORIGIN = "http://127.0.0.1:4400";
const HOME_ORIGIN_NONCE = "test-home-origin-nonce";

const CONFIG = {
  appOrigin: "codexhost-app://localhost",
  onboarding: "/onboarding.html",
  loading: "/loading.html",
  isWindows: false,
  isMacos: false,
  supportsNativeDownloads: true,
  supportsSidebarBrowser: false,
  sidebarBrowserVersion: 1,
  zoomLadder: [100],
  initialZoomPercent: 100,
  bootId: "",
  homeOrigin: HOME_ORIGIN,
  homeOriginNonce: HOME_ORIGIN_NONCE,
};

interface Diagnostic {
  readonly kind: string;
  readonly page: string;
  readonly source: string;
  readonly message: string;
  readonly stack: string;
  readonly line: number | null;
  readonly column: number | null;
}

interface Registration {
  readonly unregister: () => Promise<boolean>;
  readonly unregistered: { value: boolean };
}

interface Harness {
  readonly window: JsdomWindowLike;
  readonly diagnostics: Diagnostic[];
  readonly cacheDeletes: string[];
  readonly warns: string[];
  readonly fallbackLookups: string[];
  readonly registrations: Registration[];
  readonly invokeCalls: string[];
  emit(event: MainWorldShellEvent): void;
  report(details: {
    message?: string;
    filename?: string;
    lineno?: number;
    colno?: number;
    stack?: string;
  }): void;
  reject(details: { reason: unknown }): void;
  failResource(tag: "script" | "link", value: string): void;
}

interface HarnessOptions {
  readonly url: string;
  readonly isMacos?: boolean;
  readonly homeOrigin?: string | null;
  readonly homeOriginNonce?: string;
  readonly serviceWorker?: "registrations" | "fallback" | "rejecting" | "absent";
  readonly cacheFailure?: boolean;
  readonly invoke?: "resolve" | "reject" | "throw";
  readonly rootChild?: boolean;
}

function createHarness(options: HarnessOptions): Harness {
  const dom = new JSDOM(
    '<!doctype html><html><head></head><body><div id="root"></div></body></html>',
    { url: options.url, runScripts: "outside-only" },
  );
  const window = dom.window;
  const document = window.document as unknown as {
    getElementById(id: string): { appendChild(node: unknown): void } | null;
    createElement(tag: string): any;
    head: { appendChild(node: unknown): void };
    body: { appendChild(node: unknown): void };
  };

  const diagnostics: Diagnostic[] = [];
  const invokeCalls: string[] = [];
  const cacheDeletes: string[] = [];
  const fallbackLookups: string[] = [];
  const registrations: Registration[] = [];
  const transportListeners = new Set<(event: MainWorldShellEvent) => void>();

  const transport: PreloadBridgeTransport = {
    invoke: (command: string, args?: Record<string, unknown>) => {
      invokeCalls.push(command);
      if (options.invoke === "throw") throw new Error("ipc boom");
      if (options.invoke === "reject") return Promise.reject(new Error("ipc rejected"));
      if (command === "startup_diagnostic_report" && args?.diagnostic) {
        diagnostics.push(args.diagnostic as Diagnostic);
      }
      return Promise.resolve(undefined);
    },
    subscribe: (listener) => {
      transportListeners.add(listener);
      return () => {
        transportListeners.delete(listener);
      };
    },
    getFolderPath: () => "",
  };

  Object.defineProperty(window, "caches", {
    configurable: true,
    value: {
      delete: (name: string) => {
        cacheDeletes.push(name);
        return options.cacheFailure === true
          ? Promise.reject(new Error("cache unavailable"))
          : Promise.resolve(true);
      },
    },
  });

  if (options.serviceWorker !== "absent") {
    const mode = options.serviceWorker ?? "registrations";
    const registration = (): Registration => {
      const state = { value: false };
      return {
        unregistered: state,
        unregister: () => {
          state.value = true;
          return Promise.resolve(true);
        },
      };
    };
    if (mode === "fallback") {
      Object.defineProperty(window.navigator, "serviceWorker", {
        configurable: true,
        value: {
          getRegistration: (scope: string) => {
            fallbackLookups.push(scope);
            const single = registration();
            registrations.push(single);
            return Promise.resolve(single);
          },
        },
      });
    } else {
      Object.defineProperty(window.navigator, "serviceWorker", {
        configurable: true,
        value: {
          getRegistrations: () =>
            mode === "rejecting"
              ? Promise.reject(new Error("service worker unavailable"))
              : Promise.resolve(
                  [registration(), registration()].map((item) => {
                    registrations.push(item);
                    return item;
                  }),
                ),
        },
      });
    }
  }

  const warns: string[] = [];
  (window.console as unknown as { warn: (value: string) => void }).warn = (value: string) => {
    warns.push(String(value));
  };

  if (options.rootChild === true) {
    document.getElementById("root")?.appendChild(document.createElement("span"));
  }

  installMainWorldBridge(
    window as unknown as MainWorldWindow,
    window.document as unknown as Document,
    transport,
    {
      ...CONFIG,
      isMacos: options.isMacos ?? false,
      homeOrigin: options.homeOrigin === undefined ? CONFIG.homeOrigin : options.homeOrigin,
      homeOriginNonce: options.homeOriginNonce ?? CONFIG.homeOriginNonce,
    },
  );

  return {
    window,
    diagnostics,
    invokeCalls,
    cacheDeletes,
    fallbackLookups,
    registrations,
    warns,
    emit(event) {
      for (const listener of [...transportListeners]) listener(event);
    },
    report(details) {
      const event = new window.ErrorEvent("error", {
        message: details.message ?? "Uncaught Error: boom",
        filename: details.filename ?? "",
        lineno: details.lineno ?? 0,
        colno: details.colno ?? 0,
        error: Object.assign(new Error(details.message ?? "Uncaught Error: boom"), {
          stack: details.stack,
        }),
      });
      (window as unknown as { dispatchEvent(event: Event): boolean }).dispatchEvent(event);
    },
    reject(details) {
      const event = new window.CustomEvent("unhandledrejection");
      Object.defineProperty(event, "reason", { value: details.reason });
      (window as unknown as { dispatchEvent(event: Event): boolean }).dispatchEvent(event);
    },
    failResource(tag, value) {
      const element = document.createElement(tag);
      element.setAttribute(tag === "script" ? "src" : "href", value);
      document.head.appendChild(element);
      element.dispatchEvent(new window.CustomEvent("error", { bubbles: true }));
    },
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("desktop shell startup script", () => {
  it("unregisters every service worker and deletes the shell cache before the app mounts", async () => {
    const harness = createHarness({ url: MAIN_PAGE });
    await settle();

    expect(harness.fallbackLookups).toEqual([]);
    expect(harness.registrations).toHaveLength(2);
    expect(harness.registrations.every((item) => item.unregistered.value)).toBe(true);
    expect(harness.cacheDeletes).toEqual(["codexhost-shell-v1"]);
    expect(harness.diagnostics).toEqual([]);
  });

  it("falls back to a single scoped lookup when getRegistrations is unavailable", async () => {
    const harness = createHarness({ url: MAIN_PAGE, serviceWorker: "fallback" });
    await settle();

    expect(harness.fallbackLookups).toEqual(["./"]);
    expect(harness.registrations).toHaveLength(1);
    expect(harness.registrations[0]?.unregistered.value).toBe(true);
    expect(harness.cacheDeletes).toEqual(["codexhost-shell-v1"]);
  });

  it("keeps clearing the cache when service worker cleanup fails, and the reverse", async () => {
    const workerFailure = createHarness({ url: MAIN_PAGE, serviceWorker: "rejecting" });
    await settle();
    expect(workerFailure.cacheDeletes).toEqual(["codexhost-shell-v1"]);
    expect(workerFailure.warns).toEqual([]);

    const cacheFailure = createHarness({ url: MAIN_PAGE, cacheFailure: true });
    await settle();
    expect(cacheFailure.registrations.every((item) => item.unregistered.value)).toBe(true);
    expect(cacheFailure.warns).toEqual([]);
  });

  it.each([
    ["onboarding page", "codexhost-app://localhost/onboarding.html"],
    ["loading page", "codexhost-app://localhost/loading.html"],
    ["blank document", "about:blank"],
    ["media preview route", "http://127.0.0.1:4400/api/file?path=%2Ftmp%2Fpreview.png"],
  ])("does nothing on the %s", async (_label, url) => {
    const harness = createHarness({ url });
    await settle();
    harness.report({});
    await settle();

    expect(harness.cacheDeletes).toEqual([]);
    expect(harness.registrations).toEqual([]);
    expect(harness.fallbackLookups).toEqual([]);
    expect(harness.diagnostics).toEqual([]);
  });

  it("does nothing inside a child frame", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: MAIN_PAGE,
      runScripts: "outside-only",
    });
    const frame = (
      dom.window.document as unknown as {
        createElement(tag: string): any;
        body: { appendChild(node: unknown): void };
      }
    ).createElement("iframe");
    (
      dom.window.document as unknown as { body: { appendChild(node: unknown): void } }
    ).body.appendChild(frame);
    const frameWindow = frame.contentWindow as unknown as JsdomWindowLike & {
      top: unknown;
      __CODEXHOST_DESKTOP_SHELL__?: unknown;
    };
    expect(frameWindow.top).not.toBe(frameWindow);

    const cacheDeletes: string[] = [];
    Object.defineProperty(frameWindow, "caches", {
      configurable: true,
      value: { delete: (name: string) => cacheDeletes.push(name) },
    });
    const transport: PreloadBridgeTransport = {
      invoke: () => Promise.resolve(undefined),
      subscribe: () => () => {},
      getFolderPath: () => "",
    };
    installMainWorldBridge(
      frameWindow as unknown as MainWorldWindow,
      frameWindow.document as unknown as Document,
      transport,
      CONFIG,
    );
    await settle();

    expect(cacheDeletes).toEqual([]);
    expect(frameWindow.__CODEXHOST_DESKTOP_SHELL__).toBeUndefined();
  });

  it("reports startup errors with the loopback origin and without the token", () => {
    const harness = createHarness({ url: MAIN_PAGE });
    harness.report({
      message: "Uncaught TypeError: cannot read properties of undefined",
      filename: "http://127.0.0.1:4400/assets/index.js?token=secret",
      lineno: 12,
      colno: 34,
      stack:
        "TypeError: cannot read properties of undefined\n    at boot (http://127.0.0.1:4400/assets/index.js?token=secret:12:34)\n    at main (http://127.0.0.1:4400/assets/index.js:9:1)",
    });

    expect(harness.diagnostics).toHaveLength(1);
    const diagnostic = harness.diagnostics[0];
    expect(diagnostic?.kind).toBe("error");
    expect(diagnostic?.page).toBe("http://127.0.0.1:4400/");
    expect(diagnostic?.source).toBe("http://127.0.0.1:4400/assets/index.js");
    expect(diagnostic?.message).toBe("Uncaught TypeError: cannot read properties of undefined");
    expect(diagnostic?.stack).toContain("TypeError: cannot read properties of undefined");
    expect(diagnostic?.stack).toContain("at boot (http://127.0.0.1:4400/assets/index.js");
    expect(diagnostic?.stack).toContain("at main (http://127.0.0.1:4400/assets/index.js:9:1)");
    expect(diagnostic?.stack).not.toContain("secret");
    expect(diagnostic?.line).toBe(12);
    expect(diagnostic?.column).toBe(34);
    expect(harness.invokeCalls).toContain("startup_diagnostic_report");
  });

  it("reports a failed script and stylesheet load as a resource error", () => {
    const harness = createHarness({ url: MAIN_PAGE });

    harness.failResource("script", "http://127.0.0.1:4400/assets/missing.js?token=secret");
    harness.failResource("link", "/assets/app.css?v=1");

    expect(harness.diagnostics.map((item) => item.kind)).toEqual([
      "resource-error",
      "resource-error",
    ]);
    expect(harness.diagnostics[0]?.source).toBe("http://127.0.0.1:4400/assets/missing.js");
    expect(harness.diagnostics[0]?.message).toBe("Startup resource failed to load");
    expect(harness.diagnostics[1]?.source).toBe("http://127.0.0.1:4400/assets/app.css");
    expect(harness.diagnostics[1]?.message).toBe("Startup resource failed to load");
  });

  it("reports unhandled rejections and redacts a bare bearer credential", () => {
    const harness = createHarness({ url: MAIN_PAGE });

    harness.reject({
      reason: { message: "boot request failed", stack: "Error: boot request failed\n    at load" },
    });
    harness.reject({ reason: "Authorization: Bearer abc123 rejected" });

    expect(harness.diagnostics.map((item) => item.kind)).toEqual([
      "unhandled-rejection",
      "unhandled-rejection",
    ]);
    expect(harness.diagnostics[0]?.message).toBe("boot request failed");
    expect(harness.diagnostics[0]?.stack).toContain("at load");
    expect(harness.diagnostics[1]?.message).toBe("[redacted]");
  });

  it("stops reporting once the app root has children", async () => {
    const harness = createHarness({ url: MAIN_PAGE });
    harness.report({ message: "first failure" });
    expect(harness.diagnostics).toHaveLength(1);

    (
      (harness.window.document as unknown as { getElementById(id: string): any }).getElementById(
        "root",
      ) as { appendChild(node: unknown): void }
    ).appendChild(
      (harness.window.document as unknown as { createElement(tag: string): unknown }).createElement(
        "div",
      ),
    );
    await settle();

    harness.report({ message: "second failure" });
    harness.reject({ reason: "third failure" });
    harness.failResource("script", "http://127.0.0.1:4400/assets/late.js");
    await settle();

    expect(harness.diagnostics).toHaveLength(1);
  });

  it("never reports more than ten diagnostics per load", () => {
    const harness = createHarness({ url: MAIN_PAGE });

    for (let index = 0; index < 12; index += 1) {
      harness.report({ message: `failure ${index}` });
    }

    expect(harness.diagnostics).toHaveLength(10);
    expect(harness.diagnostics.at(-1)?.message).toBe("failure 9");
  });

  it.each([["reject"], ["throw"]] as const)(
    "keeps a failing %s report from escaping into the page",
    async (mode) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        const harness = createHarness({ url: MAIN_PAGE, invoke: mode });

        expect(() => harness.report({ message: "startup failed" })).not.toThrow();
        await settle();

        expect(unhandled).toEqual([]);
        expect(
          harness.invokeCalls.filter((command) => command === "startup_diagnostic_report"),
        ).toHaveLength(1);
        expect(harness.diagnostics).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
  );

  it("uninstalls local bridges and stops diagnostics when host switches away from homeOrigin", () => {
    const harness = createHarness({ url: MAIN_PAGE });
    const win = harness.window as unknown as Record<string, unknown>;
    expect(win.__codexhostNotifications).toBeDefined();
    expect(win.__codexhostFonts).toBeDefined();
    expect(win.__DSH_HOST_PATHS__).toBeDefined();

    harness.emit({ type: "home-origin", origin: "http://127.0.0.1:54321" });
    harness.report({ message: "after remote host switch" });

    expect(win.__codexhostNotifications).toBeUndefined();
    expect(win.__codexhostFonts).toBeUndefined();
    expect(win.__DSH_HOST_PATHS__).toBeUndefined();
    expect(harness.diagnostics).toEqual([]);
  });

  it("does not install local diagnostics or bridges on a different loopback origin", () => {
    const harness = createHarness({ url: "http://127.0.0.1:54321/?token=remote" });
    const win = harness.window as unknown as Record<string, unknown>;
    const sync = win.__codexhostSyncHomeOrigin as (nonce: string, origin: string) => void;
    sync("wrong-nonce", "http://127.0.0.1:54321");

    harness.report({ message: "remote loopback error" });

    expect(harness.diagnostics).toEqual([]);
    expect(harness.invokeCalls).not.toContain("startup_diagnostic_report");
    expect(win.__codexhostNotifications).toBeUndefined();
    expect(win.__codexhostFonts).toBeUndefined();
    expect(win.__DSH_HOST_PATHS__).toBeUndefined();
  });

  it("installs local startup diagnostics once the exact homeOrigin is synced", () => {
    const harness = createHarness({ url: MAIN_PAGE, homeOrigin: null });
    harness.report({ message: "before sync" });
    expect(harness.diagnostics).toEqual([]);

    const win = harness.window as unknown as Record<string, unknown>;
    const sync = win.__codexhostSyncHomeOrigin as (nonce: string, origin: string) => void;
    sync(HOME_ORIGIN_NONCE, HOME_ORIGIN);

    harness.report({ message: "after sync" });
    expect(harness.diagnostics).toHaveLength(1);
    expect(harness.diagnostics[0]?.message).toBe("after sync");
  });
});

it.each([
  [true, "div", false, false, true],
  [true, "input", false, false, false],
  [true, "button", false, false, false],
  [true, "div", true, false, false],
  [true, "div", false, true, false],
  [false, "div", false, false, false],
])(
  "routes the shell context menu (mac=%s, tag=%s, pageMenu=%s, selected=%s)",
  (isMacos, tag, pageMenu, selected, opensPageMenu) => {
    const harness = createHarness({ url: MAIN_PAGE, isMacos: Boolean(isMacos) });
    harness.window.eval(`(() => {
      const target = document.createElement(${JSON.stringify(tag)});
      target.textContent = "fixture";
      document.body.appendChild(target);
      if (${pageMenu}) target.addEventListener("contextmenu", event => event.preventDefault());
      if (${selected}) window.getSelection().selectAllChildren(target);
      target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 120 }));
    })()`);
    expect(harness.invokeCalls.includes("show_page_menu")).toBe(opensPageMenu);
  },
);
