/**
 * Collaborative Agent browser command controller for `SidebarBrowser`.
 *
 * Implements `tabs`, `open`, `snapshot`, `run`, `console`, `network`, `screenshot`, `run-code`,
 * `close`, and `status` with strict `(tabKey, pageInstanceId)` binding, cross-host Peer port
 * forwarding without silent local fallback, hidden checkbox/label tolerance, and bounded settle.
 */

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { imageSize } from "image-size";
import type { Locator, Page } from "playwright-core";
import {
  REMOTE_PEER_HOST_ID_PREFIX,
  sidebarBrowserBridgeRequestSchema,
  sidebarBrowserCloseParamsSchema,
  sidebarBrowserConsoleParamsSchema,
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
  type SidebarBrowserActionStep,
  type SidebarBrowserBridgeRequest,
  type SidebarBrowserBridgeResponse,
  type SidebarBrowserErrorCode,
  type SidebarBrowserInlineFile,
} from "@codexhost/shared-contracts";
import {
  isSidebarBrowserTabKey,
  type SidebarBrowserActionKind,
  type SidebarBrowserTargetRect,
} from "@codexhost/shared-contracts/sidebar-browser";

import type { PeerPortForwardClient, PeerPortForwardEndpoint } from "./peer-port-forward-client.ts";
import { captureSidebarBrowserSnapshot } from "./sidebar-browser-observe.ts";
import { classifyRemotePeerUrl, executeInBrowserSandbox } from "./sidebar-browser-sandbox.ts";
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
const BOUNDING_BOX_PROBE_MS = 400;
const CHECKABLE_PROBE_MS = 500;

export class SidebarBrowserCollabError extends Error {
  constructor(
    readonly code: SidebarBrowserErrorCode,
    message: string,
    readonly details?: JsonObject,
  ) {
    super(message);
    this.name = "SidebarBrowserCollabError";
  }
}

interface ThreadTabBinding {
  readonly tabKey: string;
  readonly pageInstanceId: string;
}

export interface SidebarBrowserCollabControllerOptions {
  readonly browser: SidebarBrowser;
  readonly getPeerClient?: (hostId: string) => PeerPortForwardEndpoint | undefined;
  readonly forwardClient?: PeerPortForwardClient;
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
        parsedReq.error.issues[0]?.message ?? "Invalid sidebar browser bridge request",
      );
    }
    const req = parsedReq.data;
    const params = req.params ?? {};

    try {
      switch (req.command) {
        case "tabs":
          return okResponse({
            tabs: this.options.browser.listAllTabSummaries() as unknown as JsonValue,
          });
        case "open":
          return await this.handleOpen(req, params, externalSignal);
        case "snapshot":
          return await this.handleSnapshot(req, params, externalSignal);
        case "run":
          return await this.handleRun(req, params, externalSignal);
        case "console":
          return this.handleConsole(req, params);
        case "network":
          return this.handleNetwork(req, params);
        case "screenshot":
          return await this.handleScreenshot(req, params, externalSignal);
        case "run-code":
          return await this.handleRunCode(req, params, externalSignal);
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
    const agentLabel = req.agentLabel ?? "Agent";

    let tab: SidebarBrowserTab | undefined;
    if (params.newTab === true) {
      const freshKey = `collab:${randomUUID()}`;
      tab = this.options.browser.createOrGetTab(freshKey, {
        collabTab: true,
        createdByAgent: true,
        boundThreadId: req.callerThreadId,
        boundAgentLabel: agentLabel,
        ...(req.originHostId === undefined ? {} : { originHostId: req.originHostId }),
      });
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
        tab = this.options.browser.createOrGetTab(params.tabKey, {
          collabTab: true,
          createdByAgent: true,
          boundThreadId: req.callerThreadId,
          boundAgentLabel: agentLabel,
          ...(req.originHostId === undefined ? {} : { originHostId: req.originHostId }),
        });
      }
    } else {
      const existingBinding = this.latestBindingByThread.get(req.callerThreadId);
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
        const freshKey = `collab:${randomUUID()}`;
        tab = this.options.browser.createOrGetTab(freshKey, {
          collabTab: true,
          createdByAgent: true,
          boundThreadId: req.callerThreadId,
          boundAgentLabel: agentLabel,
          ...(req.originHostId === undefined ? {} : { originHostId: req.originHostId }),
        });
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
      if (params.viewport !== undefined || params.device !== undefined) {
        await tab.applyAgentViewport({
          ...(params.viewport === undefined ? {} : { viewport: params.viewport }),
          ...(params.device === undefined ? {} : { device: params.device }),
        });
        this.assertSessionActive(tab, session, pageInstanceId);
      }

      const diagnostics = tab.diagnostics;
      diagnostics?.beginOpenNavigation();
      const actionWindow = diagnostics?.beginActionWindow(actionSeq);

      const navTimeout = params.timeoutMs ?? req.timeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
      this.assertSessionActive(tab, session, pageInstanceId);
      await page.goto(resolvedUrl.actualUrl, {
        waitUntil: "domcontentloaded",
        timeout: navTimeout,
        signal: session.signal,
      });
      this.assertSessionActive(tab, session, pageInstanceId);

      const settled = actionWindow
        ? await diagnostics!.waitForSettle(
            actionWindow,
            params.settleMs ?? DEFAULT_SETTLE_MS,
            session.signal,
          )
        : emptySettled();
      this.assertSessionActive(tab, session, pageInstanceId);

      await tab.refreshState();
      this.assertSessionActive(tab, session, pageInstanceId);
      const displayUrl = tab.currentDisplayUrl() ?? resolvedUrl.displayUrl;
      const snap = await captureSidebarBrowserSnapshot({
        page,
        displayUrl,
        artifactsDirectory: tab.artifactsDirectory,
        previous: tab.lastSnapshot,
        interactive: true,
        full: false,
        preferDelta: false,
        signal: session.signal,
      });
      tab.lastSnapshot = snap.memory;
      tab.markFreshSnapshotCaptured();
      this.rememberBinding(req.callerThreadId, tab.key, pageInstanceId);

      const observation: SidebarBrowserActionObservation = {
        rev: snap.rev,
        ...(snap.previousRev === undefined ? {} : { previousRev: snap.previousRev }),
        settled: settled.settled,
        hasErrors:
          settled.failedRequests.length > 0 ||
          settled.pageErrors.length > 0 ||
          settled.consoleErrors.length > 0,
        ...(snap.modalScoped ? { modalScoped: true } : {}),
        failedRequests: settled.failedRequests,
        pendingRequests: settled.pendingRequests,
        pageErrors: settled.pageErrors,
        consoleErrors: settled.consoleErrors,
        snapshot: snap.snapshot,
      };

      const viewport = tab.currentViewport();
      return okResponse({
        tabKey: tab.key,
        pageInstanceId,
        url: displayUrl,
        actualUrl: page.url(),
        title: await page.title().catch(() => tab.currentTitle()),
        forwardScope: resolvedUrl.forwardScope,
        device: tab.devicePreset,
        viewport: { width: viewport.width, height: viewport.height },
        observation: observation as unknown as JsonValue,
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
    tab.touchLease();
    await tab.refreshState();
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
      ...(externalSignal === undefined ? {} : { signal: externalSignal }),
    });
    tab.lastSnapshot = snap.memory;
    tab.markFreshSnapshotCaptured();
    return okResponse({
      tabKey: tab.key,
      pageInstanceId,
      rev: snap.rev,
      ...(snap.previousRev === undefined ? {} : { previousRev: snap.previousRev }),
      url: displayUrl,
      title: await page.title().catch(() => tab.currentTitle()),
      modalScoped: snap.modalScoped,
      snapshot: snap.snapshot as unknown as JsonValue,
    });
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
        parsed.error.issues[0]?.message ?? "Invalid run parameters",
      );
    }
    const params = parsed.data;
    const { tab, page, pageInstanceId } = this.resolveBoundTab(req.callerThreadId, params.tabKey);

    if (tab.controlMode === "user_control") {
      return errorResponse("USER_IN_CONTROL", "User currently controls this browser tab.", {
        tabKey: tab.key,
      });
    }

    const usesRef = params.steps.some((step) => "ref" in step && step.ref !== undefined);
    if (tab.needsFreshSnapshot && usesRef) {
      return errorResponse(
        "STALE_AFTER_HANDOFF",
        "Control was handed back after human intervention; capture a fresh `snapshot` before using element refs.",
        { tabKey: tab.key },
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

    try {
      const defaultTimeout = params.timeoutMs ?? req.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
      for (const step of params.steps) {
        this.assertSessionActive(tab, session, pageInstanceId);

        const stepTimeout = step.timeoutMs ?? defaultTimeout;
        await this.executeStep(tab, page, pageInstanceId, step, session, stepTimeout);
        this.assertSessionActive(tab, session, pageInstanceId);
        completedSteps += 1;

        if (params.stopOnHttpError && batchWindow && diagnostics) {
          const mid = diagnostics.peekWindowErrors(batchWindow);
          if (mid.failedRequests.length > 0 || mid.pageErrors.length > 0) break;
        }
      }

      const settled = batchWindow
        ? await diagnostics!.waitForSettle(
            batchWindow,
            params.settleMs ?? DEFAULT_SETTLE_MS,
            session.signal,
          )
        : emptySettled();

      this.assertSessionActive(tab, session, pageInstanceId);

      await tab.refreshState();
      const displayUrl = tab.currentDisplayUrl() ?? tab.toDisplayUrl(page.url());
      const snap = await captureSidebarBrowserSnapshot({
        page,
        displayUrl,
        artifactsDirectory: tab.artifactsDirectory,
        previous: tab.lastSnapshot,
        interactive: true,
        full: false,
        preferDelta: true,
        signal: session.signal,
      });
      tab.lastSnapshot = snap.memory;

      const observation: SidebarBrowserActionObservation = {
        rev: snap.rev,
        ...(snap.previousRev === undefined ? {} : { previousRev: snap.previousRev }),
        settled: settled.settled,
        hasErrors:
          settled.failedRequests.length > 0 ||
          settled.pageErrors.length > 0 ||
          settled.consoleErrors.length > 0,
        ...(snap.modalScoped ? { modalScoped: true } : {}),
        failedRequests: settled.failedRequests,
        pendingRequests: settled.pendingRequests,
        pageErrors: settled.pageErrors,
        consoleErrors: settled.consoleErrors,
        snapshot: snap.snapshot,
      };

      return okResponse({
        tabKey: tab.key,
        pageInstanceId,
        actionExecuted: true,
        completedSteps,
        totalSteps: params.steps.length,
        url: displayUrl,
        title: await page.title().catch(() => tab.currentTitle()),
        observation: observation as unknown as JsonValue,
      });
    } catch (error) {
      if (batchWindow) diagnostics?.endActionWindow(batchWindow);
      return this.mapRunError(error, tab, session.epoch, completedSteps, params.steps.length);
    } finally {
      session.finish();
    }
  }

  private assertSessionActive(
    tab: SidebarBrowserTab,
    session: AgentRunSession,
    pageInstanceId?: string,
  ): void {
    if (tab.controlMode === "user_control" || tab.controlEpoch !== session.epoch) {
      throw new UserTakeoverError("User took over control of the browser tab.");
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

  private async executeStep(
    tab: SidebarBrowserTab,
    page: Page,
    pageInstanceId: string,
    step: SidebarBrowserActionStep,
    session: AgentRunSession,
    timeoutMs: number,
  ): Promise<void> {
    const signal = session.signal;
    const locator = resolveStepLocator(page, step);
    const label = step.label ?? describeStep(step);
    this.assertSessionActive(tab, session, pageInstanceId);

    if (step.action === "click" || step.action === "check") {
      const hiddenCheck = locator
        ? await probeHiddenCheckable(page, locator, Math.min(CHECKABLE_PROBE_MS, timeoutMs))
        : undefined;
      this.assertSessionActive(tab, session, pageInstanceId);
      if (hiddenCheck?.isHiddenCheckable) {
        if (step.action === "check") {
          const desired = step.checked !== false;
          if (hiddenCheck.checked === desired) {
            const rect = hiddenCheck.labelBox
              ? toTargetRect(hiddenCheck.labelBox, tab.currentViewport())
              : undefined;
            session.reportAction("check", label, rect);
            return;
          }
        }
        if (hiddenCheck.labelTarget !== undefined) {
          const rect = hiddenCheck.labelBox
            ? toTargetRect(hiddenCheck.labelBox, tab.currentViewport())
            : undefined;
          session.reportAction(step.action, label, rect);
          this.assertSessionActive(tab, session, pageInstanceId);
          const labelLocator =
            hiddenCheck.labelTarget.kind === "for-id"
              ? page.locator(`label[for=${JSON.stringify(hiddenCheck.labelTarget.id)}]`).first()
              : locator!.locator("xpath=ancestor::label[1]");
          await labelLocator.click({ timeout: timeoutMs, signal });
          return;
        }
        if (step.action === "click" && step.force === true) {
          session.reportAction("click", label);
          this.assertSessionActive(tab, session, pageInstanceId);
          await locator!.click({ force: true, timeout: timeoutMs, signal });
          return;
        }
        throw new SidebarBrowserCollabError(
          "ACTION_FAILED",
          `Hidden native <input type="${hiddenCheck.inputType}"> has no visible <label>; click its visible wrapper control or pass force: true.`,
        );
      }
    }

    const box = locator ? await probeBoundingBox(locator) : undefined;
    this.assertSessionActive(tab, session, pageInstanceId);
    const targetRect = box ? toTargetRect(box, tab.currentViewport()) : undefined;
    session.reportAction(step.action as SidebarBrowserActionKind, label, targetRect);
    this.assertSessionActive(tab, session, pageInstanceId);

    switch (step.action) {
      case "click":
        await locator!.click({
          ...(step.button === undefined ? {} : { button: step.button }),
          ...(step.clickCount === undefined ? {} : { clickCount: step.clickCount }),
          ...(step.force === undefined ? {} : { force: step.force }),
          timeout: timeoutMs,
          signal,
        });
        return;
      case "fill":
        await locator!.fill(step.value, { timeout: timeoutMs, signal });
        return;
      case "type":
        if (locator) {
          await locator.pressSequentially(step.text, {
            ...(step.delayMs === undefined ? {} : { delay: step.delayMs }),
            timeout: timeoutMs,
            signal,
          });
        } else {
          // Type one character at a time so takeover aborts immediately without residual keystrokes.
          for (const char of Array.from(step.text)) {
            this.assertSessionActive(tab, session, pageInstanceId);
            await page.keyboard.type(char);
            if (step.delayMs !== undefined && step.delayMs > 0) {
              await sleepWithSignal(step.delayMs, signal);
            }
          }
        }
        if (step.submit) {
          this.assertSessionActive(tab, session, pageInstanceId);
          await page.keyboard.press("Enter");
        }
        return;
      case "press":
        if (locator) {
          await locator.press(step.key, { timeout: timeoutMs, signal });
        } else {
          this.assertSessionActive(tab, session, pageInstanceId);
          await page.keyboard.press(step.key);
        }
        return;
      case "hover":
        await locator!.hover({ timeout: timeoutMs, signal });
        return;
      case "select":
        await locator!.selectOption(step.values, { timeout: timeoutMs, signal });
        return;
      case "check":
        if (step.checked === false) {
          await locator!.uncheck({ timeout: timeoutMs, signal });
        } else {
          await locator!.check({ timeout: timeoutMs, signal });
        }
        return;
      case "scroll": {
        const dx = step.deltaX ?? 0;
        const dy = step.deltaY ?? 0;
        if (locator && box) {
          this.assertSessionActive(tab, session, pageInstanceId);
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          this.assertSessionActive(tab, session, pageInstanceId);
          await page.mouse.wheel(dx, dy);
        } else {
          this.assertSessionActive(tab, session, pageInstanceId);
          await raceWithSignal(
            page.evaluate(({ x, y }) => window.scrollBy(x, y), { x: dx, y: dy }),
            signal,
          );
        }
        return;
      }
      case "wait":
        if (step.for === "text") {
          await page
            .getByText(step.text)
            .first()
            .waitFor({ state: step.state ?? "visible", timeout: timeoutMs, signal });
          return;
        }
        if (step.for === "selector") {
          await locator!.waitFor({ state: step.state ?? "visible", timeout: timeoutMs, signal });
          return;
        }
        if (step.for === "response") {
          await page.waitForResponse(
            (res) =>
              res.url().includes(step.urlIncludes) &&
              (step.status === undefined || res.status() === step.status),
            { timeout: timeoutMs, signal },
          );
          return;
        }
        if (step.for === "timeout") {
          await sleepWithSignal(step.ms, signal);
          return;
        }
        if (step.for === "load") {
          await page.waitForLoadState(step.state ?? "load", { timeout: timeoutMs, signal });
        }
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
    const { tab, page, pageInstanceId } = this.resolveBoundTab(req.callerThreadId, params.tabKey);
    tab.touchLease();

    // Ensure at least two animation frames and layout stabilization before grabbing pixels.
    await tab.waitForStableFrame(externalSignal);

    const png = await raceWithSignal(
      page.screenshot({ type: "png", fullPage: params.fullPage === true }),
      externalSignal,
    );

    const isRemote = req.originHostId?.startsWith(REMOTE_PEER_HOST_ID_PREFIX) === true;
    const outPath =
      !isRemote && params.out !== undefined
        ? params.out
        : join(tab.artifactsDirectory, `shot-${Date.now()}.png`);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, png);

    const dims = imageSize(png);
    const viewport = tab.currentViewport();
    const inlineFile: SidebarBrowserInlineFile | undefined = isRemote
      ? {
          name: basename(outPath),
          encoding: "base64",
          content: png.toString("base64"),
          mediaType: "image/png",
        }
      : undefined;

    return {
      ok: true,
      value: {
        tabKey: tab.key,
        pageInstanceId,
        file: outPath,
        width: dims.width ?? viewport.width,
        height: dims.height ?? viewport.height,
        viewport: { width: viewport.width, height: viewport.height },
        device: tab.devicePreset,
      },
      ...(inlineFile === undefined ? {} : { inlineFile }),
    };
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
        parsed.error.issues[0]?.message ?? "Invalid run-code parameters",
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
      let sandboxOutcome;
      try {
        sandboxOutcome = await raceWithTimeoutAndSignal(
          executeInBrowserSandbox({
            code: params.code,
            page,
            signal: runController.signal,
            timeoutMs,
            assertActive: assertRunActive,
          }),
          timeoutMs,
          runController.signal,
        );
      } finally {
        clearTimeout(timeoutTimer);
        // Immediately revoke guest script capabilities once execution finishes or times out so
        // dangling microtasks/callbacks cannot mutate the page during a subsequent Agent turn.
        revokeRun("Script execution completed");
      }
      assertActive();

      const settled = actionWindow
        ? await diagnostics!.waitForSettle(actionWindow, DEFAULT_SETTLE_MS, session.signal)
        : emptySettled();
      assertActive();

      await tab.refreshState();
      assertActive();
      const displayUrl = tab.currentDisplayUrl() ?? tab.toDisplayUrl(page.url());
      const snap = await captureSidebarBrowserSnapshot({
        page,
        displayUrl,
        artifactsDirectory: tab.artifactsDirectory,
        previous: tab.lastSnapshot,
        interactive: true,
        full: false,
        preferDelta: true,
        signal: session.signal,
      });
      tab.lastSnapshot = snap.memory;

      const observation: SidebarBrowserActionObservation = {
        rev: snap.rev,
        ...(snap.previousRev === undefined ? {} : { previousRev: snap.previousRev }),
        settled: settled.settled,
        hasErrors:
          settled.failedRequests.length > 0 ||
          settled.pageErrors.length > 0 ||
          settled.consoleErrors.length > 0,
        ...(snap.modalScoped ? { modalScoped: true } : {}),
        failedRequests: settled.failedRequests,
        pendingRequests: settled.pendingRequests,
        pageErrors: settled.pageErrors,
        consoleErrors: settled.consoleErrors,
        snapshot: snap.snapshot,
      };

      return okResponse({
        tabKey: tab.key,
        pageInstanceId,
        result: toJsonValue(sandboxOutcome.value),
        ...(sandboxOutcome.logs.length > 0 ? { logs: [...sandboxOutcome.logs] } : {}),
        url: displayUrl,
        title: await page.title().catch(() => tab.currentTitle()),
        observation: observation as unknown as JsonValue,
      });
    } catch (error) {
      revokeRun("Script execution failed");
      if (actionWindow) diagnostics?.endActionWindow(actionWindow);
      return this.mapRunError(error, tab, session.epoch, 0, 1);
    } finally {
      revokeRun("Script session finished");
      session.signal.removeEventListener("abort", forwardSessionAbort);
      session.finish();
    }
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
    await this.options.browser.closeTab(tabKey);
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
      viewport: { width: viewport.width, height: viewport.height },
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
    if (error instanceof SidebarBrowserCollabError) {
      return errorResponse(error.code, error.message, {
        ...(error.details ?? {}),
        tabKey: tab.key,
        completedSteps,
        totalSteps,
      });
    }
    if (
      error instanceof UserTakeoverError ||
      tab.controlMode === "user_control" ||
      tab.controlEpoch !== runEpoch
    ) {
      return errorResponse("USER_TOOK_OVER", "User took over control of the browser tab.", {
        tabKey: tab.key,
        completedSteps,
        totalSteps,
      });
    }
    if (tab.currentPage === undefined || tab.currentPage.isClosed()) {
      return errorResponse("TAB_CLOSED", `Browser tab "${tab.key}" was closed during execution.`, {
        tabKey: tab.key,
        completedSteps,
        totalSteps,
        aliveTabs: this.options.browser.listAllTabSummaries() as unknown as JsonValue,
      });
    }
    const message = error instanceof Error ? error.message : String(error);
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || /timed?\s*out/iu.test(message))
    ) {
      return errorResponse("ACTION_TIMEOUT", message, {
        tabKey: tab.key,
        completedSteps,
        totalSteps,
      });
    }
    return errorResponse("ACTION_FAILED", message, {
      tabKey: tab.key,
      completedSteps,
      totalSteps,
    });
  }
}

function okResponse(value: JsonValue): SidebarBrowserBridgeResponse {
  return { ok: true, value };
}

function errorResponse(
  code: SidebarBrowserErrorCode,
  message: string,
  details?: JsonObject,
): SidebarBrowserBridgeResponse {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
  };
}

function emptySettled() {
  return {
    settled: true,
    failedRequests: [],
    pendingRequests: [],
    pageErrors: [],
    consoleErrors: [],
  };
}

function resolveStepLocator(page: Page, step: SidebarBrowserActionStep): Locator | undefined {
  if (!("ref" in step || "selector" in step || "role" in step)) return undefined;
  const s = step as {
    ref?: string;
    selector?: string;
    role?: string;
    name?: string;
    exact?: boolean;
    nth?: number;
  };
  let loc: Locator | undefined;
  if (s.ref !== undefined) {
    loc = page.getByRef(s.ref);
  } else if (s.selector !== undefined) {
    loc = page.locator(s.selector);
  } else if (s.role !== undefined) {
    loc = page.getByRole(s.role as Parameters<Page["getByRole"]>[0], {
      ...(s.name === undefined ? {} : { name: s.name }),
      ...(s.exact === undefined ? {} : { exact: s.exact }),
    });
  }
  if (loc !== undefined && s.nth !== undefined) {
    loc = loc.nth(s.nth);
  }
  return loc;
}

function describeStep(step: SidebarBrowserActionStep): string {
  const target =
    "ref" in step && step.ref
      ? step.ref
      : "name" in step && step.name
        ? step.name
        : "selector" in step && step.selector
          ? step.selector.slice(0, 40)
          : "";
  return target ? `${step.action} ${target}` : step.action;
}

async function probeBoundingBox(
  locator: Locator,
): Promise<{ x: number; y: number; width: number; height: number } | undefined> {
  try {
    const box = await locator.boundingBox({ timeout: BOUNDING_BOX_PROBE_MS });
    return box ?? undefined;
  } catch {
    return undefined;
  }
}

function toTargetRect(
  box: { x: number; y: number; width: number; height: number },
  viewport: { width: number; height: number },
): SidebarBrowserTargetRect {
  return {
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
  };
}

interface HiddenCheckableProbe {
  readonly isHiddenCheckable: boolean;
  readonly inputType?: string;
  readonly checked?: boolean;
  readonly labelTarget?: { kind: "for-id"; id: string } | { kind: "ancestor" };
  readonly labelBox?: { x: number; y: number; width: number; height: number };
}

async function probeHiddenCheckable(
  _page: Page,
  locator: Locator,
  timeoutMs: number,
): Promise<HiddenCheckableProbe | undefined> {
  try {
    return await locator.evaluate(
      (element) => {
        if (!(element instanceof HTMLInputElement)) {
          return { isHiddenCheckable: false };
        }
        const type = element.type.toLowerCase();
        if (type !== "checkbox" && type !== "radio") {
          return { isHiddenCheckable: false };
        }
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        const isHidden =
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number.parseFloat(style.opacity) === 0 ||
          rect.width <= 1 ||
          rect.height <= 1 ||
          style.clipPath === "inset(50%)" ||
          style.clip === "rect(0px, 0px, 0px, 0px)";
        if (!isHidden) {
          return { isHiddenCheckable: false };
        }
        if (element.id) {
          const explicit = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
          if (explicit instanceof HTMLElement) {
            const st = getComputedStyle(explicit);
            const r = explicit.getBoundingClientRect();
            if (
              st.display !== "none" &&
              st.visibility !== "hidden" &&
              r.width > 1 &&
              r.height > 1
            ) {
              return {
                isHiddenCheckable: true,
                inputType: type,
                checked: element.checked,
                labelTarget: { kind: "for-id" as const, id: element.id },
                labelBox: { x: r.x, y: r.y, width: r.width, height: r.height },
              };
            }
          }
        }
        const ancestor = element.closest("label");
        if (ancestor instanceof HTMLElement) {
          const st = getComputedStyle(ancestor);
          const r = ancestor.getBoundingClientRect();
          if (st.display !== "none" && st.visibility !== "hidden" && r.width > 1 && r.height > 1) {
            return {
              isHiddenCheckable: true,
              inputType: type,
              checked: element.checked,
              labelTarget: { kind: "ancestor" as const },
              labelBox: { x: r.x, y: r.y, width: r.width, height: r.height },
            };
          }
        }
        return { isHiddenCheckable: true, inputType: type, checked: element.checked };
      },
      undefined,
      { timeout: timeoutMs },
    );
  } catch {
    return undefined;
  }
}

async function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function raceWithTimeoutAndSignal<T>(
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

async function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function toJsonValue(value: unknown): JsonValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}
