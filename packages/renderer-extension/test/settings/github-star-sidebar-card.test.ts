// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GITHUB_STAR_SIDEBAR_HOST_ATTRIBUTE,
  installRendererGitHubStarSidebarCard,
} from "../../src/settings/github-star-sidebar-card.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

function createVisibleSidebar(): HTMLDivElement {
  document.body.innerHTML = "";
  const scroll = document.createElement("div");
  scroll.setAttribute("data-app-action-sidebar-scroll", "");
  scroll.getBoundingClientRect = () =>
    ({
      x: 52,
      y: 80,
      top: 80,
      left: 52,
      right: 312,
      bottom: 820,
      width: 260,
      height: 740,
      toJSON: () => ({}),
    }) as DOMRect;
  document.body.append(scroll);
  return scroll;
}

function setDocumentVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("installRendererGitHubStarSidebarCard", () => {
  afterEach(() => {
    setDocumentVisibility("visible");
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("mounts only when foreground visible and sends shown once", async () => {
    const scroll = createVisibleSidebar();
    setDocumentVisibility("hidden");

    const getGitHubStarPrompt = vi.fn(async () => ({
      ghAvailable: true,
      starred: false,
      showCard: true,
    }));
    const sendGitHubStarPromptAction = vi.fn(async () => ({
      ghAvailable: true,
      starred: false,
      showCard: false,
    }));

    const control = installRendererGitHubStarSidebarCard({
      ownerWindow: window,
      getClient: () => ({ getGitHubStarPrompt, sendGitHubStarPromptAction }),
      messages: rendererSettingsMessages("zh"),
    });
    await flushMicrotasks();

    expect(getGitHubStarPrompt).not.toHaveBeenCalled();
    expect(scroll.querySelector(`[${GITHUB_STAR_SIDEBAR_HOST_ATTRIBUTE}]`)).toBeNull();

    setDocumentVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flushMicrotasks();

    const host = scroll.querySelector<HTMLDivElement>(`[${GITHUB_STAR_SIDEBAR_HOST_ATTRIBUTE}]`);
    expect(host).not.toBeNull();
    expect(sendGitHubStarPromptAction).toHaveBeenCalledTimes(1);
    expect(sendGitHubStarPromptAction).toHaveBeenCalledWith({ action: "shown" });

    control.refresh();
    await flushMicrotasks();
    expect(sendGitHubStarPromptAction).toHaveBeenCalledTimes(1);

    control.dispose();
    expect(scroll.querySelector(`[${GITHUB_STAR_SIDEBAR_HOST_ATTRIBUTE}]`)).toBeNull();
  });

  it("stars in place via gh CLI and reports starred action", async () => {
    const scroll = createVisibleSidebar();
    const starGitHubRepository = vi.fn(async () => ({ ghAvailable: true, starred: true }));
    const sendGitHubStarPromptAction = vi.fn(async () => ({
      ghAvailable: true,
      starred: true,
      showCard: false,
    }));

    const control = installRendererGitHubStarSidebarCard({
      ownerWindow: window,
      getClient: () => ({
        getGitHubStarPrompt: async () => ({ ghAvailable: true, starred: false, showCard: true }),
        starGitHubRepository,
        sendGitHubStarPromptAction,
      }),
      messages: rendererSettingsMessages("en"),
    });
    await flushMicrotasks();

    const host = scroll.querySelector<HTMLDivElement>(`[${GITHUB_STAR_SIDEBAR_HOST_ATTRIBUTE}]`);
    const button = host?.shadowRoot?.querySelector<HTMLButtonElement>(".star-btn");
    expect(button).not.toBeNull();

    button?.click();
    await flushMicrotasks();

    expect(starGitHubRepository).toHaveBeenCalledTimes(1);
    expect(sendGitHubStarPromptAction).toHaveBeenCalledWith({ action: "starred" });
    expect(host?.shadowRoot?.querySelector(".copy")?.textContent).toContain("Thanks");

    control.dispose();
  });

  it("falls back to browser open when gh is unavailable and supports dismiss", async () => {
    const scroll = createVisibleSidebar();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const sendGitHubStarPromptAction = vi.fn(async () => ({
      ghAvailable: false,
      starred: false,
      showCard: false,
    }));

    const control = installRendererGitHubStarSidebarCard({
      ownerWindow: window,
      getClient: () => ({
        getGitHubStarPrompt: async () => ({ ghAvailable: false, starred: false, showCard: true }),
        sendGitHubStarPromptAction,
      }),
      messages: rendererSettingsMessages("zh"),
    });
    await flushMicrotasks();

    const host = scroll.querySelector<HTMLDivElement>(`[${GITHUB_STAR_SIDEBAR_HOST_ATTRIBUTE}]`);
    host?.shadowRoot?.querySelector<HTMLButtonElement>(".star-btn")?.click();
    await flushMicrotasks();

    expect(openSpy).toHaveBeenCalledWith(
      "https://github.com/BytePioneer-AI/codex-host",
      "_blank",
      "noopener,noreferrer",
    );
    expect(sendGitHubStarPromptAction).toHaveBeenCalledWith({ action: "opened" });
    control.dispose();

    // Verify dismiss action on a fresh mount.
    sendGitHubStarPromptAction.mockClear();
    const control2 = installRendererGitHubStarSidebarCard({
      ownerWindow: window,
      getClient: () => ({
        getGitHubStarPrompt: async () => ({ ghAvailable: false, starred: false, showCard: true }),
        sendGitHubStarPromptAction,
      }),
      messages: rendererSettingsMessages("zh"),
    });
    await flushMicrotasks();

    const host2 = scroll.querySelector<HTMLDivElement>(`[${GITHUB_STAR_SIDEBAR_HOST_ATTRIBUTE}]`);
    host2?.shadowRoot?.querySelector<HTMLButtonElement>(".close-btn")?.click();
    await flushMicrotasks();

    expect(sendGitHubStarPromptAction).toHaveBeenCalledWith({ action: "dismiss" });
    control2.dispose();
  });
});
