/**
 * Collaborative Agent browser command controller for `SidebarBrowser`.
 *
 * Implements `tabs`, `open`, `snapshot`, `run`, `console`, `network`, `screenshot`, `run-code`,
 * `close`, and `status` with strict `(tabKey, pageInstanceId)` binding, cross-host Peer port
 * forwarding without silent local fallback, hidden checkbox/label tolerance, and bounded settle.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Page } from "playwright-core";
import {
  REMOTE_PEER_HOST_ID_PREFIX,
  formatSidebarBrowserZodError,
  sidebarBrowserBridgeRequestSchema,
  sidebarBrowserCloseParamsSchema,
  sidebarBrowserConsoleParamsSchema,
  sidebarBrowserDialogParamsSchema,
  sidebarBrowserHandoffParamsSchema,
  sidebarBrowserNetworkParamsSchema,
  sidebarBrowserOpenParamsSchema,
  sidebarBrowserRunCodeParamsSchema,
  sidebarBrowserRunParamsSchema,
  sidebarBrowserScreenshotParamsSchema,
  sidebarBrowserSnapshotParamsSchema,
  sidebarBrowserStatusParamsSchema,
  type JsonObject,
  type JsonValue,
  type SidebarBrowserActionObservation,
  type SidebarBrowserBridgeRequest,
  type SidebarBrowserBridgeResponse,
  type SidebarBrowserPendingDialog,
} from "@codexhost/shared-contracts";
import { isSidebarBrowserTabKey } from "@codexhost/shared-contracts/sidebar-browser";
import { isChromeExtensionTabKey } from "@codexhost/shared-contracts/chrome-extension-browser";

import type { PeerPortForwardClient, PeerPortForwardEndpoint } from "./peer-port-forward-client.ts";
import {
  buildPendingDialogObservation,
  formatPendingDialogSnapshotText,
} from "./sidebar-browser-dialog.ts";
import type { ActionDiagnosticsWindow } from "./sidebar-browser-diagnostics.ts";
import { captureSidebarBrowserSnapshot } from "./sidebar-browser-observe.ts";
import { trackAdoptedPopups } from "./sidebar-browser-popup.ts";
import {
  classifyRemotePeerUrl,
  createRunCodeSandboxCallbacks,
  executeInBrowserSandbox,
  persistTabScreenshot,
  raceWithTimeoutAndSignal,
} from "./sidebar-browser-sandbox.ts";
import { toSandboxJsonValue } from "./sidebar-browser-lifecycle.ts";
import {
  executeSidebarBrowserStep,
  raceActionWithDialog,
  raceWithSignal,
} from "./sidebar-browser-steps.ts";
import {
  UserTakeoverError,
  type AgentRunSession,
  type SidebarBrowserTab,
} from "./sidebar-browser-tab.ts";
import type { SidebarBrowser } from "./sidebar-browser.ts";

const DEFAULT_SETTLE_MS = 1500;
const DEFAULT_ACTION_TIMEOUT_MS = 10_000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000;
const DEFAULT_RUN_CODE_TIMEOUT_MS = 15_000;

import {
  SidebarBrowserCollabError,
  emptySettled,
  errorResponse,
  findLatestSidebarBinding,
  mapCollabRunError,
  okResponse,
  type ExternalTabOpenOptions,
  type ThreadTabBinding,
} from "./sidebar-browser-collab-errors.ts";
export { SidebarBrowserCollabError };

export interface SidebarBrowserCollabControllerOptions {
  readonly browser: Pick<
    SidebarBrowser,
    | "getTab"
    | "createOrGetTab"
    | "closeTab"
    | "listAllTabSummaries"
    | "onPopupAdopted"
    | "waitForPendingPopups"
  >;
  readonly getPeerClient?: (hostId: string) => PeerPortForwardEndpoint | undefined;
  readonly forwardClient?: PeerPortForwardClient;
  readonly openExternalTab?: (
    options: ExternalTabOpenOptions,
  ) => Promise<SidebarBrowserTab | undefined>;
  readonly reattachExternalTab?: (tabKey: string) => Promise<SidebarBrowserTab | undefined>;
  readonly closeExternalTab?: (tabKey: string) => Promise<boolean>;
  readonly getChromeExtensionSummary?: () => {
    readonly connected: boolean;
    readonly sharedTabs: readonly unknown[];
  };
}

export class SidebarBrowserCollabController {
  private readonly bindingsByThreadAndTab = new Map<string, ThreadTabBinding>();
  private readonly latestBindingByThread = new Map<string, ThreadTabBinding>();

  constructor(private readonly options: SidebarBrowserCollabControllerOptions) {}

  async execute(
    rawRequest: SidebarBrowserBridgeRequest,
    externalSignal?: AbortSignal,
  ): Promise<SidebarBrowserBridgeResponse> {
    const parsedReq = sidebarBrowserBridgeRequestSchema.safeParse(rawRequest);
    if (!parsedReq.success) {
      return errorResponse(
        "INVALID_ARGUMENT",
        formatSidebarBrowserZodError(parsedReq.error, "Invalid sidebar browser bridge request"),
      );
    }
    const req = parsedReq.data;
    const params = req.params ?? {};

    try {
      if (req.command !== "tabs" && req.command !== "open" && req.command !== "close") {
        await this.reattachExternalTabIfNeeded(
          req.callerThreadId,
          typeof params.tabKey === "string" ? params.tabKey : undefined,
        );
      }
      switch (req.command) {
        case "tabs": {
          const ext = this.options.getChromeExtensionSummary?.();
          return okResponse({
            tabs: this.options.browser.listAllTabSummaries() as unknown as JsonValue,
            ...(ext?.connected
              ? {
                  chromeExtensionConnected: true,
                  sharedChromeTabs: ext.sharedTabs as JsonValue,
                }
              : {}),
          });
        }
        case "open":
          return await this.handleOpen(req, params, externalSignal);
        case "snapshot":
          return await this.handleSnapshot(req, params, externalSignal);
        case "run":
          return await this.handleRun(req, params, externalSignal);
        case "dialog":
          return await this.handleDialog(req, params, externalSignal);
        case "console":
          return this.handleConsole(req, params);
        case "network":
          return this.handleNetwork(req, params);
        case "screenshot":
          return await this.handleScreenshot(req, params, externalSignal);
        case "run-code":
          return await this.handleRunCode(req, params, externalSignal);
        case "handoff":
          return this.handleHandoff(req, params);
        case "close":
          return await this.handleClose(req, params);
        case "status":
          return this.handleStatus(req, params);
      }
    } catch (error) {
      if (error instanceof SidebarBrowserCollabError) {
        return errorResponse(error.code, error.message, error.details);
      }
      if (error instanceof UserTakeoverError) {
        return errorResponse("USER_TOOK_OVER", error.message);
      }
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof Error && error.name === "TimeoutError") {
        return errorResponse("ACTION_TIMEOUT", message);
      }
      return errorResponse("ACTION_FAILED", message);
    }
  }

  private async reattachExternalTabIfNeeded(
    threadId: string,
    requestedTabKey: string | undefined,
  ): Promise<void> {
    if (!this.options.reattachExternalTab) return;
    const targetKey = requestedTabKey ?? this.latestBindingByThread.get(threadId)?.tabKey;
    if (!targetKey || !isChromeExtensionTabKey(targetKey)) return;
    if (this.options.browser.getTab(targetKey)?.hasPage) return;
    const restored = await this.options.reattachExternalTab(targetKey);
    if (restored?.pageInstanceId) {
      this.rememberBinding(threadId, targetKey, restored.pageInstanceId);
    }
  }

  private bindingKey(threadId: string, tabKey: string): string {
    return `${threadId}\0${tabKey}`;
  }

  private rememberBinding(threadId: string, tabKey: string, pageInstanceId: string): void {
    const binding: ThreadTabBinding = { tabKey, pageInstanceId };
    this.bindingsByThreadAndTab.set(this.bindingKey(threadId, tabKey), binding);
    this.latestBindingByThread.set(threadId, binding);
  }

  private forgetTabBindings(tabKey: string): void {
    for (const [key, binding] of [...this.bindingsByThreadAndTab]) {
      if (binding.tabKey === tabKey) this.bindingsByThreadAndTab.delete(key);
    }
    for (const [threadId, binding] of [...this.latestBindingByThread]) {
      if (binding.tabKey === tabKey) this.latestBindingByThread.delete(threadId);
    }
  }

  /**
   * Strict instance-bound tab resolution: never jumps to another page in `context.pages()`.
   * Throws `TAB_CLOSED` with alive tab summaries whenever the bound page was closed or replaced.
   */
  private resolveBoundTab(
    threadId: string,
    requestedTabKey: string | undefined,
  ): { tab: SidebarBrowserTab; page: Page; pageInstanceId: string } {
    const aliveDetails = (tabKey?: string): JsonObject => ({
      ...(tabKey === undefined ? {} : { tabKey }),
      aliveTabs: this.options.browser.listAllTabSummaries() as unknown as JsonValue,
    });

    let binding: ThreadTabBinding | undefined;
    let tabKey = requestedTabKey;

    if (tabKey !== undefined) {
      binding = this.bindingsByThreadAndTab.get(this.bindingKey(threadId, tabKey));
    } else {
      binding = this.latestBindingByThread.get(threadId);
      tabKey = binding?.tabKey;
    }

    if (tabKey === undefined) {
      throw new SidebarBrowserCollabError(
        "TAB_CLOSED",
        "No bound browser tab for this thread; call `open` or pass `tabKey`.",
        aliveDetails(),
      );
    }

    const tab = this.options.browser.getTab(tabKey);
    if (tab === undefined) {
      throw new SidebarBrowserCollabError(
        "TAB_CLOSED",
        `Browser tab "${tabKey}" is closed.`,
        aliveDetails(tabKey),
      );
    }

    const expectedInstanceId = binding?.pageInstanceId;
    const page = tab.getBoundPage(expectedInstanceId);
    const actualInstanceId = tab.pageInstanceId;
    if (page === undefined || actualInstanceId === undefined) {
      throw new SidebarBrowserCollabError(
        "TAB_CLOSED",
        `Browser page for tab "${tabKey}" was closed or replaced.`,
        aliveDetails(tabKey),
      );
    }

    if (binding === undefined) {
      this.rememberBinding(threadId, tabKey, actualInstanceId);
    }

    return { tab, page, pageInstanceId: actualInstanceId };
  }

  private async resolveTargetUrl(
    rawUrl: string,
    originHostId: string | undefined,
  ): Promise<{
    actualUrl: string;
    displayUrl: string;
    forwardScope: "local" | "remote";
  }> {
    const trimmed = rawUrl.trim();
    if (!/^https?:\/\//iu.test(trimmed)) {
      throw new SidebarBrowserCollabError(
        "INVALID_ARGUMENT",
        "Only HTTP and HTTPS URLs are supported.",
      );
    }
    const parsedUrl = URL.parse(trimmed);
    if (!parsedUrl) {
      throw new SidebarBrowserCollabError("INVALID_ARGUMENT", `Invalid URL: ${rawUrl}`);
    }

    if (originHostId?.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
      const classified = classifyRemotePeerUrl(parsedUrl);
      if (classified.kind === "rejected") {
        throw new SidebarBrowserCollabError(classified.code, classified.message, {
          originHostId,
          displayUrl: parsedUrl.href,
        });
      }
      if (classified.kind === "forwardable") {
        const peer = this.options.getPeerClient?.(originHostId);
        if (!peer || peer.state !== "connected") {
          throw new SidebarBrowserCollabError(
            "PEER_OFFLINE",
            `Remote peer "${originHostId}" is offline; refusing to access Hub localhost.`,
            { originHostId, displayUrl: classified.parsed.href },
          );
        }
        if (!this.options.forwardClient || peer.manifest?.capabilities?.portForward !== 1) {
          throw new SidebarBrowserCollabError(
            "FORWARD_FAILED",
            `Remote peer "${originHostId}" does not support localhost port forwarding.`,
            { originHostId, displayUrl: classified.parsed.href },
          );
        }
        try {
          const binding = await this.options.forwardClient.ensureForward(
            peer,
            classified.remoteHost,
            classified.remotePort,
          );
          const forwarded = new URL(classified.parsed.href);
          forwarded.hostname =
            classified.parsed.protocol === "https:" &&
            classified.remoteHost === "localhost" &&
            !binding.remapped
              ? "localhost"
              : "127.0.0.1";
          forwarded.port = String(binding.localPort);
          return {
            actualUrl: forwarded.href,
            displayUrl: classified.parsed.href,
            forwardScope: "remote",
          };
        } catch (error) {
          throw new SidebarBrowserCollabError(
            "FORWARD_FAILED",
            `Failed to forward ${classified.parsed.href} from remote peer "${originHostId}": ${
              error instanceof Error ? error.message : String(error)
            }`,
            { originHostId, displayUrl: classified.parsed.href },
          );
        }
      }
    }

    return {
      actualUrl: parsedUrl.href,
      displayUrl: parsedUrl.href,
      forwardScope: "local",
    };
  }

  private async handleOpen(
    req: SidebarBrowserBridgeRequest,
    rawParams: JsonObject,
    externalSignal?: AbortSignal,
  ): Promise<SidebarBrowserBridgeResponse> {
    const parsed = sidebarBrowserOpenParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      return errorResponse(
        "INVALID_ARGUMENT",
        parsed.error.issues[0]?.message ?? "Invalid open parameters",
      );
    }
    const params = parsed.data;
    if (params.tabKey !== undefined && !isSidebarBrowserTabKey(params.tabKey)) {
      return errorResponse("INVALID_ARGUMENT", `Invalid tabKey: ${params.tabKey}`);
    }

    const resolvedUrl = await this.resolveTargetUrl(params.url, req.originHostId);
    externalSignal?.throwIfAborted();
    const agentLabel = req.agentLabel ?? "Agent";
    const tabInit = {
      collabTab: true,
      createdByAgent: true,
      boundThreadId: req.callerThreadId,
      boundAgentLabel: agentLabel,
      ...(req.originHostId === undefined ? {} : { originHostId: req.originHostId }),
    };
    const create = (key = `collab:${randomUUID()}`) =>
      this.options.browser.createOrGetTab(key, tabInit);
    const wantsChrome =
      params.target === "chrome" ||
      (params.tabKey !== undefined && isChromeExtensionTabKey(params.tabKey));
    const wantsSidebar = params.target === "sidebar";
    let tab: SidebarBrowserTab | undefined;
    if (wantsChrome) {
      tab = await this.options.openExternalTab?.({
        tabKey: params.tabKey,
        url: resolvedUrl.actualUrl,
        newTab: params.newTab,
        tabInit,
      });
      if (tab === undefined) {
        return errorResponse(
          "SIDEBAR_BROWSER_UNAVAILABLE",
          "No connected Chrome extension was found. Install and connect the CodexHost Chrome Extension first.",
        );
      }
      tab.bindCollab({
        threadId: req.callerThreadId,
        agentLabel,
        ...(req.originHostId === undefined ? {} : { originHostId: req.originHostId }),
      });
    } else if (params.newTab === true) {
      tab = create();
    } else if (params.tabKey !== undefined) {
      const existing = this.options.browser.getTab(params.tabKey);
      if (existing !== undefined) {
        if (existing.controlMode === "user_control") {
          return errorResponse("USER_IN_CONTROL", "User currently controls this browser tab.", {
            tabKey: existing.key,
          });
        }
        existing.bindCollab({
          threadId: req.callerThreadId,
          agentLabel,
          ...(req.originHostId === undefined ? {} : { originHostId: req.originHostId }),
        });
        tab = existing;
      } else {
        tab = create(params.tabKey);
      }
    } else {
      const existingBinding = wantsSidebar
        ? findLatestSidebarBinding(
            req.callerThreadId,
            this.latestBindingByThread.get(req.callerThreadId),
            this.bindingsByThreadAndTab,
          )
        : this.latestBindingByThread.get(req.callerThreadId);
      const existing = existingBinding
        ? this.options.browser.getTab(existingBinding.tabKey)
        : undefined;
      if (existing !== undefined && existing.getBoundPage(existingBinding?.pageInstanceId)) {
        if (existing.controlMode === "user_control") {
          return errorResponse("USER_IN_CONTROL", "User currently controls this browser tab.", {
            tabKey: existing.key,
          });
        }
        existing.bindCollab({
          threadId: req.callerThreadId,
          agentLabel,
          ...(req.originHostId === undefined ? {} : { originHostId: req.originHostId }),
        });
        tab = existing;
      } else {
        tab = create();
      }
    }

    if (tab === undefined) {
      return errorResponse(
        "TAB_LIMIT_REACHED",
        "Maximum sidebar browser tab limit reached and all tabs are protected.",
      );
    }
    if (tab.controlMode === "user_control") {
      return errorResponse("USER_IN_CONTROL", "User currently controls this browser tab.", {
        tabKey: tab.key,
      });
    }

    const session = await tab.beginAgentRun({
      threadId: req.callerThreadId,
      agentLabel,
      ...(externalSignal === undefined ? {} : { externalSignal }),
    });
    try {
      const actionSeq = session.reportAction("navigate", `Opening ${resolvedUrl.displayUrl}`);
      this.assertSessionActive(tab, session);
      tab.setUrlMapping({
        actualUrl: resolvedUrl.actualUrl,
        displayUrl: resolvedUrl.displayUrl,
        forwardRemote: resolvedUrl.forwardScope === "remote",
      });

      const { page, pageInstanceId } = await raceWithSignal(tab.ensurePage(), session.signal);
      this.assertSessionActive(tab, session, pageInstanceId);
      if (tab.dialogManager?.hasPendingDialog) {
        await tab.dialogManager.clear("navigation");
      }
      this.assertSessionActive(tab, session, pageInstanceId);
      await tab.applyAgentViewport({
        ...(params.viewport === undefined ? {} : { viewport: params.viewport }),
        ...(params.viewportMode === undefined ? {} : { viewportMode: params.viewportMode }),
        ...(params.device === undefined ? {} : { device: params.device }),
      });
      this.assertSessionActive(tab, session, pageInstanceId);

      const diagnostics = tab.diagnostics;
      diagnostics?.beginOpenNavigation();
      const actionWindow = diagnostics?.beginActionWindow(actionSeq);

      const navTimeout = params.timeoutMs ?? req.timeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
      this.assertSessionActive(tab, session, pageInstanceId);
      if (tab.dialogManager?.hasPendingDialog) {
        await tab.dialogManager.clear("navigation");
      }
      try {
        await raceActionWithDialog(
          tab,
          (actionSignal) =>
            page.goto(resolvedUrl.actualUrl, {
              waitUntil: "domcontentloaded",
              timeout: navTimeout,
              signal: actionSignal,
            }),
          session.signal,
        );
      } catch (navError) {
        if (actionWindow) diagnostics?.endActionWindow(actionWindow);
        if (tab.dialogManager?.hasPendingDialog || page.isClosed() || tab.currentPage !== page) {
          await tab.dialogManager?.clear("navigation_error");
        }
        throw navError;
      }
      this.assertSessionActive(tab, session, pageInstanceId);

      this.rememberBinding(req.callerThreadId, tab.key, pageInstanceId);
      const finished = await this.finishWithObservation({
        tab,
        page,
        pageInstanceId,
        session,
        actionWindow,
        settleMs: params.settleMs ?? DEFAULT_SETTLE_MS,
        preferDelta: false,
        skipSnapshot: params.noSnapshot === true,
        fallbackDisplayUrl: resolvedUrl.displayUrl,
      });

      const viewport = tab.currentViewport();
      return okResponse({
        tabKey: tab.key,
        pageInstanceId,
        url: finished.displayUrl,
        actualUrl: page.url(),
        title: finished.title,
        forwardScope: resolvedUrl.forwardScope,
        device: tab.devicePreset,
        viewportMode: tab.viewportMode,
        viewport: { width: viewport.width, height: viewport.height },
        ...(finished.pendingDialog === undefined
          ? {}
          : { pendingDialog: finished.pendingDialog as unknown as JsonValue }),
        observation: finished.observation as unknown as JsonValue,
      });
    } catch (error) {
      return this.mapRunError(error, tab, session.epoch, 0, 1);
    } finally {
      session.finish();
    }
  }

  private async handleSnapshot(
    req: SidebarBrowserBridgeRequest,
    rawParams: JsonObject,
    externalSignal?: AbortSignal,
  ): Promise<SidebarBrowserBridgeResponse> {
    const parsed = sidebarBrowserSnapshotParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      return errorResponse(
        "INVALID_ARGUMENT",
        parsed.error.issues[0]?.message ?? "Invalid snapshot parameters",
      );
    }
    const params = parsed.data;
    const { tab, page, pageInstanceId } = this.resolveBoundTab(req.callerThreadId, params.tabKey);
    const buildDialogSnapshotResponse = (pendingDialog: SidebarBrowserPendingDialog) => {
      const displayUrl = tab.currentDisplayUrl() ?? tab.toDisplayUrl(page.url());
      return okResponse({
        tabKey: tab.key,
        pageInstanceId,
        rev: tab.lastSnapshot?.rev ?? "r0",
        url: displayUrl,
        title: tab.currentTitle(),
        modalScoped: true,
        pendingDialog: pendingDialog as unknown as JsonValue,
        snapshot: {
          mode: "full",
          text: formatPendingDialogSnapshotText(pendingDialog),
          truncated: false,
          modalScoped: true,
        },
      });
    };
    const captureSnapshot = async (signal?: AbortSignal) => {
      tab.touchLease();
      const existingDialog = tab.pendingDialog;
      if (existingDialog !== undefined) {
        return buildDialogSnapshotResponse(existingDialog);
      }
      const outcome = await raceActionWithDialog(
        tab,
        async (actionSignal) => {
          await tab.refreshState();
          if (actionSignal.aborted) {
            throw actionSignal.reason instanceof Error
              ? actionSignal.reason
              : new Error("Action superseded by native dialog");
          }
          const displayUrl = tab.currentDisplayUrl() ?? tab.toDisplayUrl(page.url());
          const snap = await captureSidebarBrowserSnapshot({
            page,
            displayUrl,
            artifactsDirectory: tab.artifactsDirectory,
            previous: tab.lastSnapshot,
            interactive: params.interactive ?? true,
            full: params.full ?? false,
            ...(params.maxDepth === undefined ? {} : { maxDepth: params.maxDepth }),
            preferDelta: false,
            signal: actionSignal,
          });
          if (actionSignal.aborted) {
            throw actionSignal.reason instanceof Error
              ? actionSignal.reason
              : new Error("Action superseded by native dialog");
          }
          const title = await page.title().catch(() => tab.currentTitle());
          return { displayUrl, snap, title };
        },
        signal,
      );
      if (outcome.kind === "dialog") {
        return buildDialogSnapshotResponse(outcome.dialog);
      }
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new UserTakeoverError();
      }
      const { displayUrl, snap, title } = outcome.value;
      tab.lastSnapshot = snap.memory;
      tab.markFreshSnapshotCaptured();
      return okResponse({
        tabKey: tab.key,
        pageInstanceId,
        rev: snap.rev,
        ...(snap.previousRev === undefined ? {} : { previousRev: snap.previousRev }),
        url: displayUrl,
        title,
        modalScoped: snap.modalScoped,
        snapshot: snap.snapshot as unknown as JsonValue,
      });
    };

    return this.runCapture(
      req,
      tab,
      pageInstanceId,
      "Inspecting page",
      captureSnapshot,
      externalSignal,
    );
  }

  private async runCapture(
    req: SidebarBrowserBridgeRequest,
    tab: SidebarBrowserTab,
    pageInstanceId: string,
    actionText: string,
    capture: (signal?: AbortSignal) => Promise<SidebarBrowserBridgeResponse>,
    externalSignal?: AbortSignal,
  ): Promise<SidebarBrowserBridgeResponse> {
    if (tab.controlMode === "user_control" || tab.pendingDialog !== undefined) {
      return capture(externalSignal);
    }

    const session = await tab.beginAgentRun({
      threadId: req.callerThreadId,
      agentLabel: req.agentLabel ?? "Agent",
      ...(externalSignal === undefined ? {} : { externalSignal }),
    });
    try {
      session.reportAction("snapshot", actionText);
      this.assertSessionActive(tab, session, pageInstanceId);
      const response = await capture(session.signal);
      this.assertSessionActive(tab, session, pageInstanceId);
      return response;
    } catch (error) {
      return this.mapRunError(error, tab, session.epoch, 0, 1);
    } finally {
      session.finish();
    }
  }

  private async handleRun(
    req: SidebarBrowserBridgeRequest,
    rawParams: JsonObject,
    externalSignal?: AbortSignal,
  ): Promise<SidebarBrowserBridgeResponse> {
    const parsed = sidebarBrowserRunParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      return errorResponse(
        "INVALID_ARGUMENT",
        formatSidebarBrowserZodError(parsed.error, "Invalid run parameters"),
      );
    }
    const params = parsed.data;
    const { tab, page, pageInstanceId } = this.resolveBoundTab(req.callerThreadId, params.tabKey);

    if (tab.controlMode === "user_control") {
      return errorResponse("USER_IN_CONTROL", "User currently controls this browser tab.", {
        tabKey: tab.key,
      });
    }

    const usesRef = params.steps.some(
      (step) =>
        ("ref" in step && step.ref !== undefined) ||
        ("fromRef" in step && step.fromRef !== undefined) ||
        ("toRef" in step && step.toRef !== undefined),
    );
    if (tab.needsFreshSnapshot && usesRef) {
      return errorResponse(
        "STALE_AFTER_HANDOFF",
        "Control was handed back after human intervention; capture a fresh `snapshot` before using element refs.",
        { tabKey: tab.key },
      );
    }

    if (tab.pendingDialog !== undefined && params.steps[0]?.action !== "dialog") {
      return errorResponse(
        "ACTION_FAILED",
        `A native ${tab.pendingDialog.type} dialog is blocking the page; handle it first with a 'dialog' step or 'codexhost browser dialog accept|dismiss'.`,
        {
          tabKey: tab.key,
          pendingDialog: tab.pendingDialog as unknown as JsonValue,
        },
      );
    }

    const agentLabel = req.agentLabel ?? "Agent";
    const session = await tab.beginAgentRun({
      threadId: req.callerThreadId,
      agentLabel,
      ...(externalSignal === undefined ? {} : { externalSignal }),
    });

    let completedSteps = 0;
    const diagnostics = tab.diagnostics;
    const batchWindow = diagnostics?.beginActionWindow(tab.actionSeq + 1);
    const popupTracker = trackAdoptedPopups(this.options.browser, tab.key);

    try {
      const defaultTimeout = params.timeoutMs ?? req.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
      for (let i = 0; i < params.steps.length; i += 1) {
        const step = params.steps[i]!;
        this.assertSessionActive(tab, session, pageInstanceId);

        const stepTimeout = step.timeoutMs ?? defaultTimeout;
        const stepResult = await executeSidebarBrowserStep({
          tab,
          page,
          step,
          session,
          timeoutMs: stepTimeout,
          assertActive: () => this.assertSessionActive(tab, session, pageInstanceId),
          createActionError: (message) => new SidebarBrowserCollabError("ACTION_FAILED", message),
        });
        this.assertSessionActive(tab, session, pageInstanceId);
        completedSteps += 1;

        if (stepResult.dialogOpened || tab.pendingDialog !== undefined) {
          if (params.steps[i + 1]?.action !== "dialog") break;
          continue;
        }

        if (params.stopOnHttpError && batchWindow && diagnostics) {
          const mid = diagnostics.peekWindowErrors(batchWindow);
          if (mid.failedRequests.length > 0 || mid.pageErrors.length > 0) break;
        }
      }

      const finished = await this.finishWithObservation({
        tab,
        page,
        pageInstanceId,
        session,
        actionWindow: batchWindow,
        settleMs: params.settleMs ?? DEFAULT_SETTLE_MS,
        preferDelta: true,
      });
      const openedTabs = await popupTracker.finalize();

      return okResponse({
        tabKey: tab.key,
        pageInstanceId,
        actionExecuted: true,
        completedSteps,
        totalSteps: params.steps.length,
        url: finished.displayUrl,
        title: finished.title,
        ...(openedTabs.length > 0 ? { openedTabs: openedTabs as unknown as JsonValue } : {}),
        ...(finished.pendingDialog === undefined
          ? {}
          : { pendingDialog: finished.pendingDialog as unknown as JsonValue }),
        observation: finished.observation as unknown as JsonValue,
      });
    } catch (error) {
      if (batchWindow) diagnostics?.endActionWindow(batchWindow);
      return this.mapRunError(error, tab, session.epoch, completedSteps, params.steps.length);
    } finally {
      popupTracker.dispose();
      session.finish();
    }
  }

  private async handleDialog(
    req: SidebarBrowserBridgeRequest,
    rawParams: JsonObject,
    externalSignal?: AbortSignal,
  ): Promise<SidebarBrowserBridgeResponse> {
    const parsed = sidebarBrowserDialogParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      return errorResponse(
        "INVALID_ARGUMENT",
        parsed.error.issues[0]?.message ?? "Invalid dialog parameters",
      );
    }
    const params = parsed.data;
    const { tab, page, pageInstanceId } = this.resolveBoundTab(req.callerThreadId, params.tabKey);

    if (tab.controlMode === "user_control") {
      return errorResponse("USER_IN_CONTROL", "User currently controls this browser tab.", {
        tabKey: tab.key,
      });
    }

    const manager = tab.dialogManager;
    if (manager === undefined || manager.pendingDialog === undefined) {
      return errorResponse("ACTION_FAILED", "No pending native browser dialog on this tab.", {
        tabKey: tab.key,
      });
    }

    const session = await tab.beginAgentRun({
      threadId: req.callerThreadId,
      agentLabel: req.agentLabel ?? "Agent",
      ...(externalSignal === undefined ? {} : { externalSignal }),
    });
    const diagnostics = tab.diagnostics;
    const actionLabel =
      params.action === "accept" ? "Accepting browser dialog" : "Dismissing browser dialog";
    const actionSeq = session.reportAction("dialog", actionLabel);
    const actionWindow = diagnostics?.beginActionWindow(actionSeq);

    try {
      this.assertSessionActive(tab, session, pageInstanceId);
      const handledDialog = await manager.respond({
        decision: params.action,
        promptText: params.promptText,
        signal: session.signal,
      });
      if (handledDialog === undefined) {
        if (actionWindow) diagnostics?.endActionWindow(actionWindow);
        return errorResponse("ACTION_FAILED", "No pending native browser dialog on this tab.", {
          tabKey: tab.key,
        });
      }
      this.assertSessionActive(tab, session, pageInstanceId);

      const finished = await this.finishWithObservation({
        tab,
        page,
        pageInstanceId,
        session,
        actionWindow,
        settleMs: params.settleMs ?? DEFAULT_SETTLE_MS,
        preferDelta: true,
      });

      return okResponse({
        tabKey: tab.key,
        pageInstanceId,
        action: params.action,
        handledDialog: handledDialog as unknown as JsonValue,
        ...(finished.pendingDialog === undefined
          ? {}
          : { pendingDialog: finished.pendingDialog as unknown as JsonValue }),
        url: finished.displayUrl,
        title: finished.title,
        observation: finished.observation as unknown as JsonValue,
      });
    } catch (error) {
      if (actionWindow) diagnostics?.endActionWindow(actionWindow);
      return this.mapRunError(error, tab, session.epoch, 0, 1);
    } finally {
      session.finish();
    }
  }

  private async finishWithObservation(params: {
    readonly tab: SidebarBrowserTab;
    readonly page: Page;
    readonly pageInstanceId: string;
    readonly session: AgentRunSession;
    readonly actionWindow?: ActionDiagnosticsWindow | undefined;
    readonly settleMs: number;
    readonly preferDelta: boolean;
    readonly skipSnapshot?: boolean | undefined;
    readonly fallbackDisplayUrl?: string | undefined;
  }): Promise<{
    readonly displayUrl: string;
    readonly title: string;
    readonly observation: SidebarBrowserActionObservation;
    readonly pendingDialog?: SidebarBrowserPendingDialog | undefined;
  }> {
    const { tab, page, pageInstanceId, session, actionWindow } = params;
    const diagnostics = tab.diagnostics;
    const makeDialogResult = (dialog: SidebarBrowserPendingDialog) => ({
      displayUrl:
        tab.currentDisplayUrl() ?? params.fallbackDisplayUrl ?? tab.toDisplayUrl(page.url()),
      title: tab.currentTitle(),
      pendingDialog: dialog,
      observation: buildPendingDialogObservation({
        dialog,
        rev: tab.lastSnapshot?.rev ?? "r0",
        previousRev: tab.lastSnapshot?.rev,
        diagnostics,
        actionWindow,
      }),
    });

    const immediateDialog = tab.pendingDialog;
    if (immediateDialog !== undefined) {
      return makeDialogResult(immediateDialog);
    }

    let settled = emptySettled();
    if (actionWindow && diagnostics) {
      const settleOutcome = await raceActionWithDialog(
        tab,
        (actionSignal) => diagnostics.waitForSettle(actionWindow, params.settleMs, actionSignal),
        session.signal,
      );
      if (settleOutcome.kind === "dialog") {
        return makeDialogResult(settleOutcome.dialog);
      }
      settled = settleOutcome.value;
    }
    this.assertSessionActive(tab, session, pageInstanceId);

    const observeOutcome = await raceActionWithDialog(
      tab,
      async (actionSignal) => {
        await tab.refreshState();
        this.assertSessionActive(tab, session, pageInstanceId);
        if (actionSignal.aborted) {
          throw actionSignal.reason instanceof Error
            ? actionSignal.reason
            : new Error("Action superseded by native dialog");
        }
        const displayUrl =
          tab.currentDisplayUrl() ?? params.fallbackDisplayUrl ?? tab.toDisplayUrl(page.url());
        const snap = params.skipSnapshot
          ? undefined
          : await captureSidebarBrowserSnapshot({
              page,
              displayUrl,
              artifactsDirectory: tab.artifactsDirectory,
              previous: tab.lastSnapshot,
              interactive: true,
              full: false,
              preferDelta: params.preferDelta,
              signal: actionSignal,
            });
        this.assertSessionActive(tab, session, pageInstanceId);
        if (actionSignal.aborted) {
          throw actionSignal.reason instanceof Error
            ? actionSignal.reason
            : new Error("Action superseded by native dialog");
        }
        const title = await page.title().catch(() => tab.currentTitle());
        return { displayUrl, snap, title };
      },
      session.signal,
    );
    if (observeOutcome.kind === "dialog") {
      return makeDialogResult(observeOutcome.dialog);
    }
    this.assertSessionActive(tab, session, pageInstanceId);

    const { displayUrl, snap, title } = observeOutcome.value;
    if (snap !== undefined) {
      tab.lastSnapshot = snap.memory;
      if (!params.preferDelta) {
        tab.markFreshSnapshotCaptured();
      }
    }

    const observation: SidebarBrowserActionObservation = {
      rev: snap?.rev ?? tab.lastSnapshot?.rev ?? "r0",
      ...(snap?.previousRev === undefined ? {} : { previousRev: snap.previousRev }),
      settled: settled.settled,
      hasErrors:
        settled.failedRequests.length > 0 ||
        settled.pageErrors.length > 0 ||
        settled.consoleErrors.length > 0,
      ...(snap?.modalScoped ? { modalScoped: true } : {}),
      failedRequests: settled.failedRequests,
      pendingRequests: settled.pendingRequests,
      pageErrors: settled.pageErrors,
      consoleErrors: settled.consoleErrors,
      ...(snap === undefined ? {} : { snapshot: snap.snapshot }),
    };

    return { displayUrl, title, observation };
  }

  private assertSessionActive(
    tab: SidebarBrowserTab,
    session: AgentRunSession,
    pageInstanceId?: string,
  ): void {
    if (tab.controlMode === "user_control" || tab.controlEpoch !== session.epoch) {
      throw new UserTakeoverError("User took over control of the browser tab.");
    }
    if (session.isFinished) {
      throw new Error("Agent run session finished");
    }
    if (session.signal.aborted) {
      throw session.signal.reason instanceof Error
        ? session.signal.reason
        : new UserTakeoverError();
    }
    if (pageInstanceId !== undefined && tab.getBoundPage(pageInstanceId) === undefined) {
      throw new SidebarBrowserCollabError("TAB_CLOSED", `Browser tab "${tab.key}" was closed.`, {
        tabKey: tab.key,
        aliveTabs: this.options.browser.listAllTabSummaries() as unknown as JsonValue,
      });
    }
  }

  private handleConsole(
    req: SidebarBrowserBridgeRequest,
    rawParams: JsonObject,
  ): SidebarBrowserBridgeResponse {
    const parsed = sidebarBrowserConsoleParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      return errorResponse(
        "INVALID_ARGUMENT",
        parsed.error.issues[0]?.message ?? "Invalid console parameters",
      );
    }
    const { tab } = this.resolveBoundTab(req.callerThreadId, parsed.data.tabKey);
    tab.touchLease();
    tab.refreshThinkingHold(req.callerThreadId);
    const result = tab.diagnostics?.queryConsole(parsed.data) ?? {
      items: [],
      total: 0,
      truncated: false,
      logFile: join(tab.artifactsDirectory, "console.ndjson"),
    };
    return okResponse({
      tabKey: tab.key,
      items: result.items as unknown as JsonValue,
      total: result.total,
      truncated: result.truncated,
      logFile: result.logFile,
    });
  }

  private handleNetwork(
    req: SidebarBrowserBridgeRequest,
    rawParams: JsonObject,
  ): SidebarBrowserBridgeResponse {
    const parsed = sidebarBrowserNetworkParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      return errorResponse(
        "INVALID_ARGUMENT",
        parsed.error.issues[0]?.message ?? "Invalid network parameters",
      );
    }
    const { tab } = this.resolveBoundTab(req.callerThreadId, parsed.data.tabKey);
    tab.touchLease();
    tab.refreshThinkingHold(req.callerThreadId);
    const result = tab.diagnostics?.queryNetwork(parsed.data) ?? {
      items: [],
      total: 0,
      truncated: false,
      logFile: join(tab.artifactsDirectory, "network.ndjson"),
    };
    return okResponse({
      tabKey: tab.key,
      items: result.items as unknown as JsonValue,
      total: result.total,
      truncated: result.truncated,
      logFile: result.logFile,
    });
  }

  private async handleScreenshot(
    req: SidebarBrowserBridgeRequest,
    rawParams: JsonObject,
    externalSignal?: AbortSignal,
  ): Promise<SidebarBrowserBridgeResponse> {
    const parsed = sidebarBrowserScreenshotParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      return errorResponse(
        "INVALID_ARGUMENT",
        parsed.error.issues[0]?.message ?? "Invalid screenshot parameters",
      );
    }
    const params = parsed.data;
    const { tab, pageInstanceId } = this.resolveBoundTab(req.callerThreadId, params.tabKey);
    const captureScreenshot = async (
      signal?: AbortSignal,
    ): Promise<SidebarBrowserBridgeResponse> => {
      tab.touchLease();

      const makeDialogBlockedResponse = (pendingDialog: SidebarBrowserPendingDialog) => {
        const viewport = tab.currentViewport();
        return okResponse({
          tabKey: tab.key,
          pageInstanceId,
          blockedByDialog: true,
          pendingDialog: pendingDialog as unknown as JsonValue,
          message: `Page is paused by a native ${pendingDialog.type} dialog; handle it with 'codexhost browser dialog accept|dismiss' before capturing a screenshot.`,
          viewport: { width: viewport.width, height: viewport.height },
          device: tab.devicePreset,
        });
      };

      const existingDialog = tab.pendingDialog;
      if (existingDialog !== undefined) {
        return makeDialogBlockedResponse(existingDialog);
      }

      // Ensure at least two animation frames and capture on the tab's own CDP session.
      const shotOutcome = await raceActionWithDialog(
        tab,
        async (actionSignal) => {
          const png = await tab.captureScreenshot({
            fullPage: params.fullPage === true,
            signal: actionSignal,
          });
          if (actionSignal.aborted) {
            throw actionSignal.reason instanceof Error
              ? actionSignal.reason
              : new Error("Action superseded by native dialog");
          }
          return png;
        },
        signal,
      );
      if (shotOutcome.kind === "dialog") {
        return makeDialogBlockedResponse(shotOutcome.dialog);
      }
      const isRemote = req.originHostId?.startsWith(REMOTE_PEER_HOST_ID_PREFIX) === true;
      const persisted = await persistTabScreenshot({
        tab,
        png: shotOutcome.value,
        isRemote,
        out: params.out,
        includeInlineFile: true,
      });

      return {
        ok: true,
        value: {
          tabKey: tab.key,
          pageInstanceId,
          file: persisted.file,
          width: persisted.width,
          height: persisted.height,
          viewport: persisted.viewport,
          device: persisted.device,
        },
        ...(persisted.inlineFile === undefined ? {} : { inlineFile: persisted.inlineFile }),
      };
    };
    return this.runCapture(
      req,
      tab,
      pageInstanceId,
      "Capturing screenshot",
      captureScreenshot,
      externalSignal,
    );
  }

  private async handleRunCode(
    req: SidebarBrowserBridgeRequest,
    rawParams: JsonObject,
    externalSignal?: AbortSignal,
  ): Promise<SidebarBrowserBridgeResponse> {
    if (req.callerThreadId.startsWith("client:")) {
      return errorResponse(
        "ACTION_FAILED",
        "run-code is restricted to managed agent threads and is unavailable for unmanaged client sessions.",
      );
    }
    const parsed = sidebarBrowserRunCodeParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      return errorResponse(
        "INVALID_ARGUMENT",
        formatSidebarBrowserZodError(parsed.error, "Invalid run-code parameters"),
      );
    }
    const params = parsed.data;
    const { tab, page, pageInstanceId } = this.resolveBoundTab(req.callerThreadId, params.tabKey);

    if (tab.controlMode === "user_control") {
      return errorResponse("USER_IN_CONTROL", "User currently controls this browser tab.", {
        tabKey: tab.key,
      });
    }

    const agentLabel = req.agentLabel ?? "Agent";
    const session = await tab.beginAgentRun({
      threadId: req.callerThreadId,
      agentLabel,
      ...(externalSignal === undefined ? {} : { externalSignal }),
    });

    const diagnostics = tab.diagnostics;
    const actionSeq = session.reportAction("code", "Running page script");
    const actionWindow = diagnostics?.beginActionWindow(actionSeq);
    const timeoutMs = params.timeoutMs ?? req.timeoutMs ?? DEFAULT_RUN_CODE_TIMEOUT_MS;
    const popupTracker = trackAdoptedPopups(this.options.browser, tab.key);

    const runController = new AbortController();
    let runRevoked = false;
    const forwardSessionAbort = () => {
      runRevoked = true;
      if (!runController.signal.aborted) {
        runController.abort(session.signal.reason);
      }
    };
    if (session.signal.aborted) {
      forwardSessionAbort();
    } else {
      session.signal.addEventListener("abort", forwardSessionAbort, { once: true });
    }
    const revokeRun = (reason: string) => {
      runRevoked = true;
      if (!runController.signal.aborted) {
        runController.abort(new Error(reason));
      }
    };

    try {
      const assertActive = () => this.assertSessionActive(tab, session, pageInstanceId);
      const assertRunActive = () => {
        this.assertSessionActive(tab, session, pageInstanceId);
        if (runRevoked || runController.signal.aborted) {
          throw new Error("Script execution was terminated");
        }
      };
      assertRunActive();
      const timeoutTimer = setTimeout(() => {
        revokeRun(`Action timed out after ${timeoutMs}ms`);
      }, timeoutMs);
      let sandboxRace:
        | Awaited<
            ReturnType<
              typeof raceActionWithDialog<Awaited<ReturnType<typeof executeInBrowserSandbox>>>
            >
          >
        | undefined;
      const isRemote = req.originHostId?.startsWith(REMOTE_PEER_HOST_ID_PREFIX) === true;
      try {
        sandboxRace = await raceActionWithDialog(
          tab,
          (actionSignal) => {
            const checkSandboxActive = () => {
              assertRunActive();
              if (actionSignal.aborted) {
                throw new Error("Script execution was terminated");
              }
            };
            return raceWithTimeoutAndSignal(
              executeInBrowserSandbox({
                code: params.code,
                page,
                signal: actionSignal,
                timeoutMs,
                assertActive: checkSandboxActive,
                ...createRunCodeSandboxCallbacks({
                  tab,
                  isRemote,
                  assertActive: checkSandboxActive,
                }),
                getViewport: () => tab.currentViewport(),
                shouldProbeActionRect: () => tab.viewerCount > 0,
                reportAction: (kind, text, targetRect) => {
                  session.reportAction(kind, text, targetRect);
                },
              }),
              timeoutMs,
              actionSignal,
            );
          },
          runController.signal,
        );
      } finally {
        clearTimeout(timeoutTimer);
        // Immediately revoke guest script capabilities once execution finishes, times out, or
        // pauses on a native dialog so dangling callbacks cannot mutate the page later.
        revokeRun(sandboxRace?.kind === "dialog" ? "native_dialog" : "Script execution completed");
      }
      assertActive();

      if (sandboxRace.kind === "dialog") {
        const dialog = sandboxRace.dialog;
        return okResponse({
          tabKey: tab.key,
          pageInstanceId,
          result: null,
          url: tab.currentDisplayUrl() ?? tab.toDisplayUrl(page.url()),
          title: tab.currentTitle(),
          pendingDialog: dialog as unknown as JsonValue,
          observation: buildPendingDialogObservation({
            dialog,
            rev: tab.lastSnapshot?.rev ?? "r0",
            previousRev: tab.lastSnapshot?.rev,
            diagnostics,
            actionWindow,
          }) as unknown as JsonValue,
        });
      }
      const sandboxOutcome = sandboxRace.value;

      const finished = await this.finishWithObservation({
        tab,
        page,
        pageInstanceId,
        session,
        actionWindow,
        settleMs: params.settleMs ?? DEFAULT_SETTLE_MS,
        preferDelta: true,
        skipSnapshot: params.noSnapshot === true,
      });
      const openedTabs = await popupTracker.finalize();

      return okResponse({
        tabKey: tab.key,
        pageInstanceId,
        result: toSandboxJsonValue(sandboxOutcome.value),
        ...(sandboxOutcome.logs.length > 0 ? { logs: [...sandboxOutcome.logs] } : {}),
        url: finished.displayUrl,
        title: finished.title,
        ...(openedTabs.length > 0 ? { openedTabs: openedTabs as unknown as JsonValue } : {}),
        ...(finished.pendingDialog === undefined
          ? {}
          : { pendingDialog: finished.pendingDialog as unknown as JsonValue }),
        observation: finished.observation as unknown as JsonValue,
      });
    } catch (error) {
      revokeRun("Script execution failed");
      if (actionWindow) diagnostics?.endActionWindow(actionWindow);
      return this.mapRunError(error, tab, session.epoch, 0, 1);
    } finally {
      popupTracker.dispose();
      revokeRun("Script session finished");
      session.signal.removeEventListener("abort", forwardSessionAbort);
      session.finish();
    }
  }

  private handleHandoff(
    req: SidebarBrowserBridgeRequest,
    rawParams: JsonObject,
  ): SidebarBrowserBridgeResponse {
    const parsed = sidebarBrowserHandoffParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      return errorResponse(
        "INVALID_ARGUMENT",
        parsed.error.issues[0]?.message ?? "Invalid handoff parameters",
      );
    }
    const { tab, page, pageInstanceId } = this.resolveBoundTab(
      req.callerThreadId,
      parsed.data.tabKey,
    );
    if (tab.controlMode === "user_control") {
      return errorResponse("USER_IN_CONTROL", "User currently controls this browser tab.", {
        tabKey: tab.key,
      });
    }
    const controlState = tab.requestHandoff({
      threadId: req.callerThreadId,
      agentLabel: req.agentLabel ?? "Agent",
      reason: parsed.data.reason,
      ...(req.originHostId === undefined ? {} : { originHostId: req.originHostId }),
    });
    return okResponse({
      tabKey: tab.key,
      pageInstanceId,
      controlMode: tab.controlMode,
      reason: parsed.data.reason,
      url: tab.currentDisplayUrl() ?? tab.toDisplayUrl(page.url()),
      title: tab.currentTitle(),
      controlState: controlState as unknown as JsonValue,
    });
  }

  private async handleClose(
    req: SidebarBrowserBridgeRequest,
    rawParams: JsonObject,
  ): Promise<SidebarBrowserBridgeResponse> {
    const parsed = sidebarBrowserCloseParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      return errorResponse(
        "INVALID_ARGUMENT",
        parsed.error.issues[0]?.message ?? "Invalid close parameters",
      );
    }
    const params = parsed.data;
    const tabKey = params.tabKey ?? this.latestBindingByThread.get(req.callerThreadId)?.tabKey;
    if (tabKey === undefined) {
      return errorResponse("TAB_CLOSED", "No browser tab specified or bound to this thread.");
    }
    const tab = this.options.browser.getTab(tabKey);
    if (tab === undefined) {
      return errorResponse("TAB_CLOSED", `Browser tab "${tabKey}" is already closed.`, {
        tabKey,
        aliveTabs: this.options.browser.listAllTabSummaries() as unknown as JsonValue,
      });
    }
    if (!tab.collabMeta.createdByAgent && params.force !== true) {
      return errorResponse(
        "ACTION_FAILED",
        `Refusing to close user-opened tab "${tabKey}" without force: true.`,
        { tabKey, createdByAgent: false },
      );
    }
    if (isChromeExtensionTabKey(tabKey) && this.options.closeExternalTab) {
      await this.options.closeExternalTab(tabKey);
    } else {
      await this.options.browser.closeTab(tabKey);
    }
    this.forgetTabBindings(tabKey);
    return okResponse({ tabKey, closed: true });
  }

  private handleStatus(
    req: SidebarBrowserBridgeRequest,
    rawParams: JsonObject,
  ): SidebarBrowserBridgeResponse {
    const parsed = sidebarBrowserStatusParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      return errorResponse(
        "INVALID_ARGUMENT",
        parsed.error.issues[0]?.message ?? "Invalid status parameters",
      );
    }
    const { tab, page, pageInstanceId } = this.resolveBoundTab(
      req.callerThreadId,
      parsed.data.tabKey,
    );
    tab.refreshThinkingHold(req.callerThreadId);
    const viewport = tab.currentViewport();
    return okResponse({
      tabKey: tab.key,
      pageInstanceId,
      controlMode: tab.controlMode,
      controlState: tab.currentControlState() as unknown as JsonValue,
      rev: tab.lastSnapshot?.rev ?? null,
      actionSeq: tab.actionSeq,
      needsFreshSnapshot: tab.needsFreshSnapshot,
      url: tab.currentDisplayUrl() ?? tab.toDisplayUrl(page.url()),
      title: tab.currentTitle(),
      device: tab.devicePreset,
      viewportMode: tab.viewportMode,
      viewport: { width: viewport.width, height: viewport.height },
      ...(tab.pendingDialog === undefined
        ? {}
        : { pendingDialog: tab.pendingDialog as unknown as JsonValue }),
      errorCounts: tab.diagnostics?.errorCounts(true) ?? {
        consoleErrors: 0,
        pageErrors: 0,
        failedRequests: 0,
      },
    });
  }

  private mapRunError(
    error: unknown,
    tab: SidebarBrowserTab,
    runEpoch: number,
    completedSteps: number,
    totalSteps: number,
  ): SidebarBrowserBridgeResponse {
    return mapCollabRunError(error, tab, runEpoch, completedSteps, totalSteps, () =>
      this.options.browser.listAllTabSummaries(),
    );
  }
}
