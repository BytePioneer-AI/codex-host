/**
 * Individual `browser run` action step executor (including `drag`, `dialog`, hidden checkable
 * tolerance, virtual cursor target rects, and non-blocking native dialog racing).
 */

import type { Locator, Page } from "playwright-core";
import type { SidebarBrowserActionStep } from "@codexhost/shared-contracts";
import type {
  SidebarBrowserActionKind,
  SidebarBrowserTargetRect,
} from "@codexhost/shared-contracts/sidebar-browser";

import {
  executeTolerantCheck,
  tryHandleHiddenCheckableClick,
} from "./sidebar-browser-checkable.ts";
import type { DialogRaceOutcome } from "./sidebar-browser-dialog.ts";
import type { AgentRunSession, SidebarBrowserTab } from "./sidebar-browser-tab.ts";

const BOUNDING_BOX_PROBE_MS = 400;

export interface ExecuteSidebarBrowserStepParams {
  readonly tab: SidebarBrowserTab;
  readonly page: Page;
  readonly step: SidebarBrowserActionStep;
  readonly session: AgentRunSession;
  readonly timeoutMs: number;
  readonly assertActive: () => void;
  readonly createActionError: (message: string) => Error;
}

export async function raceActionWithDialog<T>(
  tab: SidebarBrowserTab,
  startAction: (actionSignal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<DialogRaceOutcome<T>> {
  const manager = tab.dialogManager;
  if (manager === undefined) {
    const controller = new AbortController();
    const onAbort = () => {
      if (!controller.signal.aborted) controller.abort(signal?.reason);
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }
    try {
      return { kind: "completed", value: await startAction(controller.signal) };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
  return await manager.raceWithDialog(manager.generation, startAction, signal);
}

export async function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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

export async function executeSidebarBrowserStep(
  params: ExecuteSidebarBrowserStepParams,
): Promise<{ readonly dialogOpened: boolean }> {
  const { tab, page, step, session, timeoutMs, assertActive, createActionError } = params;
  const signal = session.signal;
  const label = step.label ?? describeStep(step);
  assertActive();

  if (step.action === "dialog") {
    const decision = step.decision ?? (step.accept ? "accept" : "dismiss");
    session.reportAction("dialog", label);
    assertActive();
    const waitTimeoutMs = tab.pendingDialog !== undefined ? 0 : Math.min(timeoutMs, 5_000);
    const handled = await tab.dialogManager?.respond({
      decision,
      promptText: step.promptText,
      waitTimeoutMs,
      signal,
    });
    if (handled === undefined) {
      throw createActionError("No pending native browser dialog to handle.");
    }
    return { dialogOpened: tab.pendingDialog !== undefined };
  }

  if (step.action === "drag") {
    const fromLocator = resolveLocatorFromFields(page, {
      ref: step.fromRef,
      selector: step.fromSelector,
      role: step.fromRole,
      name: step.fromName,
      exact: step.fromExact,
      nth: step.fromNth,
    })!;
    const toLocator = resolveLocatorFromFields(page, {
      ref: step.toRef,
      selector: step.toSelector,
      role: step.toRole,
      name: step.toName,
      exact: step.toExact,
      nth: step.toNth,
    })!;
    const fromBox = await probeBoundingBox(fromLocator);
    const toBox = await probeBoundingBox(toLocator);
    assertActive();
    session.reportAction(
      "drag",
      label,
      fromBox ? toTargetRect(fromBox, tab.currentViewport()) : undefined,
    );
    assertActive();
    const outcome = await raceActionWithDialog(
      tab,
      (actionSignal) =>
        fromLocator.dragTo(toLocator, {
          ...(step.force === undefined ? {} : { force: step.force }),
          timeout: timeoutMs,
          signal: actionSignal,
        }),
      signal,
    );
    if (outcome.kind === "dialog") {
      return { dialogOpened: true };
    }
    assertActive();
    if (toBox) {
      session.reportAction("drag", label, toTargetRect(toBox, tab.currentViewport()));
    }
    return { dialogOpened: tab.pendingDialog !== undefined };
  }

  const locator = resolveStepLocator(page, step);
  const assertActionActive = (actionSignal: AbortSignal) => {
    assertActive();
    if (actionSignal.aborted) {
      throw actionSignal.reason instanceof Error
        ? actionSignal.reason
        : new Error("Action superseded by native dialog");
    }
  };

  if (step.action === "check" && locator !== undefined) {
    const outcome = await raceActionWithDialog(
      tab,
      (actionSignal) =>
        executeTolerantCheck({
          page,
          locator,
          desired: step.checked !== false,
          force: step.force,
          label,
          timeoutMs,
          signal: actionSignal,
          toTargetRect: (box) => toTargetRect(box, tab.currentViewport()),
          reportAction: (text, rect) => {
            session.reportAction("check", text, rect);
          },
          assertActive: () => assertActionActive(actionSignal),
        }),
      signal,
    );
    return { dialogOpened: outcome.kind === "dialog" || tab.pendingDialog !== undefined };
  }

  if (step.action === "click" && locator !== undefined) {
    const outcome = await raceActionWithDialog(
      tab,
      (actionSignal) =>
        tryHandleHiddenCheckableClick({
          page,
          locator,
          force: step.force,
          label,
          timeoutMs,
          signal: actionSignal,
          toTargetRect: (box) => toTargetRect(box, tab.currentViewport()),
          reportAction: (text, rect) => {
            session.reportAction("click", text, rect);
          },
          assertActive: () => assertActionActive(actionSignal),
          createActionError,
        }),
      signal,
    );
    if (outcome.kind === "dialog") return { dialogOpened: true };
    if (outcome.value) return { dialogOpened: tab.pendingDialog !== undefined };
  }

  const box = locator ? await probeBoundingBox(locator) : undefined;
  assertActive();
  const targetRect = box ? toTargetRect(box, tab.currentViewport()) : undefined;
  session.reportAction(step.action as SidebarBrowserActionKind, label, targetRect);
  assertActive();

  const outcome = await raceActionWithDialog(
    tab,
    async (actionSignal) => {
      const checkActive = () => assertActionActive(actionSignal);
      switch (step.action) {
        case "click":
          await locator!.click({
            ...(step.button === undefined ? {} : { button: step.button }),
            ...(step.clickCount === undefined ? {} : { clickCount: step.clickCount }),
            ...(step.force === undefined ? {} : { force: step.force }),
            timeout: timeoutMs,
            signal: actionSignal,
          });
          return;
        case "fill":
          await locator!.fill(step.value, { timeout: timeoutMs, signal: actionSignal });
          return;
        case "type":
          if (locator) {
            await locator.pressSequentially(step.text, {
              ...(step.delayMs === undefined ? {} : { delay: step.delayMs }),
              timeout: timeoutMs,
              signal: actionSignal,
            });
          } else {
            // Type one character at a time so takeover or dialog aborts immediately without residual keystrokes.
            for (const char of Array.from(step.text)) {
              checkActive();
              if (tab.pendingDialog !== undefined) return;
              await page.keyboard.type(char);
              if (actionSignal.aborted || tab.pendingDialog !== undefined) return;
              if (step.delayMs !== undefined && step.delayMs > 0) {
                await sleepWithSignal(step.delayMs, actionSignal);
              }
            }
          }
          if (step.submit && !actionSignal.aborted && tab.pendingDialog === undefined) {
            checkActive();
            await page.keyboard.press("Enter");
          }
          return;
        case "press":
          if (locator) {
            await locator.press(step.key, { timeout: timeoutMs, signal: actionSignal });
          } else {
            checkActive();
            await page.keyboard.press(step.key);
          }
          return;
        case "hover":
          await locator!.hover({ timeout: timeoutMs, signal: actionSignal });
          return;
        case "select": {
          const selection =
            step.values !== undefined ? step.values : step.value !== undefined ? [step.value] : [];
          await locator!.selectOption(selection, { timeout: timeoutMs, signal: actionSignal });
          return;
        }
        case "scroll": {
          const dx = step.deltaX ?? 0;
          const dy = step.deltaY ?? 0;
          if (locator && box) {
            checkActive();
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            checkActive();
            await page.mouse.wheel(dx, dy);
          } else {
            checkActive();
            await raceWithSignal(
              page.evaluate(({ x, y }) => window.scrollBy(x, y), { x: dx, y: dy }),
              actionSignal,
            );
          }
          return;
        }
        case "wait":
          if (step.for === "text") {
            const state = step.state ?? "visible";
            const textLocator = page.getByText(step.text);
            const target =
              state === "visible"
                ? textLocator.filter({ visible: true }).first()
                : textLocator.first();
            await target.waitFor({
              state,
              timeout: timeoutMs,
              signal: actionSignal,
            });
            return;
          }
          if (step.for === "selector") {
            await locator!.waitFor({
              state: step.state ?? "visible",
              timeout: timeoutMs,
              signal: actionSignal,
            });
            return;
          }
          if (step.for === "response") {
            await page.waitForResponse(
              (res) =>
                res.url().includes(step.urlIncludes) &&
                (step.status === undefined || res.status() === step.status),
              { timeout: timeoutMs, signal: actionSignal },
            );
            return;
          }
          if (step.for === "timeout") {
            await sleepWithSignal(step.ms, actionSignal);
            return;
          }
          if (step.for === "load") {
            await page.waitForLoadState(step.state ?? "load", {
              timeout: timeoutMs,
              signal: actionSignal,
            });
          }
      }
    },
    signal,
  );
  return { dialogOpened: outcome.kind === "dialog" || tab.pendingDialog !== undefined };
}

function resolveLocatorFromFields(
  page: Page,
  fields: {
    readonly ref?: string | undefined;
    readonly selector?: string | undefined;
    readonly role?: string | undefined;
    readonly name?: string | undefined;
    readonly exact?: boolean | undefined;
    readonly nth?: number | undefined;
  },
): Locator | undefined {
  let loc: Locator | undefined;
  if (fields.ref !== undefined) {
    loc = page.getByRef(fields.ref);
  } else if (fields.selector !== undefined) {
    loc = page.locator(fields.selector);
  } else if (fields.role !== undefined) {
    loc = page.getByRole(fields.role as Parameters<Page["getByRole"]>[0], {
      ...(fields.name === undefined ? {} : { name: fields.name }),
      ...(fields.exact === undefined ? {} : { exact: fields.exact }),
    });
  }
  if (loc !== undefined && fields.nth !== undefined) {
    loc = loc.nth(fields.nth);
  }
  return loc;
}

function resolveStepLocator(page: Page, step: SidebarBrowserActionStep): Locator | undefined {
  if (!("ref" in step || "selector" in step || "role" in step)) return undefined;
  return resolveLocatorFromFields(
    page,
    step as {
      ref?: string;
      selector?: string;
      role?: string;
      name?: string;
      exact?: boolean;
      nth?: number;
    },
  );
}

function describeStep(step: SidebarBrowserActionStep): string {
  if (step.action === "drag") {
    const src = step.fromRef ?? step.fromName ?? step.fromSelector?.slice(0, 32) ?? "source";
    const dst = step.toRef ?? step.toName ?? step.toSelector?.slice(0, 32) ?? "target";
    return `drag ${src} -> ${dst}`;
  }
  if (step.action === "dialog") {
    const decision = step.decision ?? (step.accept ? "accept" : "dismiss");
    return `dialog ${decision}`;
  }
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
