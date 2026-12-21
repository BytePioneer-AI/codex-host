import type {
  GitHubStarPromptActionParams,
  GitHubStarPromptState,
  GitHubStarState,
} from "@codexhost/shared-contracts";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import { runBoundedRendererUpdateRequest } from "./update-request.js";

export const CODEXHOST_GITHUB_REPOSITORY_URL = "https://github.com/BytePioneer-AI/codex-host";

export interface GitHubStarClient {
  getGitHubStarStatus?(): Promise<GitHubStarState>;
  starGitHubRepository?(): Promise<GitHubStarState>;
  getGitHubStarPrompt?(): Promise<GitHubStarPromptState>;
  sendGitHubStarPromptAction?(params: GitHubStarPromptActionParams): Promise<GitHubStarPromptState>;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function createStarSvg(document: Document): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("settings-github-star-svg");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute(
    "d",
    "M12 2.6l2.9 5.88 6.49.94-4.7 4.58 1.11 6.46L12 17.4l-5.8 3.06 1.11-6.46-4.7-4.58 6.49-.94L12 2.6z",
  );
  svg.append(path);
  return svg;
}

function createStarBurst(document: Document): HTMLElement {
  const burst = document.createElement("span");
  burst.className = "settings-github-star-burst";
  burst.setAttribute("aria-hidden", "true");
  const ring = document.createElement("span");
  ring.className = "settings-github-star-ring";
  burst.append(ring);
  for (let index = 0; index < 8; index += 1) {
    const dot = document.createElement("i");
    if (index % 3 === 0) dot.setAttribute("data-star", "true");
    if (index % 2 === 1) dot.setAttribute("data-amber", "true");
    dot.style.setProperty("--a", `${String(index * 45 + (index % 2 ? 10 : -6))}deg`);
    dot.style.setProperty("--r", `${String(index % 2 ? 14 : 19)}px`);
    dot.style.setProperty("--s", `${String(index % 3 === 0 ? 6 : 4)}px`);
    dot.style.setProperty("--d", `${String((index % 4) * 18)}ms`);
    burst.append(dot);
  }
  return burst;
}

export interface GitHubStarControlOptions {
  readonly includeRepositoryLink?: boolean;
  readonly inline?: boolean;
  readonly label?: string;
  readonly starredLabel?: string;
}

export function createGitHubStarControl(
  document: Document,
  messages: RendererSettingsMessages,
  client: GitHubStarClient | null,
  signal: AbortSignal,
  options: boolean | GitHubStarControlOptions = false,
): HTMLElement {
  const {
    includeRepositoryLink = false,
    inline = false,
    label: customLabel,
    starredLabel: customStarredLabel,
  } = typeof options === "boolean" ? { includeRepositoryLink: options } : options;
  const starLabelText = customLabel ?? messages.githubStar;
  const starredLabelText = customStarredLabel ?? messages.githubStarred;
  const actions = document.createElement(inline ? "span" : "div");
  actions.className = inline
    ? "settings-github-actions settings-github-actions--inline"
    : "settings-github-actions";
  const pillClassName = inline
    ? "settings-github-pill settings-github-pill--inline"
    : "settings-github-pill";

  const repoLink = () => {
    const link = document.createElement("a");
    link.className = pillClassName;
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
    star.append(createStarSvg(document));
    return star;
  };
  const fallback = repoLink();
  fallback.title = messages.githubStarInBrowserTooltip;
  const fallbackLabel = document.createElement("span");
  fallbackLabel.textContent = starLabelText;
  if (inline) {
    fallback.append(starMark(), fallbackLabel);
  } else {
    fallback.append(starMark(), fallbackLabel, createRendererSettingsIcon("external-link", 13));
  }
  const button = document.createElement("button");
  button.type = "button";
  button.className = pillClassName;
  button.title = messages.githubStarWithGhTooltip;
  const buttonMark = starMark();
  const label = document.createElement("span");
  label.textContent = starLabelText;
  button.append(buttonMark, label);
  const showStarred = (celebrate: boolean) => {
    label.textContent = starredLabelText;
    button.disabled = true;
    if (starredLabelText !== messages.githubStarred) {
      button.title = messages.githubStarred;
    } else {
      button.removeAttribute("title");
    }
    button.classList.add("is-starred");
    if (celebrate) {
      button.classList.add("is-celebrating");
      buttonMark.append(createStarBurst(document));
    }
  };
  const control = document.createElement(inline ? "span" : "div");
  control.className = inline
    ? "settings-github-control settings-github-control--inline"
    : "settings-github-control";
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
