/**
 * Web boot kernel. It owns only the module system, Cordis loader, and a
 * framework-free boot page; plugin composition and the renderer handoff are
 * `bootClient` and `mountClient`. Built-in core entries mount the UI first;
 * optional external DSH plugins and the Web native extension host load after
 * mount with full failure isolation so a broken extension never white-screens.
 * @module @deepseek-ai/dsh-client-web/src/boot
 */
import { Context } from "@deepseek-ai/cordis";
import type {
  BootManifest,
  ClientModuleCreateOptions,
  ClientModuleSystem,
  DshWindow,
} from "@deepseek-ai/dsh-client-modules/client";
import type { WebNativeExtensionHostHandle } from "@deepseek-ai/dsh-client-ui-codexhost/src/client/native-extensions/index.ts";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import {
  clearHighlightResultCaches,
  clearSettledMarkdownAstCache,
  evictUnleasedControlledImageThumbnails,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  bootClient,
  bootStaticBuiltins,
  BUILTIN_CLIENT_PLUGIN_IDS,
  loadDeferredBuiltins,
  partitionBootManifest,
} from "./boot-client.ts";
import { BootPage } from "./boot-page.ts";
import { PwaInstall } from "./pwa-install.ts";
import { preventIosFocusZoom } from "./ios-focus-zoom.ts";
import { guardIosComposerPageScroll } from "./ios-composer-scroll.ts";
import { followNativeKeyboard } from "./native-keyboard/index.ts";
import { mountClient } from "./mount.ts";
import { loadStaticModules } from "./seed.ts";
import { installWindowDragRecall } from "./window-drag/recall.ts";
import { installWindowVisibilityGate, onSustainedWindowHidden } from "./window-visibility.ts";
import { installPostMountRecovery, type PostMountWindowLike } from "./post-mount-recovery.ts";
import { shouldEnableMobileWebBack } from "./mobile-web-back-policy.ts";
import "./base.css";

/** One statically bundled built-in plugin entry (already in the ESM graph). */
export interface BuiltinStaticPlugin {
  readonly id: string;
  readonly module: unknown;
}

/** One lazily code-split built-in plugin loaded via dynamic ESM `import()`. */
export interface BuiltinLazyPlugin {
  readonly id: string;
  readonly load: () => Promise<unknown>;
}

/** Unified static + deferred built-in plugin roster provided by the Vite shell. */
export interface BuiltinPluginRoster {
  readonly eager: readonly BuiltinStaticPlugin[];
  readonly deferredChrome: readonly BuiltinLazyPlugin[];
  readonly deferredSidebarTabs: readonly BuiltinLazyPlugin[];
}

/** Module transport and static built-in seams. */
export interface BootSeams extends Pick<ClientModuleCreateOptions, "loadBundle"> {
  readonly builtins?: BuiltinPluginRoster;
}

/** Whether `?extensions=off` disabled all optional extensions for this page load. */
export function areExtensionsDisabled(browser: Window | null | undefined): boolean {
  const search = browser?.location?.search;
  if (typeof search !== "string" || search.length === 0) return false;
  return new URLSearchParams(search).get("extensions")?.toLowerCase() === "off";
}

/** Browser boot entry consumed by `apps/web`. */
export class AppWebEntry {
  private readonly container: HTMLElement;
  private readonly seams: BootSeams | undefined;
  private readonly page: BootPage;
  private readonly pwaInstall: PwaInstall | undefined;
  private ctx: Context | undefined;
  private stopDragRecall: (() => void) | undefined;
  private stopKeyboardFollow: (() => void) | undefined;
  private stopWindowVisibilityGate: (() => void) | undefined;
  private stopSustainedHiddenCleanup: (() => void) | undefined;
  private stopPostMountRecovery: (() => void) | undefined;
  private nativeExtensions: WebNativeExtensionHostHandle | undefined;
  private stopDeferredWatcher: (() => void) | undefined;
  private disposed = false;
  private modules: ClientModuleSystem | undefined;
  private manifest: BootManifest | undefined;

  /**
   * Draw the boot page; {@link run} starts the loader.
   * @param container - Application mount point.
   * @param seams - Optional module transport replacement.
   */
  constructor(container: HTMLElement, seams?: BootSeams) {
    this.container = container;
    this.seams = seams;
    const browser = container.ownerDocument.defaultView;
    if (
      browser !== null &&
      !("dshDesktop" in browser) &&
      !("dshDesktopBoot" in browser) &&
      /^https?:$/u.test(browser.location.protocol)
    ) {
      this.pwaInstall = new PwaInstall(browser);
    }
    preventIosFocusZoom();
    guardIosComposerPageScroll();
    this.stopKeyboardFollow = followNativeKeyboard(browser);
    this.stopWindowVisibilityGate = installWindowVisibilityGate({
      document: container.ownerDocument,
      window: browser ?? undefined,
    });
    this.stopSustainedHiddenCleanup = onSustainedWindowHidden(() => {
      clearHighlightResultCaches();
      clearSettledMarkdownAstCache();
      evictUnleasedControlledImageThumbnails();
    });
    this.page = new BootPage(container);
  }

  /**
   * Load and activate built-in core entries, hand the mount point to the UI
   * renderer, then asynchronously activate optional external DSH plugins and
   * the Web native extension host unless `?extensions=off` is active.
   * @param onFailure - Optional carrier-owned fatal presentation; keeps the boot page visible.
   * @returns Resolves after application mount or failure reporting.
   */
  async run(onFailure?: (reason: unknown) => void): Promise<void> {
    try {
      // Boot-readiness gate: whichever bootstrap applies the injection table
      // settles this deferred once every row has taken effect — the served
      // index resolves it in the rendered tail, so the await returns on the
      // next microtask; an asynchronous bootstrap resolves it after its last
      // row, or rejects it into the failure rendering below. An absent global
      // means no bootstrap owns the document and there is nothing to wait for.
      await (globalThis as { __DSH_BOOT_READY__?: { promise: Promise<void> } }).__DSH_BOOT_READY__
        ?.promise;
      const win = globalThis as DshWindow;
      const transport = (
        globalThis as {
          __DSH_TRANSPORT__?: { loadBundle?: ClientModuleCreateOptions["loadBundle"] };
        }
      ).__DSH_TRANSPORT__;
      const hasCustomTransport =
        this.seams?.loadBundle !== undefined || transport?.loadBundle !== undefined;
      const browser = this.container.ownerDocument.defaultView;
      const extensionsOff = areExtensionsDisabled(browser);

      if (this.seams?.builtins !== undefined && !hasCustomTransport) {
        await this.runUnifiedStatic(win, this.seams.builtins, extensionsOff, onFailure);
        return;
      }

      const moduleLoader = win.__ModuleLoader__;
      if (moduleLoader === undefined) {
        throw new Error("web boot: window.__ModuleLoader__ bootstrap facade is missing");
      }
      this.modules = moduleLoader.create({
        boot: win.__DSH_BOOT__,
        staticModules: await loadStaticModules(),
        ...(transport?.loadBundle === undefined ? {} : { loadBundle: transport.loadBundle }),
        ...(this.seams?.loadBundle === undefined ? {} : { loadBundle: this.seams.loadBundle }),
      });
      this.manifest = this.modules.manifest;

      const { core, external } = partitionBootManifest(this.manifest);

      const prefetching = this.prefetchImmediateTier(core);
      const ctx = new Context();
      this.ctx = ctx;
      this.provideRuntimeServices(ctx, browser);
      this.page.setTotal(core.plugins.length);
      await prefetching;
      await bootClient({
        ctx,
        modules: this.modules,
        manifest: core,
        onEntryState: (name, state) => {
          if (onFailure === undefined || state !== "failed") this.page.setState(name, state);
        },
      });
      await this.awaitActiveLocale(ctx);
      this.stopDragRecall = installWindowDragRecall({ document: this.container.ownerDocument });
      await mountClient(ctx, this.container);
      this.installPostMountRecoveryGuard(browser);

      if (this.disposed || extensionsOff) return;

      if (external.length > 0 && win.__DSH_BOOT__ !== undefined) {
        this.loadExternalDshExtensions(
          win.__DSH_BOOT__,
          external.map((row) => row.id),
        );
      }

      await this.startNativeExtensions(ctx);
    } catch (reason) {
      console.error(reason);
      if (onFailure !== undefined) onFailure(reason);
      else this.page.fail(reason instanceof Error ? reason.message : String(reason));
    }
  }

  private provideRuntimeServices(ctx: Context, browser: Window | null): void {
    if (shouldEnableMobileWebBack(browser)) {
      ctx.provide("mobileWebBack", true);
    }
    if (this.pwaInstall !== undefined) ctx.provide("pwaInstall", this.pwaInstall);
  }

  /**
   * Unified static ESM boot path: activate Tier-0 built-in plugins directly from
   * Vite's module graph, mount immediately, then progressively activate deferred
   * UI chrome / right-sidebar plugins and lazily initialize the dynamic module
   * loader ONLY when external third-party DSH extensions are present.
   */
  private async runUnifiedStatic(
    win: DshWindow,
    builtins: BuiltinPluginRoster,
    extensionsOff: boolean,
    onFailure?: (reason: unknown) => void,
  ): Promise<void> {
    const ctx = new Context();
    this.ctx = ctx;
    this.provideRuntimeServices(ctx, this.container.ownerDocument.defaultView);
    this.page.setTotal(builtins.eager.length);

    const staticInternal = await bootStaticBuiltins({
      ctx,
      eager: builtins.eager,
      deferred: [...builtins.deferredChrome, ...builtins.deferredSidebarTabs],
      onEntryState: (name, state) => {
        if (onFailure === undefined || state !== "failed") this.page.setState(name, state);
      },
    });
    await this.awaitActiveLocale(ctx);
    this.stopDragRecall = installWindowDragRecall({ document: this.container.ownerDocument });
    await mountClient(ctx, this.container);
    this.installPostMountRecoveryGuard(this.container.ownerDocument.defaultView);

    if (this.disposed) return;

    this.scheduleDeferredBuiltins(ctx, builtins);

    if (extensionsOff) return;

    const externalEntries = extractExternalBootEntries(win.__DSH_BOOT__);
    if (externalEntries.length > 0 && win.__DSH_BOOT__ !== undefined) {
      void this.loadExternalDshExtensionsLazily(win, ctx, staticInternal, externalEntries);
    }

    void this.startNativeExtensions(ctx);
  }

  /** Await initial active-language lazy locale dictionaries before painting. */
  private async awaitActiveLocale(ctx: Context): Promise<void> {
    const locale = ctx.get("locale") as { awaitReady?: () => Promise<void> } | undefined;
    if (typeof locale?.awaitReady === "function") {
      await locale.awaitReady();
    }
  }

  /** Dynamically import and start the Web native extension host after first paint. */
  private async startNativeExtensions(ctx: Context): Promise<void> {
    if (this.disposed) return;
    try {
      const { startWebNativeExtensionHost } =
        await import("@deepseek-ai/dsh-client-ui-codexhost/src/client/native-extensions/index.ts");
      if (this.disposed) return;
      this.nativeExtensions = startWebNativeExtensionHost({
        ctx,
        document: this.container.ownerDocument,
      });
    } catch (error: unknown) {
      console.warn("[web-boot] native extension host failed to start:", error);
    }
  }

  /**
   * Load secondary built-in plugins after first paint:
   * - Group A (settings shell, right-sidebar host, shortcuts, directory picker, subagent, plan)
   *   activates immediately after the first painted frame.
   * - Group B (files, document preview, terminal, browser right-sidebar tabs) activates on
   *   demand as soon as the right sidebar expands, or during browser idle after Group A.
   */
  private scheduleDeferredBuiltins(ctx: Context, builtins: BuiltinPluginRoster): void {
    const scheduleAfterPaint = (task: () => void): (() => void) => {
      if (typeof requestAnimationFrame === "function") {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const raf = requestAnimationFrame(() => {
          timer = setTimeout(task, 0);
        });
        return () => {
          cancelAnimationFrame(raf);
          if (timer !== undefined) clearTimeout(timer);
        };
      }
      const timer = setTimeout(task, 0);
      return () => clearTimeout(timer);
    };

    const scheduleIdle = (task: () => void, timeoutMs: number): (() => void) => {
      const win = globalThis as typeof globalThis & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      if (typeof win.requestIdleCallback === "function") {
        const id = win.requestIdleCallback(task, { timeout: timeoutMs });
        return () => win.cancelIdleCallback?.(id);
      }
      const timer = setTimeout(task, Math.min(timeoutMs, 250));
      return () => clearTimeout(timer);
    };

    let tabsLoaded = false;
    let cancelIdle: (() => void) | undefined;
    let unsubSidebar: (() => void) | undefined;
    const triggerTabs = (): void => {
      if (tabsLoaded || this.disposed) return;
      tabsLoaded = true;
      cancelIdle?.();
      cancelIdle = undefined;
      unsubSidebar?.();
      unsubSidebar = undefined;
      void loadDeferredBuiltins(ctx, builtins.deferredSidebarTabs).then(() =>
        this.awaitActiveLocale(ctx),
      );
    };

    const cancelPaint = scheduleAfterPaint(() => {
      if (this.disposed) return;
      void loadDeferredBuiltins(ctx, builtins.deferredChrome)
        .then(async () => {
          if (this.disposed) return;
          await this.awaitActiveLocale(ctx);
          if (this.disposed || builtins.deferredSidebarTabs.length === 0) return;
          const sidebarRight = ctx.get("sidebarRight") as
            | {
                expanded?: {
                  getSnapshot(): boolean;
                  subscribe(listener: () => void): () => void;
                };
              }
            | undefined;
          if (sidebarRight?.expanded !== undefined) {
            if (sidebarRight.expanded.getSnapshot()) {
              triggerTabs();
              return;
            }
            unsubSidebar = sidebarRight.expanded.subscribe(() => {
              if (sidebarRight.expanded?.getSnapshot()) triggerTabs();
            });
          }
          cancelIdle = scheduleIdle(triggerTabs, 1500);
        })
        .catch((error: unknown) => {
          console.warn("[web-boot] deferred chrome plugins failed to load:", error);
        });
    });

    this.stopDeferredWatcher = () => {
      cancelPaint();
      cancelIdle?.();
      unsubSidebar?.();
    };
  }

  /**
   * Lazily initialize the dynamic CJS module loader ONLY when external third-party
   * DSH extensions are present in `__DSH_BOOT__`, sharing the unified runtime's
   * React/Cordis/Store/Slots/UI singletons.
   */
  private async loadExternalDshExtensionsLazily(
    win: DshWindow,
    ctx: Context,
    staticInternal: ReturnType<typeof bootStaticBuiltins> extends Promise<infer T> ? T : never,
    externalIds: readonly string[],
  ): Promise<void> {
    try {
      const staticModules = await loadStaticModules();
      if (this.disposed) return;
      const externalGraph = filterExternalBootGraph(win.__DSH_BOOT__, new Set(externalIds));
      if (externalGraph === undefined) return;

      const hasPreloadedClientModules =
        win.__ModuleLoader__ !== undefined &&
        win.__ModuleLoader__.mode === "queue" &&
        win.__ModuleLoader__.pendingQueue.some(
          (registration) =>
            registration.id === "@deepseek-ai/dsh-client-modules" ||
            registration.id === "@deepseek-ai/dsh-client-modules/client.js",
        );
      let modules: ClientModuleSystem;
      if (hasPreloadedClientModules && win.__ModuleLoader__ !== undefined) {
        modules = win.__ModuleLoader__.create({
          boot: externalGraph,
          staticModules,
        });
      } else {
        const clientModules = await import("@deepseek-ai/dsh-client-modules/client");
        if (this.disposed) return;
        const target = ensureLiveModuleLoaderTarget(win);
        modules = clientModules.createClientModuleSystem(
          target,
          { id: "@deepseek-ai/dsh-client-modules", exports: clientModules },
          { boot: externalGraph, staticModules },
        );
      }
      if (this.disposed) return;
      this.modules = modules;
      this.manifest = modules.manifest;
      staticInternal.setFallback(modules);
      await modules.entries.start(ctx.loader, {
        rev: modules.manifest.rev,
        modules: [],
        plugins: [],
      });
      if (this.disposed) return;
      await modules.entries.sync(externalGraph);
      if (this.disposed) return;
      const failures = modules.entries.state.getSnapshot().failures;
      for (const failure of failures) {
        console.warn(
          `[web-boot] external DSH extension "${failure.id}" failed to load; continuing with built-in UI: ${failure.message}`,
        );
      }
    } catch (error: unknown) {
      if (this.disposed) return;
      console.warn(
        "[web-boot] external DSH extension loading failed; continuing with built-in UI",
        error,
      );
    }
  }

  /** Dispose the native extension host, client plugin tree, and boot page. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopPostMountRecovery?.();
    this.stopPostMountRecovery = undefined;
    this.stopDeferredWatcher?.();
    this.stopDeferredWatcher = undefined;
    this.nativeExtensions?.dispose();
    this.nativeExtensions = undefined;
    this.pwaInstall?.dispose();
    this.stopDragRecall?.();
    this.stopDragRecall = undefined;
    this.stopSustainedHiddenCleanup?.();
    this.stopSustainedHiddenCleanup = undefined;
    this.stopKeyboardFollow?.();
    this.stopKeyboardFollow = undefined;
    this.stopWindowVisibilityGate?.();
    this.stopWindowVisibilityGate = undefined;
    const ctx = this.ctx;
    this.ctx = undefined;
    if (ctx !== undefined) await ctx.fiber.dispose();
    this.page.dispose();
  }

  private installPostMountRecoveryGuard(browser: Window | null): void {
    this.stopPostMountRecovery?.();
    this.stopPostMountRecovery = undefined;
    if (this.disposed || browser === null) return;
    this.stopPostMountRecovery = installPostMountRecovery({
      container: this.container,
      document: this.container.ownerDocument,
      window: browser as unknown as PostMountWindowLike,
    });
  }

  /** Prefetch stage-one core bundles and their dynamic requests before concurrent plugin imports. */
  private async prefetchImmediateTier(manifest: BootManifest): Promise<void> {
    const modules = this.modules;
    if (modules === undefined) return;
    await Promise.all(
      manifest.plugins
        .filter((row) => row.immediately)
        .map((row) =>
          modules.prefetch(row.id).catch((_prefetchError: unknown) => {
            // Prefetch only starts transport early; the Loader import retries and reports this bundle failure.
          }),
        ),
    );
  }

  /**
   * Reconcile optional external DSH plugins after built-in UI mount.
   * Failures are degraded and logged without disrupting the mounted application.
   */
  private loadExternalDshExtensions(rawGraph: unknown, externalIds: readonly string[]): void {
    const modules = this.modules;
    const manifest = this.manifest;
    if (modules === undefined || manifest === undefined) return;
    if (modules.manifest.rev !== manifest.rev) return;
    const externalSet = new Set(externalIds);
    void modules.entries
      .sync(rawGraph)
      .then(() => {
        if (this.disposed) return;
        const failures = modules.entries.state
          .getSnapshot()
          .failures.filter((failure) => externalSet.has(failure.id));
        for (const failure of failures) {
          console.warn(
            `[web-boot] external DSH extension "${failure.id}" failed to load; continuing with built-in UI: ${failure.message}`,
          );
        }
      })
      .catch((error: unknown) => {
        if (this.disposed) return;
        console.warn(
          "[web-boot] external DSH extension loading failed; continuing with built-in UI",
          error,
        );
      });
  }
}

/** Extract external (non-built-in) plugin ids from raw `window.__DSH_BOOT__` data. */
function extractExternalBootEntries(rawGraph: unknown): string[] {
  if (typeof rawGraph !== "object" || rawGraph === null) return [];
  const entries = (rawGraph as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return [];
  const external: string[] = [];
  for (const row of entries) {
    if (
      typeof row === "object" &&
      row !== null &&
      typeof (row as { id?: unknown }).id === "string"
    ) {
      const id = (row as { id: string }).id;
      if (!BUILTIN_CLIENT_PLUGIN_IDS.has(id)) external.push(id);
    }
  }
  return external;
}

/** Narrow a raw `__DSH_BOOT__` graph to external plugin rows so built-ins are never re-fetched. */
function filterExternalBootGraph(
  rawGraph: unknown,
  externalIds: ReadonlySet<string>,
): unknown | undefined {
  if (typeof rawGraph !== "object" || rawGraph === null) return undefined;
  const graph = rawGraph as {
    rev?: unknown;
    entries?: Array<{ id?: string; [key: string]: unknown }>;
    batches?: Array<{ entries?: string[]; [key: string]: unknown }>;
  };
  if (!Array.isArray(graph.entries)) return undefined;
  const entries = graph.entries.filter(
    (row) => typeof row?.id === "string" && externalIds.has(row.id),
  );
  if (entries.length === 0) return undefined;
  const batches = Array.isArray(graph.batches)
    ? graph.batches.filter(
        (batch) =>
          Array.isArray(batch?.entries) &&
          batch.entries.length > 0 &&
          batch.entries.every((id) => externalIds.has(id)),
      )
    : [];
  return { ...graph, entries, batches };
}

/** Ensure `window.__ModuleLoader__` exists in queue mode for lazy external module-system init. */
function ensureLiveModuleLoaderTarget(win: DshWindow) {
  const existing = win.__ModuleLoader__;
  if (existing !== undefined && existing.mode === "queue") return existing;
  const pendingQueue: Parameters<NonNullable<DshWindow["__ModuleLoader__"]>["load"]>[0][] = [];
  const facade: NonNullable<DshWindow["__ModuleLoader__"]> = {
    mode: "queue",
    pendingQueue,
    load(registration) {
      pendingQueue.push(registration);
    },
    create() {
      throw new Error("web boot: lazy module loader initialized directly");
    },
  };
  win.__ModuleLoader__ = facade;
  return facade;
}
