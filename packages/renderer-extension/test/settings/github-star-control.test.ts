// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  CODEXHOST_GITHUB_REPOSITORY_URL,
  createGitHubStarControl,
} from "../../src/settings/github-star-control.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

const messages = rendererSettingsMessages("en");
const starred = { ghAvailable: true, starred: true };
const unstarred = { ghAvailable: true, starred: false };

afterEach(() => vi.restoreAllMocks());

it("shows an external link if the status request fails", async () => {
  const control = createGitHubStarControl(
    document,
    messages,
    {
      getGitHubStarStatus: async () => {
        throw new Error("offline");
      },
      starGitHubRepository: async () => starred,
    },
    new AbortController().signal,
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(control.querySelector("button")).toBeNull();
  expect(control.querySelector("a")).toMatchObject({
    href: CODEXHOST_GITHUB_REPOSITORY_URL,
    target: "_blank",
    textContent: "Star",
    title: messages.githubStarInBrowserTooltip,
  });
  expect(control.querySelector("a svg.settings-github-star-svg")).not.toBeNull();
});

it.each([true, false])("only celebrates a fresh star (cached: %s)", async (cached) => {
  const openSpy = vi.spyOn(window, "open");
  const control = createGitHubStarControl(
    document,
    messages,
    {
      getGitHubStarStatus: async () => (cached ? starred : unstarred),
      starGitHubRepository: async () => starred,
    },
    new AbortController().signal,
  );
  const button = await vi.waitFor(() => {
    const button = control.querySelector("button");
    if (!button) throw new Error("Missing star button");
    return button;
  });
  if (!cached) {
    expect(button.title).toBe(messages.githubStarWithGhTooltip);
    button.click();
    expect(button.getAttribute("aria-busy")).toBe("true");
  }
  await vi.waitFor(() => expect(button.textContent).toContain("Starred"));
  expect(button.disabled).toBe(true);
  expect(button.classList.contains("is-celebrating")).toBe(!cached);
  expect(button.querySelector(".settings-github-star-burst") !== null).toBe(!cached);
  expect(openSpy).not.toHaveBeenCalled();
});

it("falls back to the external link if PUT fails", async () => {
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const control = createGitHubStarControl(
    document,
    messages,
    {
      getGitHubStarStatus: async () => unstarred,
      starGitHubRepository: async () => ({ ghAvailable: false, starred: false }),
    },
    new AbortController().signal,
  );
  await vi.waitFor(() => expect(control.querySelector("button")).not.toBeNull());
  control.querySelector("button")?.click();
  await vi.waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1));
  expect(control.querySelector("a")?.href).toBe(CODEXHOST_GITHUB_REPOSITORY_URL);
});
