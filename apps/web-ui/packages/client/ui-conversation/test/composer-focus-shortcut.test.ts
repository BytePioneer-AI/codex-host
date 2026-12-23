// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { ISessions } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { ShortcutRegistry } from "../../shortcuts/src/client/registry.ts";
import {
  COMPOSER_FOCUS_SHORTCUT_ID,
  createComposerFocusShortcut,
  installComposerFocusShortcut,
  resolveComposerFocusSessionId,
  type ComposerFocusShortcutOptions,
} from "../src/client/composer-focus-shortcut.ts";

const S1 = "session-1" as SessionId;
const S2 = "session-2" as SessionId;

function fakeSessions(options: {
  readonly mainView?: SessionId;
  readonly bound?: readonly SessionId[];
}): Pick<ISessions, "list" | "binding"> {
  const bound = new Set<SessionId>(options.bound ?? []);
  const byId: Record<string, unknown> = {};
  for (const id of bound) {
    byId[id] = { id, retainedBy: { mainView: id === options.mainView ? 1 : 0 } };
  }
  return {
    list: { getSnapshot: () => ({ byId }) },
    binding: (id: SessionId) => (bound.has(id) ? {} : undefined),
  } as unknown as Pick<ISessions, "list" | "binding">;
}

function optionsFor(
  sessions: Pick<ISessions, "list" | "binding">,
  overrides: Partial<ComposerFocusShortcutOptions> = {},
): ComposerFocusShortcutOptions {
  return {
    label: () => "Focus input",
    unavailableReason: () => "No input to focus",
    sessions,
    focus: vi.fn(),
    ...overrides,
  };
}

function context(target: Element | null, modal: string | null = null) {
  return { target, region: "page" as const, modal };
}

describe("composer.focus shortcut", () => {
  it.each([
    ["web", "windows"],
    ["web", "macos"],
    ["desktop", "windows"],
    ["desktop", "macos"],
  ] as const)("registers unbound with no conflicts on %s:%s", (runtime, platform) => {
    const registry = new ShortcutRegistry(runtime, platform);
    const options = optionsFor(fakeSessions({ mainView: S1, bound: [S1] }));
    const dispose = installComposerFocusShortcut(registry, options);

    const row = registry.catalog
      .getSnapshot()
      .find((entry) => entry.id === COMPOSER_FOCUS_SHORTCUT_ID);
    expect(row).toMatchObject({
      id: COMPOSER_FOCUS_SHORTCUT_ID,
      label: "Focus input",
      binding: null,
      modified: false,
      conflicts: [],
      issue: null,
    });

    registry.invoke(COMPOSER_FOCUS_SHORTCUT_ID, context(null));
    expect(options.focus).toHaveBeenCalledWith(S1);

    dispose();
    expect(
      registry.catalog.getSnapshot().some((entry) => entry.id === COMPOSER_FOCUS_SHORTCUT_ID),
    ).toBe(false);
  });

  it("focuses the composer of the conversation content owning the live target", () => {
    document.body.innerHTML = `
      <div data-split-workspace>
        <div data-split-pane="true" data-split-pane-id="pane-1" data-split-session="session-1" data-split-focused="false">
          <div data-conversation-content data-conversation-session="session-1"><div data-composer-input></div></div>
        </div>
        <div data-split-pane="true" data-split-pane-id="pane-2" data-split-session="session-2" data-split-focused="true">
          <div data-conversation-content data-conversation-session="session-2"><div data-composer-input></div></div>
        </div>
      </div>`;
    const target = document.querySelectorAll("[data-composer-input]")[0] ?? null;
    const options = optionsFor(fakeSessions({ mainView: S2, bound: [S1, S2] }));
    const resolution = createComposerFocusShortcut(options).resolve(context(target));

    expect(resolution.status).toBe("handled");
    if (resolution.status === "handled") resolution.run();
    expect(options.focus).toHaveBeenCalledWith(S1);
  });

  it("falls back to the focused split pane when the target is outside conversation content", () => {
    document.body.innerHTML = `
      <div data-split-workspace>
        <div data-split-pane="true" data-split-session="session-2" data-split-focused="true">
          <header><button id="pane-action"></button></header>
        </div>
      </div>`;
    const target = document.getElementById("pane-action");
    const sessions = fakeSessions({ mainView: S1, bound: [S1, S2] });

    expect(resolveComposerFocusSessionId(sessions, target)).toBe(S2);
  });

  it("falls back to the main-view session for targets outside conversations", () => {
    document.body.innerHTML = `<aside><button id="sidebar-action"></button></aside>`;
    const target = document.getElementById("sidebar-action");
    const sessions = fakeSessions({ mainView: S1, bound: [S1, S2] });

    expect(resolveComposerFocusSessionId(sessions, target)).toBe(S1);
  });

  it("ignores stale conversation session ids without a live binding", () => {
    document.body.innerHTML = `
      <div data-conversation-content data-conversation-session="session-gone">
        <button id="stale"></button>
      </div>`;
    const target = document.getElementById("stale");
    const sessions = fakeSessions({ mainView: S1, bound: [S1] });

    expect(resolveComposerFocusSessionId(sessions, target)).toBe(S1);
  });

  it("returns undefined when no bound session exists", () => {
    document.body.innerHTML = `<button id="nothing"></button>`;
    const sessions = fakeSessions({ bound: [] });

    expect(
      resolveComposerFocusSessionId(sessions, document.getElementById("nothing")),
    ).toBeUndefined();
  });

  it("blocks while a modal owns keyboard input", () => {
    const options = optionsFor(fakeSessions({ mainView: S1, bound: [S1] }));

    expect(createComposerFocusShortcut(options).resolve(context(null, "settings"))).toEqual({
      status: "blocked",
      reason: "modal",
    });
    expect(options.focus).not.toHaveBeenCalled();
  });

  it("focuses the mounted pending draft when no session composer exists", () => {
    const focusPendingDraft = vi.fn();
    const options = optionsFor(fakeSessions({ bound: [] }), {
      canFocusPendingDraft: () => true,
      focusPendingDraft,
    });
    const resolution = createComposerFocusShortcut(options).resolve(context(null));

    expect(resolution.status).toBe("handled");
    if (resolution.status === "handled") resolution.run();
    expect(focusPendingDraft).toHaveBeenCalledTimes(1);
  });

  it("blocks with the localized reason when no composer is available", () => {
    const options = optionsFor(fakeSessions({ bound: [] }));

    expect(createComposerFocusShortcut(options).resolve(context(null))).toEqual({
      status: "blocked",
      reason: "No input to focus",
    });
  });
});
