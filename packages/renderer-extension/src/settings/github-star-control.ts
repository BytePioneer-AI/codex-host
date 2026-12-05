import type { GitHubStarState } from "@codexhost/shared-contracts";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import { runBoundedRendererUpdateRequest } from "./update-request.js";

export const CODEXHOST_GITHUB_REPOSITORY_URL = "https://github.com/BytePioneer-AI/codex-host";

export interface GitHubStarClient {
  getGitHubStarStatus?(): Promise<GitHubStarState>;
  starGitHubRepository?(): Promise<GitHubStarState>;
}

export function createGitHubStarControl(
  document: Document,
  messages: RendererSettingsMessages,
  client: GitHubStarClient | null,
  signal: AbortSignal,
  includeRepositoryLink = false,
): HTMLElement {
  const actions = document.createElement("div");
  actions.className = "settings-github-actions";

  const repoLink = () => {
    const link = document.createElement("a");
    link.className = "settings-github-pill";
    link.href = CODEXHOST_GITHUB_REPOSITORY_URL;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  };
  if (includeRepositoryLink) {
    const link = repoLink();
    link.append(createRendererSettingsIcon("github", 15), "GitHub");
    actions.append(link);
  }
  const starMark = () => {
    const star = document.createElement("span");
    star.className = "settings-github-star-mark";
    star.setAttribute("aria-hidden", "true");
    star.textContent = "★";
    return star;
  };
  const fallback = repoLink();
  fallback.append(starMark(), messages.githubStar, createRendererSettingsIcon("external-link", 13));
  const button = document.createElement("button");
  button.type = "button";
  button.className = "settings-github-pill";
  const label = document.createElement("span");
  label.textContent = messages.githubStar;
  button.append(starMark(), label);
  const showStarred = (celebrate: boolean) => {
    label.textContent = messages.githubStarred;
    button.disabled = true;
    button.classList.add("is-starred");
    if (celebrate) button.classList.add("is-celebrating");
  };
  const control = document.createElement("div");
  control.className = "settings-github-control";
  control.append(fallback);
  actions.append(control);

  const check = client?.getGitHubStarStatus?.bind(client);
  const add = client?.starGitHubRepository?.bind(client);
  if (!check || !add) return actions;

  void runBoundedRendererUpdateRequest(check, signal)
    .then((state) => {
      if (signal.aborted || !state.ghAvailable) return;
      if (state.starred) showStarred(false);
      control.replaceChildren(button);
    })
    .catch(() => {});

  button.addEventListener("click", async () => {
    if (signal.aborted || button.disabled) return;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    label.textContent = messages.githubStarring;

    const result = await runBoundedRendererUpdateRequest(add, signal).catch(() => null);
    button.removeAttribute("aria-busy");
    if (signal.aborted) return;
    if (result?.ghAvailable && result.starred) {
      showStarred(true);
      return;
    }

    control.replaceChildren(fallback);
    fallback.click();
  });
  return actions;
}
