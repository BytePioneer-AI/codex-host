// @vitest-environment jsdom
import {
  harnessPermissionModeCatalogSchema,
  harnessPermissionModeIdSchema,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";

import { rendererPermissionModePresentation } from "../src/renderer-harness-localization.js";
import {
  isPermissionModeControlReady,
  mountRendererPermissionModePicker,
  renderRendererPermissionModePicker,
  syncRendererPermissionModeTriggerClass,
  rendererPermissionModeLabel,
  rendererPermissionModeSelectionFailed,
} from "../src/renderer-permission-mode-picker.js";
import { observeRendererCompactComposer } from "../src/renderer-trigger-chip-style.js";

const catalog = harnessPermissionModeCatalogSchema.parse({
  modes: [
    {
      id: "plan",
      label: "Plan mode",
      localizations: {
        "zh-CN": {
          label: "规划模式",
          description: "探索并制定计划；批准计划后退出规划，恢复此前的权限模式。",
        },
      },
      description:
        "Explore and prepare a plan; approval exits planning and resumes the previous permission mode.",
    },
    { id: "default", label: "Default" },
    { id: "bypassPermissions", label: "Bypass permissions", dangerous: true },
  ],
  defaultModeId: "default",
});

describe("Renderer Permission Mode picker state and compact lifecycle", () => {
  it("is ready only for an Adapter-confirmed catalog entry", () => {
    const selected = harnessPermissionModeIdSchema.parse("default");
    expect(isPermissionModeControlReady({ status: "ready", catalog, selected })).toBe(true);
    expect(
      isPermissionModeControlReady({
        status: "ready",
        catalog,
        selected: harnessPermissionModeIdSchema.parse("future"),
      }),
    ).toBe(false);
    expect(isPermissionModeControlReady({ status: "selecting", catalog, selected })).toBe(false);
    expect(isPermissionModeControlReady({ status: "error", catalog, selected })).toBe(true);
    expect(isPermissionModeControlReady({ status: "error", error: "inspection failed" })).toBe(
      false,
    );
  });

  it("flags a rejected selection while keeping the previous confirmed mode usable", () => {
    const selected = harnessPermissionModeIdSchema.parse("default");
    const rejected = {
      status: "error" as const,
      catalog,
      selected,
      error: "Bypass permissions is unavailable",
      selectionRejected: true,
    };
    expect(rendererPermissionModeSelectionFailed(rejected)).toBe(true);
    expect(isPermissionModeControlReady(rejected)).toBe(true);
    expect(rendererPermissionModeLabel(rejected)).toBe("Default");

    expect(rendererPermissionModeSelectionFailed({ status: "ready", catalog, selected })).toBe(
      false,
    );
    expect(rendererPermissionModeSelectionFailed({ status: "error", catalog, selected })).toBe(
      false,
    );
    expect(
      rendererPermissionModeSelectionFailed({ status: "error", error: "inspection failed" }),
    ).toBe(false);
    expect(
      rendererPermissionModeSelectionFailed({
        status: "error",
        catalog,
        selected,
        error: "Model catalog refresh failed",
      }),
    ).toBe(false);
    expect(rendererPermissionModeSelectionFailed({ ...rejected, selectionLocked: true })).toBe(
      false,
    );
  });

  it("treats a structurally unsupported Harness as complete without inventing a mode", () => {
    expect(isPermissionModeControlReady({ status: "unsupported" })).toBe(true);
    expect(rendererPermissionModeLabel({ status: "unsupported" })).toBe("Permissions");
  });

  it("preserves unknown native wording even when the permission ID is familiar", () => {
    const modeCatalog = harnessPermissionModeCatalogSchema.parse({
      modes: [
        {
          id: "fullAccess",
          label: "Future access policy",
          description: "Policy supplied by a newer CLI.",
          dangerous: true,
        },
      ],
      defaultModeId: "fullAccess",
    });
    const mode = modeCatalog.modes[0];
    if (!mode) throw new Error("Permission Mode fixture is unavailable");
    const original = structuredClone(modeCatalog);
    expect(rendererPermissionModePresentation(mode, "zh-CN")).toEqual({
      label: "Future access policy",
      description: "Policy supplied by a newer CLI.",
    });
    expect(
      rendererPermissionModeLabel(
        { status: "ready", catalog: modeCatalog, selected: mode.id },
        "zh-CN",
      ),
    ).toBe("Future access policy");
    expect(modeCatalog).toEqual(original);
  });

  it("keeps unchanged permission controls intact and restores replaced classes", () => {
    const control = mountRendererPermissionModePicker("test", () => {});
    const selected = harnessPermissionModeIdSchema.parse("default");
    const render = () => {
      syncRendererPermissionModeTriggerClass(control);
      renderRendererPermissionModePicker(control, { status: "ready", catalog, selected }, true);
    };
    const observer = new MutationObserver(() => {});
    try {
      render();
      const before = control.root.outerHTML;
      observer.observe(control.root, {
        subtree: true,
        childList: true,
        attributeFilter: [
          "class",
          "title",
          "aria-label",
          "aria-checked",
          "aria-busy",
          "hidden",
          "disabled",
        ],
      });
      render();
      expect(observer.takeRecords()).toHaveLength(0);
      control.trigger.className = "replaced";
      control.root.classList.remove("codexhost-trigger-chip-root");
      render();
      expect(control.root.outerHTML).toBe(before);
    } finally {
      observer.disconnect();
      control.dispose();
    }
  });

  it("collapses permission mode labels before the full compact composer threshold and cleans up on stop", () => {
    let width = 640;
    const attributes = new Set<string>();
    let resizeCallback: ((entries?: Partial<ResizeObserverEntry>[]) => void) | undefined;
    const disconnect = vi.fn();
    class FakeResizeObserver {
      constructor(callback: NonNullable<typeof resizeCallback>) {
        resizeCallback = callback;
      }
      observe(): void {}
      disconnect(): void {
        disconnect();
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    try {
      const composer = {
        getBoundingClientRect: () => ({ width }),
        toggleAttribute: (name: string, force?: boolean) => {
          if (force) attributes.add(name);
          else attributes.delete(name);
          return force ?? false;
        },
        removeAttribute: (name: string) => {
          attributes.delete(name);
        },
      } as unknown as Element;

      const stop = observeRendererCompactComposer(composer);
      expect([...attributes]).toEqual([]);

      // A scaled ancestor can move the visible rect across either layout breakpoint.
      width = 512;
      resizeCallback?.([{ target: composer, borderBoxSize: [{ inlineSize: 640, blockSize: 80 }] }]);
      expect([...attributes]).toEqual(["data-codexhost-compact-permission-composer"]);

      width = 420;
      resizeCallback?.();
      expect([...attributes].sort()).toEqual([
        "data-codexhost-compact-composer",
        "data-codexhost-compact-permission-composer",
      ]);

      width = 525;
      resizeCallback?.([{ target: composer, borderBoxSize: [{ inlineSize: 420, blockSize: 80 }] }]);
      expect([...attributes]).toEqual(["data-codexhost-compact-permission-composer"]);

      width = 620;
      resizeCallback?.();
      expect([...attributes]).toEqual([]);

      width = 500;
      resizeCallback?.();
      stop();
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect([...attributes]).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
