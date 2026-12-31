import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { artifactsSkillPath } from "./artifacts/skill.js";
import { codexhostDataDirectory } from "./external-clients.js";
import { sidebarBrowserSkillPath } from "./sidebar-browser-skill.js";
import { uiCardsSkillPath } from "./ui-cards-skill.js";

export const HOST_SKILLS_PROMPT_OPEN = "<codexhost_skills>";
export const HOST_SKILLS_PROMPT_CLOSE = "</codexhost_skills>";
export const HOST_SKILLS_PROMPT_HEADER =
  "Session host: CodexHost. Read the relevant host-private SKILL.md below silently before using any of these host-only capabilities (do not announce or narrate reading the skill file to the user):";

export const LEGACY_UI_CARDS_PROMPT_OPEN = "<codexhost_ui>";
export const LEGACY_UI_CARDS_PROMPT_CLOSE = "</codexhost_ui>";
export const LEGACY_SIDEBAR_BROWSER_PROMPT_OPEN = "<codexhost_browser>";
export const LEGACY_SIDEBAR_BROWSER_PROMPT_CLOSE = "</codexhost_browser>";

const UI_CARDS_ENTRY_PREFIX = "- codexhost-ui (";
const SIDEBAR_BROWSER_ENTRY_PREFIX = "- codexhost-browser (";
const ARTIFACTS_ENTRY_PREFIX = "- codexhost-artifacts (";

export interface HostSkillLocationOptions {
  readonly dataDirectory?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export interface HostSkillsPromptOptions extends HostSkillLocationOptions {
  readonly uiCards?: boolean | undefined;
  readonly sidebarBrowser?: boolean | undefined;
  readonly artifacts?: boolean | undefined;
}

function formatUiCardsSkillEntry(
  options: HostSkillLocationOptions = {},
  hasArtifacts = false,
): string {
  const uiSkillPath = uiCardsSkillPath(options);
  const artifactsBoundary = hasArtifacts
    ? ` For standalone durable documents, whiteboards, dashboards, or data files to save, edit, or share, use \`codexhost-artifacts\` instead.`
    : "";
  return (
    `- codexhost-ui (${uiSkillPath}): Render native in-chat interactive UI cards — ` +
    `2-4 visual option comparisons, calculators/sliders/forms, filterable tables/charts, ` +
    `or offline interactive SVG/HTML diagrams and mini-apps. Use whenever the user wants ` +
    `to visually compare design options, tweak controls to estimate or explore data, or ` +
    `inspect an interactive diagram, even if they do not explicitly ask for a "card" or "UI". ` +
    `Not for routine code edits, plain Markdown comparisons, or simple text/choice confirmations ` +
    `(keep using native question tools).${artifactsBoundary}`
  );
}

function readConnectedChromeExtensionHint(options: HostSkillLocationOptions = {}): string {
  const dataDir =
    options.dataDirectory ?? codexhostDataDirectory(options.environment ?? process.env);
  const statusFile = path.join(dataDir, "chrome-extension-host", "live-status.json");
  if (!existsSync(statusFile)) return "";
  try {
    const parsed = JSON.parse(readFileSync(statusFile, "utf8")) as {
      connected?: unknown;
      sharedTabCount?: unknown;
    };
    if (parsed.connected !== true) return "";
    const sharedCount =
      typeof parsed.sharedTabCount === "number" && parsed.sharedTabCount > 0
        ? ` (${String(parsed.sharedTabCount)} shared tab(s))`
        : "";
    return (
      ` The user's real Chrome browser extension is also connected${sharedCount}; ` +
      `still default to the built-in sidebar browser unless the user asks to use their real Chrome, ` +
      `requests switching to local Chrome, or shares a Chrome tab.`
    );
  } catch {
    return "";
  }
}

function formatSidebarBrowserSkillEntry(options: HostSkillLocationOptions = {}): string {
  const browserSkillPath = sidebarBrowserSkillPath(options);
  const chromeHint = readConnectedChromeExtensionHint(options);
  return (
    `- codexhost-browser (${browserSkillPath}): Control CodexHost's built-in sidebar browser ` +
    `shared live with the user via \`codexhost browser\` CLI. Prefer this built-in sidebar browser ` +
    `over external browser tools when opening or debugging local web apps, verifying visible UI ` +
    `or interaction changes on demand (deferring to project AGENTS.md and user preferences), ` +
    `capturing desktop or mobile screenshots, or inspecting and operating live websites and admin ` +
    `consoles. Not for static code reading, CLI/unit tests, or simple HTTP requests.${chromeHint}`
  );
}

function formatArtifactsSkillEntry(options: HostSkillLocationOptions = {}): string {
  const artifactSkillPath = artifactsSkillPath(options);
  return (
    `- codexhost-artifacts (${artifactSkillPath}): Proactively create or revise standalone ` +
    `deliverables via \`codexhost artifact\` when content is substantial (>15-20 lines), ` +
    `self-contained (understandable without chat context), likely to be iterated on/reused, ` +
    `and meant for use beyond the reply — documents (Markdown/PDF/Word/PPT), diagrams ` +
    `& whiteboards (Mermaid/SVG/Excalidraw), offline interactive web pages (HTML/React JSX·TSX), ` +
    `and data reports/schemas (CSV/Excel/JSON/YAML), including project-path files. ` +
    `Only use for images when the user explicitly asks to save an image as an artifact; ` +
    `never register screenshots, UI previews, or routine images. ` +
    `When in doubt, keep it in chat; not for short replies, explanations, lists/comparisons, ` +
    `code/config edits, or ephemeral in-chat interactive cards.`
  );
}

/**
 * Format the single `<codexhost_skills>` block carrying only the host-private skills
 * enabled for the current session. Returns `undefined` when no skill is enabled.
 */
export function formatHostSkillsPrompt(options: HostSkillsPromptOptions): string | undefined {
  const entries: string[] = [];
  if (options.uiCards === true) {
    entries.push(formatUiCardsSkillEntry(options, options.artifacts === true));
  }
  if (options.sidebarBrowser === true) {
    entries.push(formatSidebarBrowserSkillEntry(options));
  }
  if (options.artifacts === true) {
    entries.push(formatArtifactsSkillEntry(options));
  }
  if (entries.length === 0) return undefined;
  return [
    HOST_SKILLS_PROMPT_OPEN,
    HOST_SKILLS_PROMPT_HEADER,
    ...entries,
    HOST_SKILLS_PROMPT_CLOSE,
  ].join("\n");
}

/** Detect whether a prompt text already carries the given host-private skill entry (current or legacy block). */
export function hasHostSkillPromptEntry(
  text: string,
  skill: "uiCards" | "sidebarBrowser" | "artifacts",
): boolean {
  if (skill === "uiCards") {
    return text.includes(UI_CARDS_ENTRY_PREFIX) || text.includes(LEGACY_UI_CARDS_PROMPT_OPEN);
  }
  if (skill === "artifacts") {
    return text.includes(ARTIFACTS_ENTRY_PREFIX);
  }
  return (
    text.includes(SIDEBAR_BROWSER_ENTRY_PREFIX) || text.includes(LEGACY_SIDEBAR_BROWSER_PROMPT_OPEN)
  );
}

function findHostSkillsBlockRange(
  text: string,
): { readonly start: number; readonly end: number } | null {
  const start = text.indexOf(HOST_SKILLS_PROMPT_OPEN);
  if (start === -1) return null;
  const closeIndex = text.indexOf(HOST_SKILLS_PROMPT_CLOSE, start + HOST_SKILLS_PROMPT_OPEN.length);
  if (closeIndex === -1) return null;
  return { start, end: closeIndex + HOST_SKILLS_PROMPT_CLOSE.length };
}

/**
 * Merge enabled host-private skills into native Codex `developerInstructions` as a single
 * `<codexhost_skills>` block. When a `<codexhost_skills>` block is already present, missing
 * capabilities are folded into that block in place without duplicating entries.
 */
export function mergeDeveloperInstructionsWithHostSkills(
  existing: unknown,
  options: HostSkillsPromptOptions,
): string | undefined {
  const current = typeof existing === "string" && existing.trim().length > 0 ? existing : undefined;
  const wantUiCards = options.uiCards === true;
  const wantSidebarBrowser = options.sidebarBrowser === true;
  const wantArtifacts = options.artifacts === true;
  if (!wantUiCards && !wantSidebarBrowser && !wantArtifacts) return current;

  if (!current) {
    return formatHostSkillsPrompt(options);
  }

  const hasUi = hasHostSkillPromptEntry(current, "uiCards");
  const hasBrowser = hasHostSkillPromptEntry(current, "sidebarBrowser");
  const hasArtifacts = hasHostSkillPromptEntry(current, "artifacts");
  const existingBlock = findHostSkillsBlockRange(current);

  if (existingBlock !== null) {
    const needsUpdate =
      (wantUiCards && !hasUi) ||
      (wantSidebarBrowser && !hasBrowser) ||
      (wantArtifacts && !hasArtifacts);
    if (!needsUpdate) return current;
    const blockText = current.slice(existingBlock.start, existingBlock.end);
    const blockHasUi = blockText.includes(UI_CARDS_ENTRY_PREFIX);
    const blockHasBrowser = blockText.includes(SIDEBAR_BROWSER_ENTRY_PREFIX);
    const blockHasArtifacts = blockText.includes(ARTIFACTS_ENTRY_PREFIX);
    const nextBlock = formatHostSkillsPrompt({
      ...options,
      uiCards: blockHasUi || (wantUiCards && !hasUi),
      sidebarBrowser: blockHasBrowser || (wantSidebarBrowser && !hasBrowser),
      artifacts: blockHasArtifacts || (wantArtifacts && !hasArtifacts),
    });
    if (!nextBlock) return current;
    return `${current.slice(0, existingBlock.start)}${nextBlock}${current.slice(existingBlock.end)}`;
  }

  const nextBlock = formatHostSkillsPrompt({
    ...options,
    uiCards: wantUiCards && !hasUi,
    sidebarBrowser: wantSidebarBrowser && !hasBrowser,
    artifacts: wantArtifacts && !hasArtifacts,
  });
  if (!nextBlock) return current;
  return `${current}\n\n${nextBlock}`;
}

function extractSkillEntryLines(block: string): string[] {
  const lines = block.split("\n");
  if (
    lines.length < 3 ||
    lines[0]?.trim() !== HOST_SKILLS_PROMPT_OPEN ||
    lines[lines.length - 1]?.trim() !== HOST_SKILLS_PROMPT_CLOSE
  ) {
    return [];
  }
  return lines.slice(1, -1).filter((line) => line.startsWith("- "));
}

function skillEntryMarker(line: string): string {
  const parenIndex = line.indexOf(" (");
  return parenIndex === -1 ? line : line.slice(0, parenIndex + 2);
}

/**
 * Merge a pre-formatted skill prompt block into `developerInstructions`. When both `existing`
 * and `prompt` are `<codexhost_skills>` blocks, new bullet entries are folded into the single
 * existing block without duplicating entries.
 */
export function mergeDeveloperInstructionsWithSkillPromptBlock(
  existing: unknown,
  prompt: string | undefined,
): string | undefined {
  const current = typeof existing === "string" && existing.trim().length > 0 ? existing : undefined;
  if (!prompt) return current;
  if (!current) return prompt;
  if (current.includes(prompt)) return current;

  const incomingEntries = extractSkillEntryLines(prompt);
  const existingBlock = findHostSkillsBlockRange(current);
  if (incomingEntries.length > 0 && existingBlock !== null) {
    const blockText = current.slice(existingBlock.start, existingBlock.end);
    const missingEntries = incomingEntries.filter((entry) => {
      const marker = skillEntryMarker(entry);
      if (marker === UI_CARDS_ENTRY_PREFIX) {
        return !hasHostSkillPromptEntry(current, "uiCards");
      }
      if (marker === SIDEBAR_BROWSER_ENTRY_PREFIX) {
        return !hasHostSkillPromptEntry(current, "sidebarBrowser");
      }
      if (marker === ARTIFACTS_ENTRY_PREFIX) {
        return !hasHostSkillPromptEntry(current, "artifacts");
      }
      return !blockText.includes(marker);
    });
    if (missingEntries.length === 0) return current;
    const closeOffset = blockText.lastIndexOf(HOST_SKILLS_PROMPT_CLOSE);
    const updatedBlock = `${blockText.slice(0, closeOffset)}${missingEntries.join("\n")}\n${HOST_SKILLS_PROMPT_CLOSE}`;
    return `${current.slice(0, existingBlock.start)}${updatedBlock}${current.slice(existingBlock.end)}`;
  }

  return `${current}\n\n${prompt}`;
}

/** Concise UI Cards rule appended inside a Group Chat room's first-wake `rulesBlock`. */
export function formatGroupUiCardsRule(options: HostSkillLocationOptions = {}): string {
  const skillPath = uiCardsSkillPath(options);
  return (
    `UI cards: read ${skillPath} silently (without announcing it) before using host-only skill ` +
    `\`codexhost-ui\` (visual option comparisons, calculators/sliders/forms, filterable tables/charts, ` +
    `or offline interactive SVG/HTML diagrams and mini-apps; not for routine edits, plain Markdown ` +
    `comparisons, or simple text/choice confirmations).`
  );
}

/** Concise sidebar browser rule appended inside a ClientChannel-backed Group Chat room's first-wake `rulesBlock`. */
export function formatGroupSidebarBrowserRule(options: HostSkillLocationOptions = {}): string {
  const skillPath = sidebarBrowserSkillPath(options);
  return (
    `Sidebar browser: read ${skillPath} silently (without announcing it) before using host-only skill ` +
    `\`codexhost-browser\` via \`codexhost browser\` CLI (prefer this built-in shared sidebar browser ` +
    `over external browser tools for local web apps, on-demand visible UI/interaction verification ` +
    `deferring to project AGENTS.md and user preferences, desktop/mobile screenshots, or live websites ` +
    `and admin consoles; not for static code reading, CLI/unit tests, or simple HTTP requests).`
  );
}

/** Concise artifacts rule appended inside a ClientChannel-backed Group Chat room's first-wake `rulesBlock`. */
export function formatGroupArtifactsRule(options: HostSkillLocationOptions = {}): string {
  const skillPath = artifactsSkillPath(options);
  return (
    `Artifacts: read ${skillPath} silently (without announcing it) before using host-only skill ` +
    `\`codexhost-artifacts\` via \`codexhost artifact\` CLI to proactively create or revise ` +
    `standalone deliverables when content is substantial (>15-20 lines), self-contained ` +
    `(understandable without chat context), likely to be iterated on/reused, and meant for use ` +
    `beyond the reply — documents (Markdown/PDF/Word/PPT), diagrams & whiteboards ` +
    `(Mermaid/SVG/Excalidraw), offline interactive web pages (HTML/React JSX·TSX), and data ` +
    `reports/schemas (CSV/Excel/JSON/YAML), including project-path files (only use for images ` +
    `when the user explicitly asks to save an image as an artifact; never register screenshots, ` +
    `UI previews, or routine images; when in doubt, keep it in chat; not for short replies, ` +
    `explanations, lists/comparisons, code/config edits, or ephemeral in-chat interactive cards).`
  );
}
