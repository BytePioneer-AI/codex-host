/**
 * `#` menu for the Codex Composer.
 *
 * Typing `#` opens a floating list with Roles first, then the delegation targets (Harnesses),
 * the current Harness's native commands, and the Skill Library (the same
 * catalog and selection path as the Composer ⌘ button). Picking a command removes `#query` and runs
 * or claims it exactly like the button. Picking a Role or Harness
 * replaces `#query` with Codex Desktop's native `agentMention` chip, so
 * deletion, cursor movement, serialization and history rendering stay native.
 * The chip is inserted through Desktop's Composer controller when available;
 * otherwise the Markdown carrier (`[@Label](subagent://codexhost-role/<slug>)` or
 * `[@Label](subagent://codexhost.<id>)`) is pasted for Desktop to restore.
 * When Desktop keeps it as text (plain-text editor setting), the Host still
 * rewrites the literal carrier the same way.
 */
import {
  DELEGATION_MENTION_PATH_PREFIX,
  HARNESS_COMMAND_MENTION_PATH_PREFIX,
  ROLE_DELEGATION_MENTION_PATH_PREFIX,
  delegationMentionPath,
  disambiguateDelegationModelLabels,
  formatDelegationMentionLink,
  formatDelegationModelRef,
  harnessCommandMentionPath,
  roleDelegationMentionPath,
  sameHarnessModelRef,
} from "@codexhost/shared-contracts";

import type {
  HarnessCommandDescriptor,
  HarnessInspection,
  HarnessPluginDescriptor,
  LibrarySkill,
} from "@codexhost/shared-contracts";

import type { RendererAgent } from "./agent-selection-state.js";
import { createRendererAgentIcon } from "./renderer-agent-icon.js";
import {
  ROLE_BADGE_CHIP_ICON_DATA_URL,
  createRoleMentionAvatar,
  filterDelegationRoles,
  resolveRoleMentionAvatarUrl,
  sanitizeRoleMentionLabel,
  type RendererDelegationRoleTarget,
} from "./renderer-delegation-role-mention.js";
import { rendererHarnessCommandExecutesDirectly } from "./renderer-harness-command-claim.js";
import { createHarnessCommandIcon } from "./renderer-harness-command-control.js";
import { rendererHarnessCommandPresentation } from "./renderer-harness-localization.js";
import {
  deleteNativeRange,
  insertNativeAgentMention,
  insertNativeTextAtSelection,
  type NativeTextRange,
} from "./renderer-native-composer-controller.js";
import type { RendererSettingsLocale } from "./settings/localization.js";
import { HASH_BOUNDARY, insideMarkdownCode } from "./renderer-reference-trigger.js";
import { createSkillIcon, skillMention } from "./renderer-skill-reference.js";

export { filterDelegationRoles, type RendererDelegationRoleTarget };

const MENU_ATTRIBUTE = "data-codexhost-delegation-mention-menu";
const STYLE_ATTRIBUTE = "data-codexhost-delegation-mention-style";
export const DELEGATION_MENTION_MENU_SELECTOR = `[${MENU_ATTRIBUTE}]`;
export const DELEGATION_MENTION_STYLE_SELECTOR = `style[${STYLE_ATTRIBUTE}]`;
const MENU_MAX_HEIGHT = 320;
const SOURCE_TAG = "codexhost";
// Class lists mirror Desktop's composer suggestion menu (measured from the
// native `@` menu), so density, colors and light/dark theming follow Desktop.
const MENU_CLASS =
  "border-default bg-surface-elevated-secondary flex flex-col overflow-hidden " +
  "rounded-[var(--radius-suggestion-menu,var(--radius-2xl))] border text-sm backdrop-blur-sm";
const LIST_CLASS = "vertical-scroll-fade-mask flex w-full flex-1 flex-col overflow-y-auto";
const HEADER_CLASS =
  "text-codex-description sticky top-0 z-10 px-row-x py-1 text-sm bg-surface-elevated-secondary";
const ROW_CLASS =
  "text-default outline-hidden cursor-interaction flex w-full min-h-[var(--app-menu-item-height,0px)] " +
  "shrink-0 items-center overflow-hidden rounded-[var(--suggestion-menu-item-radius,var(--radius-xl))] " +
  "p-[var(--suggestion-menu-item-padding,var(--app-menu-item-padding,var(--padding-row-y)_var(--padding-row-x)))] " +
  "text-start text-sm";
const ROW_CONTENT_CLASS =
  "flex w-full min-w-0 items-center gap-[var(--spacing-menu-item-content,calc(var(--spacing)*1.5))]";
const ROW_HIGHLIGHT_CLASSES = ["bg-primary-ghost-hover", "opacity-100"] as const;
const ROW_IDLE_CLASS = "menu-row-opacity";
const VIEWPORT_MARGIN = 8;
const MENU_GAP = 4;
const MAX_QUERY_LENGTH = 32;
// `#` or fullwidth `＃` after the start, whitespace or CJK text and punctuation.
const TRIGGER_PATTERN = new RegExp(
  String.raw`(?:^|${HASH_BOUNDARY})[#\uFF03]([^\s#\uFF03]*)$`,
  "u",
);

export interface RendererDelegationTarget {
  agent: RendererAgent;
  label: string;
  plugin?: HarnessPluginDescriptor;
}

export interface RendererDelegationTrigger {
  /** Text typed after `#` or `＃`. */
  query: string;
  /** Offset of `#` or `＃` within the text before the caret. */
  start: number;
}

/**
 * Detect an active `#query` (or fullwidth `＃query`) token ending at the caret.
 * The trigger must follow the start, whitespace, or CJK text and punctuation
 * (see {@link HASH_BOUNDARY}). A leading digit (`#123`) is treated as an
 * ordinary reference, and a trigger inside Markdown code stays text.
 */
export function findDelegationTrigger(
  textBeforeCaret: string,
  options?: { readonly allowLeadingDigit?: boolean },
): RendererDelegationTrigger | null {
  const match = TRIGGER_PATTERN.exec(textBeforeCaret);
  if (!match) return null;
  const query = match[1] ?? "";
  if (query.length > MAX_QUERY_LENGTH) return null;
  if (!options?.allowLeadingDigit && /^\d/u.test(query)) return null;
  const start = textBeforeCaret.length - query.length - 1;
  if (insideMarkdownCode(textBeforeCaret.slice(0, start))) return null;
  return { query, start };
}

export function filterDelegationTargets(
  targets: readonly RendererDelegationTarget[],
  query: string,
): RendererDelegationTarget[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...targets];
  const scored = targets.flatMap((target, index) => {
    const label = target.label.toLowerCase();
    const id = target.agent.toLowerCase();
    const score =
      label.startsWith(needle) || id.startsWith(needle)
        ? 2
        : label.includes(needle) || id.includes(needle)
          ? 1
          : 0;
    return score > 0 ? [{ target, score, index }] : [];
  });
  return scored
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ target }) => target);
}

/** Match Harness commands by invocation (with or without `/`) and label. */
export function filterDelegationCommands(
  commands: readonly HarnessCommandDescriptor[],
  query: string,
): HarnessCommandDescriptor[] {
  const needle = query.trim().toLowerCase().replace(/^\//u, "");
  if (!needle) return [...commands];
  const scored = commands.flatMap((command, index) => {
    const invocation = command.invocation.toLowerCase().replace(/^\//u, "");
    const label = command.label.toLowerCase();
    const display = harnessCommandDisplayName(command.label).toLowerCase();
    const score =
      invocation.startsWith(needle) || display.startsWith(needle)
        ? 2
        : invocation.includes(needle) || label.includes(needle) || display.includes(needle)
          ? 1
          : 0;
    return score > 0 ? [{ command, score, index }] : [];
  });
  return scored
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ command }) => command);
}

/**
 * Readable row title like Desktop's own menus ("Code Review" rather than
 * `/skill:code-review`). Labels that are already readable are kept.
 */
export function harnessCommandDisplayName(label: string): string {
  const slug = label.trim().replace(/^\//u, "");
  if (!slug || /\s/u.test(slug) || /[A-Z]/u.test(slug) || /[^\x00-\x7F]/u.test(slug)) {
    return slug || label;
  }
  // Namespaced commands show the command part.
  const name = slug.split(":").filter(Boolean).at(-1) ?? slug;
  return name
    .split(/[-_.]+/u)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function rolesTitle(locale: RendererSettingsLocale): string {
  return locale === "zh-CN" ? "角色" : locale === "es" ? "Roles" : "Roles";
}

function agentsTitle(locale: RendererSettingsLocale): string {
  return locale === "zh-CN"
    ? "委派给 Agent"
    : locale === "es"
      ? "Delegar en un agente"
      : "Delegate to agent";
}

function commandsTitle(locale: RendererSettingsLocale): string {
  return locale === "zh-CN" ? "命令" : locale === "es" ? "Comandos" : "Commands";
}

function skillsTitle(locale: RendererSettingsLocale): string {
  return locale === "zh-CN" ? "技能" : locale === "es" ? "Skills" : "Skills";
}

function iconUrl(
  agent: RendererAgent,
  ownerDocument: Document,
  plugin?: HarnessPluginDescriptor,
): string | null {
  const icon = createRendererAgentIcon(agent, 16, ownerDocument, plugin);
  if (icon.tagName.toLowerCase() === "img") return (icon as HTMLImageElement).src || null;
  const view = ownerDocument.defaultView;
  if (!view?.XMLSerializer || icon.tagName.toLowerCase() !== "svg") return null;
  const markup = new view.XMLSerializer()
    .serializeToString(icon)
    .replaceAll("currentColor", "#808080");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
}

function cssString(value: string): string {
  return `"${value.replace(/["\\\n]/gu, (character) => `\\${character === "\n" ? "a " : character}`)}"`;
}

/**
 * Restyle our native agent mention chips like Desktop's plugin chips: Harness
 * icon, accent-colored name, no `@`. Desktop hard-codes `@` into the chip label
 * and forces it to the default text color, so the label is hidden and the name
 * is drawn from the chip's own `agent-mention-display-name` attribute, which
 * inherits the Mention accent color. The node itself stays untouched.
 */
function syncChipStyle(
  ownerDocument: Document,
  targets: readonly RendererDelegationTarget[],
  roles: readonly { slug: string; avatarUrl: string }[],
  cache: Map<RendererAgent, string | null>,
): void {
  let style = ownerDocument.querySelector<HTMLStyleElement>(`style[${STYLE_ATTRIBUTE}]`);
  if (!style) {
    style = ownerDocument.createElement("style");
    style.setAttribute(STYLE_ATTRIBUTE, "true");
    (ownerDocument.head ?? ownerDocument.documentElement).append(style);
  }
  const chip = [
    ROLE_DELEGATION_MENTION_PATH_PREFIX,
    DELEGATION_MENTION_PATH_PREFIX,
    HARNESS_COMMAND_MENTION_PATH_PREFIX,
  ]
    .map((prefix) => `[agent-mention-path^=${cssString(prefix)}][agent-mention-display-name]`)
    .join(",");
  const withPseudo = (pseudo: string): string =>
    chip
      .split(",")
      .map((selector) => `${selector}${pseudo}`)
      .join(",");
  const roleDefaultSelector = `[agent-mention-path^=${cssString(
    ROLE_DELEGATION_MENTION_PATH_PREFIX,
  )}][agent-mention-display-name]::before`;
  const rules = [
    withPseudo(" > span:last-child") + "{display:none;}",
    withPseudo("::after") + "{content:attr(agent-mention-display-name);}",
    `${roleDefaultSelector}{content:"";display:inline-block;width:16px;height:16px;` +
      `margin-inline-end:3px;vertical-align:-3px;` +
      `background:url(${cssString(ROLE_BADGE_CHIP_ICON_DATA_URL)}) center/contain no-repeat;}`,
    ...roles.flatMap(({ slug, avatarUrl }) => {
      if (!avatarUrl) return [];
      let path: string;
      try {
        path = roleDelegationMentionPath(slug);
      } catch {
        return [];
      }
      const selector = `[agent-mention-path=${cssString(path)}][agent-mention-display-name]::before`;
      return [
        `${selector}{background:url(${cssString(avatarUrl)}) center/cover no-repeat;` +
          `border-radius:9999px;}`,
      ];
    }),
    ...targets.flatMap(({ agent, plugin }) => {
      const key = JSON.stringify([plugin?.icon ?? agent, plugin?.iconStyle]);
      if (!cache.has(key)) cache.set(key, iconUrl(agent, ownerDocument, plugin));
      const url = cache.get(key);
      if (!url) return [];
      // Match exact path AND delimiter-anchored prefix (`/...`) so `qoder` never matches `qoder-cn`.
      const basePath = delegationMentionPath(agent);
      const exactSelector = `[agent-mention-path=${cssString(basePath)}]::before`;
      const prefixSelector = `[agent-mention-path^=${cssString(`${basePath}/`)}]::before`;
      return [
        `${exactSelector},${prefixSelector}{content:"";display:inline-block;width:16px;height:16px;` +
          `margin-inline-end:3px;vertical-align:-3px;` +
          `background:url(${cssString(url)}) center/contain no-repeat;}`,
      ];
    }),
  ];
  const text = rules.join("\n");
  if (style.textContent !== text) style.textContent = text;
}

interface ActiveTrigger {
  editor: HTMLElement;
  node: Text;
  start: number;
  end: number;
  query: string;
  /** The typed trigger character, `#` or fullwidth `＃`. */
  char: string;
}

export interface RendererDelegationDrillThinking {
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
}

export interface RendererDelegationDrillModel {
  readonly ref: string;
  readonly label: string;
  readonly baseId: string;
  readonly isDefault: boolean;
  readonly thinkingOptions: readonly RendererDelegationDrillThinking[];
}

type RendererDrillCatalogState =
  | { readonly status: "loading"; readonly promise: Promise<void> }
  | { readonly status: "ready"; readonly models: readonly RendererDelegationDrillModel[] }
  | { readonly status: "error"; readonly message: string };

type RendererDrillState =
  | {
      readonly kind: "model";
      readonly target: RendererDelegationTarget;
      readonly scopeKey: string;
    }
  | {
      readonly kind: "thinking";
      readonly target: RendererDelegationTarget;
      readonly scopeKey: string;
      readonly model: RendererDelegationDrillModel;
    };

function buildRendererDrillModels(
  inspection: HarnessInspection,
):
  | { readonly status: "ready"; readonly models: readonly RendererDelegationDrillModel[] }
  | { readonly status: "error"; readonly message: string } {
  if (inspection.status !== "ready") {
    return { status: "error", message: inspection.error.message };
  }
  const { catalog, capabilities } = inspection;
  const supportsThinking = capabilities.configuration.selectThinkingOption === true;
  const thinkingLabelById = new Map<string, string>(
    catalog.thinkingOptions.map((option) => [option.id, option.label] as const),
  );
  const models: RendererDelegationDrillModel[] = [];
  const seenRefs = new Set<string>();
  const resolveThinking = (
    supportedIds: readonly string[] | undefined,
  ): readonly RendererDelegationDrillThinking[] => {
    // Only expose confirmed `supportedThinkingOptionIds`; do not extrapolate `activeModel`
    // thinking options to unobserved models whose support is unverified.
    if (!supportsThinking || !supportedIds || supportedIds.length === 0) return [];
    const seen = new Set<string>();
    const options: RendererDelegationDrillThinking[] = [];
    for (const id of supportedIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      options.push({
        id,
        label: thinkingLabelById.get(id) ?? id,
        isDefault: id === catalog.defaultThinkingOptionId,
      });
    }
    return options;
  };
  for (const model of catalog.models) {
    const thinkingOptions = resolveThinking(model.supportedThinkingOptionIds);
    let primaryRef: string | undefined;
    try {
      primaryRef = formatDelegationModelRef(model.ref);
    } catch {
      primaryRef = undefined;
    }
    if (primaryRef !== undefined && !seenRefs.has(primaryRef)) {
      seenRefs.add(primaryRef);
      models.push({
        ref: primaryRef,
        label: model.label,
        baseId: model.ref.id,
        isDefault: sameHarnessModelRef(model.ref, catalog.defaultModel),
        thinkingOptions,
      });
    }
    if (model.fastModel !== undefined) {
      let fastRef: string | undefined;
      try {
        fastRef = formatDelegationModelRef(model.fastModel);
      } catch {
        fastRef = undefined;
      }
      if (fastRef !== undefined && !seenRefs.has(fastRef)) {
        seenRefs.add(fastRef);
        const suffix = model.fastModel.serviceTier === "ultrafast" ? "Ultrafast" : "Fast";
        models.push({
          ref: fastRef,
          label: `${model.label} · ${suffix}`,
          baseId: model.fastModel.id,
          isDefault: sameHarnessModelRef(model.fastModel, catalog.defaultModel),
          thinkingOptions,
        });
      }
    }
  }
  return { status: "ready", models: disambiguateDelegationModelLabels(models) };
}

export interface RendererDelegationMentionOptions {
  readRoles?(editor?: HTMLElement): readonly RendererDelegationRoleTarget[];
  readTargets(editor: HTMLElement): readonly RendererDelegationTarget[];
  /** On-demand model/thinking inspection when drilling into a Harness row. */
  inspectTarget?(
    editor: HTMLElement,
    target: RendererDelegationTarget,
    options?: { readonly refresh?: boolean },
  ): Promise<HarnessInspection>;
  /** Context key (Host + Thread/Draft workspace) scoping the inspection cache (defaults to `"local"`). */
  readTargetScopeKey?(editor: HTMLElement): string;
  /** Whether the editable element belongs to a Composer we manage. */
  isComposerEditor(editor: HTMLElement): boolean;
  readLocale(): RendererSettingsLocale;
  /** Element the menu spans, like Desktop's own suggestion menu (the Composer). */
  anchorForEditor(editor: HTMLElement): Element | null;
  /** Native commands of the Composer's current Harness, if it has any. */
  readCommands(editor: HTMLElement): RendererDelegationCommandSource | null;
  readSkills?(editor: HTMLElement): RendererDelegationSkillSource | null;
  /** Called when the menu opens for an editor, e.g. to refresh live catalogs. */
  onOpen?(editor: HTMLElement): void;
  onClose?(): void;
}

export interface RendererDelegationMentionControl {
  /** Re-render the open menu after its data sources changed. */
  refresh(): void;
  /** Synchronize chip avatar/icon `<style>` rules even while the menu is closed. */
  syncStyles(): void;
  /** Type `#` at the editor caret (spaced from a preceding word) to open the menu. */
  openFor(editor: HTMLElement): void;
  dispose(): void;
}

/** Same catalog and selection path as the Composer command (⌘) button. */
export interface RendererDelegationCommandSource {
  commands: readonly HarnessCommandDescriptor[];
  /**
   * Shown below the commands while the workspace's live commands
   * are not loaded yet (a draft whose native Session has not run).
   */
  pendingNotice?: string | null;
  /** Non-null when the command cannot run now; shown instead of its description. */
  disabledReason(command: HarnessCommandDescriptor): string | null;
  select(command: HarnessCommandDescriptor): void;
}

export interface RendererDelegationSkillSource {
  skills: readonly LibrarySkill[];
  notice?: string;
  warning?: string;
  error?: string;
  retry(): void;
}

export function filterDelegationSkills(
  skills: readonly LibrarySkill[],
  query: string,
): LibrarySkill[] {
  const needle = query.trim().toLowerCase();
  return skills.filter((skill) =>
    `${skill.name}\n${skill.description ?? ""}`.toLowerCase().includes(needle),
  );
}

type MenuEntry =
  | { kind: "role"; role: RendererDelegationRoleTarget }
  | { kind: "command"; command: HarnessCommandDescriptor; source: RendererDelegationCommandSource }
  | { kind: "agent"; target: RendererDelegationTarget; drillable?: boolean }
  | {
      kind: "model";
      target: RendererDelegationTarget;
      model: RendererDelegationDrillModel;
      drillable?: boolean;
    }
  | {
      kind: "thinking";
      target: RendererDelegationTarget;
      model: RendererDelegationDrillModel;
      thinking: RendererDelegationDrillThinking;
    }
  | { kind: "retryModels"; target: RendererDelegationTarget; scopeKey: string }
  | { kind: "librarySkill"; skill: LibrarySkill }
  | { kind: "retrySkills"; retry(): void };

export function installRendererDelegationMention(
  ownerDocument: Document,
  options: RendererDelegationMentionOptions,
): RendererDelegationMentionControl {
  const view = ownerDocument.defaultView;
  if (!view) {
    return {
      refresh: () => undefined,
      syncStyles: () => undefined,
      openFor: () => undefined,
      dispose: () => undefined,
    };
  }
  const iconCache = new Map<RendererAgent, string | null>();

  // Codex's own suggestion menu utilities, so light/dark theming and density
  // follow Desktop. The fixed position and z-index stay inline because the
  // menu lives on <body> rather than inside the Composer tree.
  const menu = ownerDocument.createElement("div");
  menu.setAttribute(MENU_ATTRIBUTE, "true");
  menu.className = MENU_CLASS;
  Object.assign(menu.style, {
    display: "none",
    position: "fixed",
    zIndex: "2147483647",
    maxHeight: `min(${MENU_MAX_HEIGHT}px, calc(100vh - ${VIEWPORT_MARGIN * 2}px))`,
    padding: "var(--spacing)",
  } satisfies Partial<CSSStyleDeclaration>);
  const list = ownerDocument.createElement("div");
  list.className = LIST_CLASS;
  list.setAttribute("role", "listbox");
  menu.append(list);
  ownerDocument.body.append(menu);

  // The `flex` utility would override the `hidden` attribute, so visibility
  // is controlled inline.
  const isMenuOpen = (): boolean => menu.style.display !== "none";
  const setMenuOpen = (open: boolean): void => {
    menu.style.display = open ? "flex" : "none";
  };

  let active: ActiveTrigger | null = null;
  /** Selectable entries in display order; disabled commands are not included. */
  let entries: MenuEntry[] = [];
  let optionElements: HTMLElement[] = [];
  let activeIndex = 0;
  let highlightedIndex = -1;
  let composing = false;
  let inserting = false;
  let openedFor: { node: Text; start: number } | null = null;
  let rowsRendered = 0;
  let lastRenderKey: string | null = null;
  let lastChipStyleKey: string | null = null;
  let lastTargets: readonly RendererDelegationTarget[] = [];
  let refreshFrame: number | null = null;
  let refreshPending = false;
  let drillState: RendererDrillState | null = null;
  const drillCatalogs = new Map<string, RendererDrillCatalogState>();
  let drillEpoch = 0;

  const drillCatalogKey = (scopeKey: string, agent: RendererAgent): string =>
    `${scopeKey}\0${agent}`;

  const ensureDrillCatalog = (
    editor: HTMLElement,
    target: RendererDelegationTarget,
    scopeKey: string,
    refreshCatalog = false,
  ): RendererDrillCatalogState | null => {
    const inspectTarget = options.inspectTarget;
    if (!inspectTarget) return null;
    const key = drillCatalogKey(scopeKey, target.agent);
    const existing = drillCatalogs.get(key);
    if (!refreshCatalog && existing) {
      if (existing.status === "ready" || existing.status === "loading") return existing;
    }
    const requestEpoch = drillEpoch;
    const promise = inspectTarget(editor, target, refreshCatalog ? { refresh: true } : undefined)
      .then((inspection) => buildRendererDrillModels(inspection))
      .catch((error: unknown) => ({
        status: "error" as const,
        message: error instanceof Error ? error.message : String(error),
      }))
      .then((result) => {
        if (requestEpoch !== drillEpoch) return;
        const current = drillCatalogs.get(key);
        if (current?.status === "loading" && current.promise === promise) {
          drillCatalogs.set(key, result);
          if (
            isMenuOpen() &&
            drillState &&
            drillState.scopeKey === scopeKey &&
            drillState.target.agent === target.agent
          ) {
            scheduleRefresh(true);
          }
        }
      });
    const loading: RendererDrillCatalogState = { status: "loading", promise };
    drillCatalogs.set(key, loading);
    return loading;
  };

  const syncChipStylesFor = (
    targets: readonly RendererDelegationTarget[],
    roles: readonly { role: RendererDelegationRoleTarget; avatarUrl: string }[],
  ): void => {
    const chipStyleKey = [
      targets
        .map(
          ({ agent, plugin }) => `${agent}\x1f${plugin?.icon ?? ""}\x1f${plugin?.iconStyle ?? ""}`,
        )
        .join("\x1e"),
      roles.map(({ role, avatarUrl }) => `${role.slug}\x1f${avatarUrl}`).join("\x1e"),
    ].join("\x1d");
    if (chipStyleKey === lastChipStyleKey) return;
    lastChipStyleKey = chipStyleKey;
    syncChipStyle(
      ownerDocument,
      targets,
      roles.map(({ role, avatarUrl }) => ({ slug: role.slug, avatarUrl })),
      iconCache,
    );
  };

  const close = (): void => {
    cancelScheduledRefresh();
    const wasActive =
      isMenuOpen() ||
      active !== null ||
      openedFor !== null ||
      entries.length > 0 ||
      lastRenderKey !== null;
    active = null;
    openedFor = null;
    drillState = null;
    entries = [];
    optionElements = [];
    highlightedIndex = -1;
    lastRenderKey = null;
    if (!wasActive) return;
    setMenuOpen(false);
    if (list.childNodes.length > 0) list.replaceChildren();
    options.onClose?.();
  };

  const applyOptionSelection = (item: HTMLElement, selected: boolean): void => {
    item.setAttribute("aria-selected", String(selected));
    for (const name of ROW_HIGHLIGHT_CLASSES) item.classList.toggle(name, selected);
    item.classList.toggle(ROW_IDLE_CLASS, !selected);
  };

  const highlight = (scrollToActive: boolean): void => {
    if (highlightedIndex >= 0 && highlightedIndex < optionElements.length) {
      const prev = optionElements[highlightedIndex];
      if (prev && highlightedIndex !== activeIndex) applyOptionSelection(prev, false);
    }
    const next = optionElements[activeIndex];
    if (next) {
      applyOptionSelection(next, true);
      if (scrollToActive) next.scrollIntoView({ block: "nearest" });
    }
    highlightedIndex = next ? activeIndex : -1;
  };

  /** Match Desktop: span the Composer and sit just above it (reads batched before writes). */
  const position = (trigger: ActiveTrigger): void => {
    const anchor = options.anchorForEditor(trigger.editor) ?? trigger.editor;
    const rect = anchor.getBoundingClientRect();
    const viewportWidth = view.innerWidth;
    const viewportHeight = view.innerHeight;
    const width = Math.min(rect.width, viewportWidth - VIEWPORT_MARGIN * 2);
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.left, viewportWidth - width - VIEWPORT_MARGIN),
    );
    const nextWidth = `${width}px`;
    const widthChanged = menu.style.width !== nextWidth;
    const measuredHeight = widthChanged ? null : menu.getBoundingClientRect().height;
    if (widthChanged) menu.style.width = nextWidth;
    menu.style.left = `${left}px`;
    const height = measuredHeight ?? menu.getBoundingClientRect().height;
    const above = rect.top >= height + MENU_GAP + VIEWPORT_MARGIN;
    menu.style.top = above
      ? `${rect.top - height - MENU_GAP}px`
      : `${Math.min(viewportHeight - height - VIEWPORT_MARGIN, rect.bottom + MENU_GAP)}px`;
  };

  /** Every section carries a quiet source tag, like Desktop's "Personal". */
  const sectionHeader = (title: string): HTMLElement => {
    const header = ownerDocument.createElement("div");
    header.className = `${HEADER_CLASS} flex items-center justify-between gap-2`;
    const label = ownerDocument.createElement("span");
    label.className = "min-w-0 truncate";
    label.textContent = title;
    const source = ownerDocument.createElement("span");
    source.className = "shrink-0 text-sm text-codex-description";
    source.setAttribute("data-codexhost-source", "");
    source.textContent = SOURCE_TAG;
    header.append(label, source);
    return header;
  };

  const rowContent = (
    leading: Element | null,
    labelText: string,
    detailText: string,
  ): HTMLElement => {
    const content = ownerDocument.createElement("div");
    content.className = ROW_CONTENT_CLASS;
    if (leading) {
      leading.classList.add("icon-xs", "shrink-0");
      content.append(leading);
    }
    const label = ownerDocument.createElement("span");
    label.className = "min-w-0 shrink truncate";
    label.textContent = labelText;
    content.append(label);
    if (detailText) {
      const detail = ownerDocument.createElement("span");
      detail.className = "flex-1 truncate text-codex-description";
      detail.textContent = detailText;
      content.append(detail);
    }
    return content;
  };

  const optionRow = (entry: MenuEntry, content: HTMLElement): HTMLElement => {
    const index = entries.length;
    entries.push(entry);
    const item = ownerDocument.createElement("div");
    item.setAttribute("role", "option");
    item.className = ROW_CLASS;
    item.append(content);
    item.addEventListener("pointermove", () => {
      if (activeIndex === index) return;
      activeIndex = index;
      highlight(false);
    });
    // Keep editor focus and selection while choosing with the pointer.
    item.addEventListener("mousedown", (event) => event.preventDefault());
    item.addEventListener("click", () => void choose(entry));
    optionElements.push(item);
    return item;
  };

  const roleRowContent = (role: RendererDelegationRoleTarget, avatarUrl: string): HTMLElement => {
    const content = ownerDocument.createElement("div");
    content.className = ROW_CONTENT_CLASS;
    content.setAttribute("data-role-slug", role.slug);
    const avatar = createRoleMentionAvatar(ownerDocument, avatarUrl);
    avatar.classList.add("shrink-0");
    content.append(avatar);

    const label = ownerDocument.createElement("span");
    label.className = "min-w-0 shrink truncate";
    label.style.flex = "0 1 auto";
    label.textContent = role.name;
    content.append(label);

    const description = role.description.trim();
    if (description) {
      const detail = ownerDocument.createElement("span");
      detail.className = "min-w-0 truncate text-codex-description";
      detail.setAttribute("data-role-description", "");
      Object.assign(detail.style, {
        flex: "1 1 0%",
        textAlign: "right",
        paddingInlineStart: "8px",
      } satisfies Partial<CSSStyleDeclaration>);
      detail.textContent = description;
      content.append(detail);
    }

    const harnessLabel = role.harnessLabel.trim();
    if (harnessLabel) {
      const harness = ownerDocument.createElement("span");
      harness.className = "shrink-0 truncate text-codex-description";
      harness.setAttribute("data-role-harness", "");
      Object.assign(harness.style, {
        maxWidth: "35%",
        marginInlineStart: description ? "6px" : "auto",
      } satisfies Partial<CSSStyleDeclaration>);
      harness.textContent = harnessLabel;
      content.append(harness);
    }

    content.title = [
      role.name,
      ...(description ? [`— ${description}`] : []),
      ...(harnessLabel ? [`(${harnessLabel})`] : []),
    ].join(" ");
    return content;
  };

  const drillArrowButton = (label: string, onDrill: () => void): HTMLButtonElement => {
    const button = ownerDocument.createElement("button");
    button.type = "button";
    button.tabIndex = -1;
    button.setAttribute("data-codexhost-drill", "true");
    button.setAttribute("aria-label", label);
    button.title = label;
    button.className =
      "shrink-0 rounded px-1.5 py-0.5 text-xs text-codex-description hover:bg-primary-ghost-hover";
    button.textContent = "→";
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onDrill();
    });
    return button;
  };

  const breadcrumbBar = (
    crumbs: readonly { readonly label: string; readonly onClick?: () => void }[],
  ): HTMLElement => {
    const bar = ownerDocument.createElement("div");
    bar.className = `${HEADER_CLASS} flex items-center gap-1 border-b border-default pb-1.5 mb-1`;
    bar.setAttribute("data-codexhost-breadcrumb", "true");
    crumbs.forEach((crumb, index) => {
      if (index > 0) {
        const sep = ownerDocument.createElement("span");
        sep.className = "text-codex-description opacity-60";
        sep.textContent = "/";
        bar.append(sep);
      }
      if (crumb.onClick) {
        const button = ownerDocument.createElement("button");
        button.type = "button";
        button.tabIndex = -1;
        button.setAttribute("data-codexhost-crumb", String(index));
        button.className = "min-w-0 truncate hover:underline text-codex-description";
        button.textContent = index === 0 ? `← ${crumb.label}` : crumb.label;
        button.addEventListener("mousedown", (event) => event.preventDefault());
        button.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          crumb.onClick?.();
        });
        bar.append(button);
      } else {
        const current = ownerDocument.createElement("span");
        current.className = "min-w-0 truncate font-medium text-default";
        current.textContent = crumb.label;
        bar.append(current);
      }
    });
    return bar;
  };

  const renderDrilled = (
    trigger: ActiveTrigger,
    locale: RendererSettingsLocale,
    state: RendererDrillState,
    prevActiveIndex: number,
  ): void => {
    const rows: HTMLElement[] = [];
    entries = [];
    optionElements = [];
    const needle = trigger.query.trim().toLowerCase();
    const defaultLabelText =
      locale === "zh-CN" ? "默认" : locale === "es" ? "Predeterminado" : "Default";
    const selectThinkingText =
      locale === "zh-CN"
        ? "选择思考强度"
        : locale === "es"
          ? "Elegir nivel de razonamiento"
          : "Select thinking";

    if (state.kind === "model") {
      rows.push(
        breadcrumbBar([
          {
            label: agentsTitle(locale),
            onClick: () => stepBackDrill(),
          },
          { label: state.target.label },
        ]),
      );
      const defaultModelTitle =
        locale === "zh-CN"
          ? `${state.target.label}（默认模型）`
          : locale === "es"
            ? `${state.target.label} (modelo predeterminado)`
            : `${state.target.label} (default model)`;
      const defaultModelDesc =
        locale === "zh-CN"
          ? "使用委派默认或原生默认"
          : locale === "es"
            ? "Usar la delegación o el valor predeterminado nativo"
            : "Use delegation or native default";
      if (
        needle === "" ||
        `${defaultModelTitle} ${defaultModelDesc} default`.toLowerCase().includes(needle)
      ) {
        rows.push(
          optionRow(
            { kind: "agent", target: state.target, drillable: false },
            rowContent(
              createRendererAgentIcon(state.target.agent, 16, ownerDocument, state.target.plugin),
              defaultModelTitle,
              defaultModelDesc,
            ),
          ),
        );
      }
      const catalog = drillCatalogs.get(drillCatalogKey(state.scopeKey, state.target.agent));
      if (!catalog || catalog.status === "loading") {
        const hint = ownerDocument.createElement("div");
        hint.className = `${ROW_CLASS} opacity-50`;
        hint.setAttribute("aria-disabled", "true");
        hint.setAttribute("data-codexhost-models-loading", "true");
        hint.append(
          rowContent(
            null,
            locale === "zh-CN"
              ? "正在加载模型目录…"
              : locale === "es"
                ? "Cargando catálogo de modelos…"
                : "Loading model catalog…",
            "",
          ),
        );
        rows.push(hint);
      } else if (catalog.status === "error") {
        rows.push(
          optionRow(
            { kind: "retryModels", target: state.target, scopeKey: state.scopeKey },
            rowContent(
              null,
              locale === "zh-CN"
                ? "重试加载模型目录"
                : locale === "es"
                  ? "Volver a cargar los modelos"
                  : "Retry model catalog",
              catalog.message,
            ),
          ),
        );
      } else if (catalog.models.length === 0) {
        if (needle === "") {
          const hint = ownerDocument.createElement("div");
          hint.className = `${ROW_CLASS} opacity-50`;
          hint.setAttribute("aria-disabled", "true");
          hint.append(
            rowContent(
              null,
              locale === "zh-CN"
                ? "未广播可选模型"
                : locale === "es"
                  ? "No se anunciaron modelos seleccionables"
                  : "No selectable models advertised",
              "",
            ),
          );
          rows.push(hint);
        }
      } else {
        for (const model of catalog.models) {
          if (
            needle !== "" &&
            !`${model.label} ${model.ref} ${model.baseId}`.toLowerCase().includes(needle)
          ) {
            continue;
          }
          const canDrillThinking = model.thinkingOptions.length > 0;
          const detailParts: string[] = [];
          if (model.isDefault) detailParts.push(defaultLabelText);
          if (model.ref !== model.label) detailParts.push(model.ref);
          const content = rowContent(
            createRendererAgentIcon(state.target.agent, 16, ownerDocument, state.target.plugin),
            model.label,
            detailParts.join(" · "),
          );
          content.setAttribute("data-model-ref", model.ref);
          if (canDrillThinking) {
            content.append(
              drillArrowButton(selectThinkingText, () => {
                drillIntoThinking(state.target, state.scopeKey, model);
              }),
            );
          }
          rows.push(
            optionRow(
              { kind: "model", target: state.target, model, drillable: canDrillThinking },
              content,
            ),
          );
        }
      }
    } else {
      rows.push(
        breadcrumbBar([
          {
            label: agentsTitle(locale),
            onClick: () => exitAllDrill(),
          },
          {
            label: state.target.label,
            onClick: () => stepBackDrill(),
          },
          { label: state.model.label },
        ]),
      );
      const defaultThinkingTitle =
        locale === "zh-CN"
          ? "默认思考强度"
          : locale === "es"
            ? "Razonamiento predeterminado"
            : "Default thinking";
      const defaultThinkingDesc =
        locale === "zh-CN"
          ? "使用模型默认档位"
          : locale === "es"
            ? "Usar el predeterminado del modelo"
            : "Use model default";
      if (
        needle === "" ||
        `${defaultThinkingTitle} ${defaultThinkingDesc} default`.toLowerCase().includes(needle)
      ) {
        rows.push(
          optionRow(
            { kind: "model", target: state.target, model: state.model, drillable: false },
            rowContent(
              createRendererAgentIcon(state.target.agent, 16, ownerDocument, state.target.plugin),
              defaultThinkingTitle,
              defaultThinkingDesc,
            ),
          ),
        );
      }
      for (const option of state.model.thinkingOptions) {
        if (needle !== "" && !`${option.label} ${option.id}`.toLowerCase().includes(needle)) {
          continue;
        }
        const detailParts: string[] = [];
        if (option.isDefault) detailParts.push(defaultLabelText);
        if (option.id !== option.label) detailParts.push(option.id);
        const content = rowContent(
          createRendererAgentIcon(state.target.agent, 16, ownerDocument, state.target.plugin),
          option.label,
          detailParts.join(" · "),
        );
        content.setAttribute("data-thinking-id", option.id);
        rows.push(
          optionRow(
            { kind: "thinking", target: state.target, model: state.model, thinking: option },
            content,
          ),
        );
      }
    }

    rowsRendered = rows.length;
    activeIndex = Math.min(activeIndex, Math.max(0, entries.length - 1));
    for (let index = 0; index < optionElements.length; index += 1) {
      const item = optionElements[index];
      if (item) applyOptionSelection(item, index === activeIndex);
    }
    highlightedIndex = optionElements[activeIndex] ? activeIndex : -1;

    const anchor = options.anchorForEditor(trigger.editor) ?? trigger.editor;
    const rect = anchor.getBoundingClientRect();
    const viewportWidth = view.innerWidth;
    const viewportHeight = view.innerHeight;
    const width = Math.min(rect.width, viewportWidth - VIEWPORT_MARGIN * 2);
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.left, viewportWidth - width - VIEWPORT_MARGIN),
    );

    list.replaceChildren(...rows);
    menu.style.width = `${width}px`;
    menu.style.left = `${left}px`;
    setMenuOpen(true);

    const height = menu.getBoundingClientRect().height;
    const above = rect.top >= height + MENU_GAP + VIEWPORT_MARGIN;
    menu.style.top = above
      ? `${rect.top - height - MENU_GAP}px`
      : `${Math.min(viewportHeight - height - VIEWPORT_MARGIN, rect.bottom + MENU_GAP)}px`;
    if (activeIndex !== prevActiveIndex) {
      optionElements[activeIndex]?.scrollIntoView({ block: "nearest" });
    }
  };
  const render = (
    trigger: ActiveTrigger,
    locale: RendererSettingsLocale,
    roles: readonly { role: RendererDelegationRoleTarget; avatarUrl: string }[],
    commands: {
      source: RendererDelegationCommandSource;
      matches: readonly { command: HarnessCommandDescriptor; reason: string | null }[];
    } | null,
    targets: readonly RendererDelegationTarget[],
    skills: {
      source: RendererDelegationSkillSource;
      matches: readonly LibrarySkill[];
    } | null,
    prevActiveIndex: number,
  ): void => {
    const rows: HTMLElement[] = [];
    entries = [];
    optionElements = [];
    if (roles.length > 0) {
      rows.push(sectionHeader(rolesTitle(locale)));
      for (const { role, avatarUrl } of roles) {
        rows.push(optionRow({ kind: "role", role }, roleRowContent(role, avatarUrl)));
      }
    }
    if (targets.length > 0) {
      rows.push(sectionHeader(agentsTitle(locale)));
      const canInspect = options.inspectTarget !== undefined;
      const selectModelText =
        locale === "zh-CN" ? "选择模型" : locale === "es" ? "Seleccionar modelo" : "Select model";
      for (const target of targets) {
        const content = rowContent(
          createRendererAgentIcon(target.agent, 16, ownerDocument, target.plugin),
          target.label,
          "",
        );
        if (canInspect) {
          content.append(
            drillArrowButton(selectModelText, () => {
              drillIntoAgent(target);
            }),
          );
        }
        rows.push(optionRow({ kind: "agent", target, drillable: canInspect }, content));
      }
    }
    if (commands) {
      if (commands.matches.length) {
        rows.push(sectionHeader(commandsTitle(locale)));
        for (const { command, reason } of commands.matches) {
          const presentation = rendererHarnessCommandPresentation(command, locale);
          const content = rowContent(
            createHarnessCommandIcon(ownerDocument),
            harnessCommandDisplayName(presentation.label),
            reason ?? presentation.description,
          );
          content.setAttribute("data-command-id", command.id);
          if (reason === null) {
            rows.push(optionRow({ kind: "command", command, source: commands.source }, content));
          } else {
            const disabled = ownerDocument.createElement("div");
            disabled.setAttribute("aria-disabled", "true");
            disabled.className = `${ROW_CLASS} opacity-50`;
            disabled.append(content);
            rows.push(disabled);
          }
        }
      }
    }
    const notice = commands?.source.pendingNotice;
    if (notice && (rows.length > 0 || trigger.query === "")) {
      if (!rows.some((row) => row.querySelector("[data-command-id]"))) {
        rows.push(sectionHeader(commandsTitle(locale)));
      }
      const hint = ownerDocument.createElement("div");
      hint.setAttribute("data-codexhost-command-notice", "");
      hint.className = "px-row-x py-1.5 text-sm text-codex-description";
      hint.textContent = notice;
      rows.push(hint);
    }
    if (skills) {
      rows.push(sectionHeader(skillsTitle(locale)));
      const { source: skillSource, matches } = skills;
      for (const skill of matches) {
        const scope =
          locale === "zh-CN"
            ? skill.scope === "project"
              ? "项目"
              : "全局"
            : locale === "es"
              ? skill.scope === "project"
                ? "Proyecto"
                : "Global"
              : skill.scope === "project"
                ? "Project"
                : "Global";
        const detail = `${scope} · ${skill.source} · ${skill.path}${skill.description ? ` — ${skill.description}` : ""}`;
        const content = rowContent(createSkillIcon(ownerDocument), skill.name, detail);
        content.setAttribute("data-skill-path", skill.path);
        content.title = detail;
        rows.push(optionRow({ kind: "librarySkill", skill }, content));
      }
      const hint = (label: string, detail = ""): void => {
        const row = ownerDocument.createElement("div");
        row.className = `${ROW_CLASS} opacity-50`;
        row.setAttribute("aria-disabled", "true");
        row.title = detail;
        row.append(rowContent(null, label, detail));
        rows.push(row);
      };
      if (skillSource.error) {
        rows.push(
          optionRow(
            { kind: "retrySkills", retry: skillSource.retry },
            rowContent(
              null,
              locale === "zh-CN"
                ? "重试 Skill 库"
                : locale === "es"
                  ? "Reintentar biblioteca de Skills"
                  : "Retry Skill Library",
              skillSource.error,
            ),
          ),
        );
      } else if (skillSource.notice) hint(skillSource.notice);
      else if (!matches.length)
        hint(
          locale === "zh-CN"
            ? "未找到 Skill"
            : locale === "es"
              ? "No se encontraron Skills"
              : "No Skills found",
        );
      if (skillSource.warning)
        hint(
          locale === "zh-CN"
            ? "部分 Skill 无法读取"
            : locale === "es"
              ? "No se pudieron leer algunas Skills"
              : "Some Skills could not be read",
          skillSource.warning,
        );
    }
    rowsRendered = rows.length;
    activeIndex = Math.min(activeIndex, Math.max(0, entries.length - 1));
    for (let index = 0; index < optionElements.length; index += 1) {
      const item = optionElements[index];
      if (item) applyOptionSelection(item, index === activeIndex);
    }
    highlightedIndex = optionElements[activeIndex] ? activeIndex : -1;

    // Batch layout reads before DOM/style writes to avoid layout thrashing.
    const anchor = options.anchorForEditor(trigger.editor) ?? trigger.editor;
    const rect = anchor.getBoundingClientRect();
    const viewportWidth = view.innerWidth;
    const viewportHeight = view.innerHeight;
    const width = Math.min(rect.width, viewportWidth - VIEWPORT_MARGIN * 2);
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.left, viewportWidth - width - VIEWPORT_MARGIN),
    );

    list.replaceChildren(...rows);
    menu.style.width = `${width}px`;
    menu.style.left = `${left}px`;
    setMenuOpen(true);

    const height = menu.getBoundingClientRect().height;
    const above = rect.top >= height + MENU_GAP + VIEWPORT_MARGIN;
    menu.style.top = above
      ? `${rect.top - height - MENU_GAP}px`
      : `${Math.min(viewportHeight - height - VIEWPORT_MARGIN, rect.bottom + MENU_GAP)}px`;
    if (activeIndex !== prevActiveIndex) {
      optionElements[activeIndex]?.scrollIntoView({ block: "nearest" });
    }
  };

  const readTrigger = (): ActiveTrigger | null => {
    const selection = ownerDocument.getSelection();
    if (!selection?.isCollapsed || selection.rangeCount === 0) return null;
    const node = selection.anchorNode;
    if (!node || node.nodeType !== node.TEXT_NODE) return null;
    const text = node as Text;
    if (!text.data.includes("#") && !text.data.includes("\uFF03")) return null;
    const editor = node.parentElement?.closest<HTMLElement>('[contenteditable="true"]');
    if (!editor || !options.isComposerEditor(editor)) return null;
    // Rich-text inline code and code blocks keep `#` as text.
    if (node.parentElement?.closest("code, pre")) return null;
    const beforeCaret = text.data.slice(0, selection.anchorOffset);
    // Keep `#123` ignored at the root menu, but allow digit-leading model/thinking
    // filter queries (e.g. `#5` for GPT-5 / Opus 5.5) while drilled on the same token.
    const foundDrilled =
      drillState !== null && openedFor !== null && openedFor.node === text
        ? findDelegationTrigger(beforeCaret, { allowLeadingDigit: true })
        : null;
    const found =
      foundDrilled !== null && foundDrilled.start === openedFor?.start
        ? foundDrilled
        : findDelegationTrigger(beforeCaret);
    if (!found) return null;
    return {
      editor,
      node: text,
      start: found.start,
      end: selection.anchorOffset,
      query: found.query,
      char: text.data.charAt(found.start),
    };
  };

  const refresh = (): void => {
    if (inserting || composing) return;
    const trigger = readTrigger();
    if (!trigger) {
      openedFor = null;
      close();
      return;
    }
    // Notify once per `#` token so a data refresh cannot re-trigger itself.
    if (openedFor?.node !== trigger.node || openedFor.start !== trigger.start) {
      openedFor = { node: trigger.node, start: trigger.start };
      drillState = null;
      options.onOpen?.(trigger.editor);
    }
    const allTargets = options.readTargets(trigger.editor);
    lastTargets = allTargets;
    const allRoles = (options.readRoles?.(trigger.editor) ?? []).map((role) => ({
      role,
      avatarUrl: resolveRoleMentionAvatarUrl(role, view),
    }));
    syncChipStylesFor(allTargets, allRoles);

    if (drillState !== null) {
      const currentScopeKey = options.readTargetScopeKey?.(trigger.editor) ?? "local";
      const stillAvailable =
        currentScopeKey === drillState.scopeKey &&
        allTargets.some((item) => item.agent === drillState?.target.agent);
      if (!stillAvailable) {
        drillState = null;
      } else {
        const locale = options.readLocale();
        const catalog = drillCatalogs.get(
          drillCatalogKey(drillState.scopeKey, drillState.target.agent),
        );
        const catalogKey =
          !catalog || catalog.status === "loading"
            ? "loading"
            : catalog.status === "error"
              ? `error\x1f${catalog.message}`
              : `ready\x1f${catalog.models.map((m) => `${m.ref}\x1f${m.label}\x1f${m.isDefault}`).join("\x1e")}`;
        const drillRenderKey = [
          "drill",
          locale,
          drillState.kind,
          drillState.scopeKey,
          drillState.target.agent,
          drillState.kind === "thinking" ? drillState.model.ref : "",
          trigger.query,
          catalogKey,
        ].join("\x1d");
        const sameQuery =
          active !== null &&
          active.query === trigger.query &&
          active.node === trigger.node &&
          active.start === trigger.start &&
          active.editor === trigger.editor;
        active = trigger;
        if (sameQuery && isMenuOpen() && lastRenderKey === drillRenderKey) return;
        const prevActiveIndex = isMenuOpen() ? activeIndex : 0;
        if (!sameQuery) activeIndex = 0;
        lastRenderKey = drillRenderKey;
        renderDrilled(trigger, locale, drillState, prevActiveIndex);
        if (rowsRendered === 0) close();
        return;
      }
    }
    const roleAvatarBySlug = new Map(
      allRoles.map(({ role, avatarUrl }) => [role.slug, avatarUrl] as const),
    );
    const roles = filterDelegationRoles(
      allRoles.map(({ role }) => role),
      trigger.query,
    ).map((role) => ({ role, avatarUrl: roleAvatarBySlug.get(role.slug) ?? "" }));
    const targets = filterDelegationTargets(allTargets, trigger.query);
    const source = options.readCommands(trigger.editor);
    const commandMatches = source
      ? filterDelegationCommands(source.commands, trigger.query).map((command) => ({
          command,
          reason: source.disabledReason(command),
        }))
      : [];
    const skills = options.readSkills?.(trigger.editor) ?? null;
    const skillMatches = skills ? filterDelegationSkills(skills.skills, trigger.query) : [];
    const showsNotice = Boolean(source?.pendingNotice) && trigger.query === "";
    if (
      roles.length === 0 &&
      targets.length === 0 &&
      commandMatches.length === 0 &&
      !showsNotice &&
      !skills
    ) {
      close();
      return;
    }
    const locale = options.readLocale();
    const renderKey = [
      locale,
      roles
        .map(
          ({ role, avatarUrl }) =>
            `${role.slug}\x1f${role.name}\x1f${role.description}\x1f${role.harnessLabel}\x1f${avatarUrl}`,
        )
        .join("\x1e"),
      targets
        .map(
          ({ agent, label, plugin }) =>
            `${agent}\x1f${label}\x1f${plugin?.icon ?? ""}\x1f${plugin?.iconStyle ?? ""}`,
        )
        .join("\x1e"),
      source
        ? `${source.pendingNotice ?? ""}\x1f${commandMatches
            .map(
              ({ command, reason }) =>
                `${command.id}\x1f${command.label}\x1f${command.description ?? ""}\x1f${reason ?? ""}`,
            )
            .join("\x1e")}`
        : "",
      skills
        ? `${skills.error ?? ""}\x1f${skills.notice ?? ""}\x1f${skills.warning ?? ""}\x1f${skillMatches
            .map(
              (skill) =>
                `${skill.path}\x1f${skill.name}\x1f${skill.scope}\x1f${skill.source}\x1f${skill.description ?? ""}`,
            )
            .join("\x1e")}`
        : "",
    ].join("\x1d");
    const sameQuery =
      active !== null &&
      active.query === trigger.query &&
      active.node === trigger.node &&
      active.start === trigger.start &&
      active.editor === trigger.editor;
    active = trigger;
    if (sameQuery && isMenuOpen() && lastRenderKey === renderKey) return;
    const prevActiveIndex = isMenuOpen() ? activeIndex : 0;
    if (!sameQuery) activeIndex = 0;
    lastRenderKey = renderKey;
    render(
      trigger,
      locale,
      roles,
      source ? { source, matches: commandMatches } : null,
      targets,
      skills ? { source: skills, matches: skillMatches } : null,
      prevActiveIndex,
    );
    // Keep a menu of only disabled rows open so their explanation stays visible.
    if (rowsRendered === 0) close();
  };

  const cancelScheduledRefresh = (): void => {
    if (refreshFrame !== null) {
      view.cancelAnimationFrame(refreshFrame);
      refreshFrame = null;
    }
    refreshPending = false;
  };

  const flushScheduledRefresh = (): void => {
    cancelScheduledRefresh();
    refresh();
  };

  const scheduleRefresh = (leading: boolean): void => {
    if (leading && refreshFrame === null) {
      refresh();
      refreshFrame = view.requestAnimationFrame(() => {
        refreshFrame = null;
        if (!refreshPending) return;
        refreshPending = false;
        refresh();
      });
      return;
    }
    refreshPending = true;
    if (refreshFrame !== null) return;
    refreshFrame = view.requestAnimationFrame(() => {
      refreshFrame = null;
      if (!refreshPending) return;
      refreshPending = false;
      refresh();
    });
  };

  const waitForSelectionSync = (): Promise<void> =>
    new Promise((resolve) => view.setTimeout(resolve, 0));

  const selectTriggerText = async (trigger: ActiveTrigger): Promise<boolean> => {
    const selection = ownerDocument.getSelection();
    if (!selection) return false;
    const range = ownerDocument.createRange();
    range.setStart(trigger.node, trigger.start);
    range.setEnd(trigger.node, trigger.end);
    trigger.editor.focus({ preventScroll: true });
    selection.removeAllRanges();
    selection.addRange(range);
    // ProseMirror adopts DOM selection changes asynchronously.
    await waitForSelectionSync();
    return true;
  };

  const insertRole = async (
    trigger: ActiveTrigger,
    range: NativeTextRange,
    role: RendererDelegationRoleTarget,
  ): Promise<void> => {
    let path: string;
    try {
      path = roleDelegationMentionPath(role.slug);
    } catch {
      return;
    }
    const chipLabel = sanitizeRoleMentionLabel(role.name, role.slug);
    if (
      insertNativeAgentMention(trigger.editor, range, {
        name: chipLabel,
        displayName: chipLabel,
        path,
      })
    ) {
      return;
    }
    if (!(await selectTriggerText(trigger))) return;
    const carrier = `${formatDelegationMentionLink({ roleSlug: role.slug, label: role.name })} `;
    const pasted = dispatchPlainTextPaste(trigger.editor, carrier);
    if (!pasted) ownerDocument.execCommand("insertText", false, carrier);
  };

  const clearTriggerQueryForDrill = (trigger: ActiveTrigger): void => {
    if (trigger.query.length === 0 || !trigger.node.isConnected) return;
    const queryRange: NativeTextRange = {
      node: trigger.node,
      start: trigger.start + 1,
      end: trigger.end,
      expected: trigger.query,
    };
    inserting = true;
    try {
      if (!deleteNativeRange(trigger.editor, queryRange)) {
        trigger.node.deleteData(trigger.start + 1, trigger.end - trigger.start - 1);
        const selection = ownerDocument.getSelection();
        if (selection) {
          const caret = ownerDocument.createRange();
          caret.setStart(trigger.node, trigger.start + 1);
          caret.collapse(true);
          selection.removeAllRanges();
          selection.addRange(caret);
        }
      }
      const next = readTrigger();
      if (next) {
        openedFor = { node: next.node, start: next.start };
      }
    } finally {
      inserting = false;
    }
  };

  const drillIntoAgent = (target: RendererDelegationTarget): void => {
    const trigger = active;
    if (!trigger || !options.inspectTarget) return;
    const scopeKey = options.readTargetScopeKey?.(trigger.editor) ?? "local";
    drillState = { kind: "model", target, scopeKey };
    activeIndex = 0;
    lastRenderKey = null;
    ensureDrillCatalog(trigger.editor, target, scopeKey, false);
    clearTriggerQueryForDrill(trigger);
    refresh();
  };

  const drillIntoThinking = (
    target: RendererDelegationTarget,
    scopeKey: string,
    model: RendererDelegationDrillModel,
  ): void => {
    const trigger = active;
    if (!trigger || model.thinkingOptions.length === 0) return;
    drillState = { kind: "thinking", target, scopeKey, model };
    activeIndex = 0;
    lastRenderKey = null;
    clearTriggerQueryForDrill(trigger);
    refresh();
  };

  const stepBackDrill = (): void => {
    const trigger = active;
    if (!trigger || !drillState) return;
    if (drillState.kind === "thinking") {
      drillState = { kind: "model", target: drillState.target, scopeKey: drillState.scopeKey };
    } else {
      drillState = null;
    }
    activeIndex = 0;
    lastRenderKey = null;
    clearTriggerQueryForDrill(trigger);
    refresh();
  };

  const exitAllDrill = (): void => {
    const trigger = active;
    if (!trigger || !drillState) return;
    drillState = null;
    activeIndex = 0;
    lastRenderKey = null;
    clearTriggerQueryForDrill(trigger);
    refresh();
  };

  const isDrillableEntry = (entry: MenuEntry | undefined): boolean =>
    entry !== undefined &&
    ((entry.kind === "agent" && entry.drillable === true) ||
      (entry.kind === "model" && entry.drillable === true));

  const drillEntry = (entry: MenuEntry): boolean => {
    if (entry.kind === "agent" && entry.drillable === true) {
      drillIntoAgent(entry.target);
      return true;
    }
    if (entry.kind === "model" && entry.drillable === true && drillState) {
      drillIntoThinking(entry.target, drillState.scopeKey, entry.model);
      return true;
    }
    return false;
  };

  const insertAgent = async (
    trigger: ActiveTrigger,
    range: NativeTextRange,
    target: RendererDelegationTarget,
    selection?: {
      readonly model?: RendererDelegationDrillModel;
      readonly thinking?: RendererDelegationDrillThinking;
    },
  ): Promise<void> => {
    const pathOptions = {
      ...(selection?.model ? { model: selection.model.ref } : {}),
      ...(selection?.thinking ? { thinking: selection.thinking.id } : {}),
    };
    const path = delegationMentionPath(target.agent, pathOptions);
    const labelParts = [target.label];
    if (selection?.model) labelParts.push(selection.model.label);
    if (selection?.thinking) labelParts.push(selection.thinking.label);
    const chipLabel = labelParts.join(" · ");
    // Preferred: Desktop's own controller inserts an inline agent mention
    // exactly like its `@` menu, independent of the plain-text editor setting.
    if (
      insertNativeAgentMention(trigger.editor, range, {
        name: chipLabel,
        displayName: chipLabel,
        path,
      })
    ) {
      return;
    }
    if (!(await selectTriggerText(trigger))) return;
    const carrier = `${formatDelegationMentionLink({
      harnessId: target.agent,
      ...pathOptions,
      label: chipLabel,
    })} `;
    const pasted = dispatchPlainTextPaste(trigger.editor, carrier);
    if (!pasted) ownerDocument.execCommand("insertText", false, carrier);
  };

  const runCommand = async (
    trigger: ActiveTrigger,
    range: NativeTextRange,
    entry: Extract<MenuEntry, { kind: "command" }>,
  ): Promise<void> => {
    const { command, source } = entry;
    // Commands taking text become a chip in place of `#query`: literal
    // `/command` text would open Desktop's own `/` menu. The Host restores the
    // chip to a leading `/command arguments` on submit.
    if (!rendererHarnessCommandExecutesDirectly(command)) {
      let path: string | null = null;
      try {
        path = harnessCommandMentionPath(command.invocation);
      } catch {
        path = null;
      }
      if (
        path &&
        insertNativeAgentMention(trigger.editor, range, {
          name: command.invocation,
          displayName: command.invocation,
          path,
        })
      ) {
        return;
      }
    }
    // Direct commands (and the no-controller fallback) use the ⌘ button path.
    if (!deleteNativeRange(trigger.editor, range)) {
      if (!(await selectTriggerText(trigger))) return;
      ownerDocument.execCommand("delete");
    }
    source.select(command);
  };

  const choose = async (entry: MenuEntry): Promise<void> => {
    if (entry.kind === "retrySkills") {
      entry.retry();
      return;
    }
    if (entry.kind === "retryModels") {
      if (active) {
        ensureDrillCatalog(active.editor, entry.target, entry.scopeKey, true);
        lastRenderKey = null;
        refresh();
      }
      return;
    }
    const trigger = active;
    if (entry.kind === "librarySkill" && trigger && !options.readSkills?.(trigger.editor)) return;
    close();
    if (!trigger || !trigger.node.isConnected) return;
    const expected = `${trigger.char}${trigger.query}`;
    if (trigger.node.data.slice(trigger.start, trigger.end) !== expected) return;
    const range = { node: trigger.node, start: trigger.start, end: trigger.end, expected };
    inserting = true;
    try {
      if (entry.kind === "role") await insertRole(trigger, range, entry.role);
      else if (entry.kind === "agent") await insertAgent(trigger, range, entry.target);
      else if (entry.kind === "model") {
        await insertAgent(trigger, range, entry.target, { model: entry.model });
      } else if (entry.kind === "thinking") {
        await insertAgent(trigger, range, entry.target, {
          model: entry.model,
          thinking: entry.thinking,
        });
      } else if (entry.kind === "librarySkill") {
        const mention = skillMention(entry.skill);
        if (!insertNativeAgentMention(trigger.editor, range, mention)) {
          if (!(await selectTriggerText(trigger))) return;
          const carrier = `[@${mention.name}](${mention.path}) `;
          if (!dispatchPlainTextPaste(trigger.editor, carrier))
            ownerDocument.execCommand("insertText", false, carrier);
        }
      } else await runCommand(trigger, range, entry);
    } finally {
      inserting = false;
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    if (
      refreshPending &&
      (event.key === "ArrowDown" ||
        event.key === "ArrowUp" ||
        event.key === "ArrowRight" ||
        event.key === "ArrowLeft" ||
        event.key === "Enter" ||
        event.key === "Tab" ||
        event.key === "Escape")
    ) {
      flushScheduledRefresh();
    }
    if (!isMenuOpen() || !active) return;
    // With nothing selectable, Escape, Shift+Tab, and ArrowLeft (when drilled) still belong to the menu.
    if (
      entries.length === 0 &&
      event.key !== "Escape" &&
      !(event.key === "Tab" && event.shiftKey) &&
      !(event.key === "ArrowLeft" && drillState !== null && active.query === "")
    ) {
      return;
    }
    const prevActiveIndex = activeIndex;
    let handled = true;
    if (event.key === "ArrowDown") activeIndex = (activeIndex + 1) % entries.length;
    else if (event.key === "ArrowUp") {
      activeIndex = (activeIndex - 1 + entries.length) % entries.length;
    } else if (event.key === "ArrowRight") {
      const entry = entries[activeIndex];
      if (!isDrillableEntry(entry) || !entry || !drillEntry(entry)) handled = false;
    } else if (event.key === "ArrowLeft") {
      if (drillState !== null && active.query === "") stepBackDrill();
      else handled = false;
    } else if (event.key === "Tab" && event.shiftKey) {
      // Shift+Tab dismisses the menu cleanly without picking or drilling (aligns with #1062 / Web UI).
      close();
    } else if (event.key === "Tab") {
      const entry = entries[activeIndex];
      if (entry) {
        if (!isDrillableEntry(entry) || !drillEntry(entry)) void choose(entry);
      }
    } else if (event.key === "Enter") {
      const entry = entries[activeIndex];
      if (entry) void choose(entry);
    } else if (event.key === "Escape") close();
    else handled = false;
    if (!handled) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (isMenuOpen()) highlight(activeIndex !== prevActiveIndex);
  };

  const onInput = (): void => {
    scheduleRefresh(true);
  };
  const onSelectionChange = (): void => {
    scheduleRefresh(false);
  };
  const onCompositionStart = (): void => {
    composing = true;
  };
  const onCompositionEnd = (): void => {
    composing = false;
    flushScheduledRefresh();
  };
  const onPointerDown = (event: PointerEvent): void => {
    if (isMenuOpen() && !menu.contains(event.target as Node)) close();
  };
  const onViewportChange = (): void => {
    if (active && isMenuOpen()) position(active);
  };

  // Window capture runs before the Composer submit handlers registered on the
  // document, so Enter picks a target instead of sending the prompt.
  view.addEventListener("keydown", onKeyDown, true);
  ownerDocument.addEventListener("input", onInput, true);
  ownerDocument.addEventListener("selectionchange", onSelectionChange);
  ownerDocument.addEventListener("compositionstart", onCompositionStart, true);
  ownerDocument.addEventListener("compositionend", onCompositionEnd, true);
  ownerDocument.addEventListener("pointerdown", onPointerDown, true);
  view.addEventListener("resize", onViewportChange);
  view.addEventListener("scroll", onViewportChange, true);

  const dispose = (): void => {
    drillEpoch += 1;
    drillCatalogs.clear();
    cancelScheduledRefresh();
    view.removeEventListener("keydown", onKeyDown, true);
    ownerDocument.removeEventListener("input", onInput, true);
    ownerDocument.removeEventListener("selectionchange", onSelectionChange);
    ownerDocument.removeEventListener("compositionstart", onCompositionStart, true);
    ownerDocument.removeEventListener("compositionend", onCompositionEnd, true);
    ownerDocument.removeEventListener("pointerdown", onPointerDown, true);
    view.removeEventListener("resize", onViewportChange);
    view.removeEventListener("scroll", onViewportChange, true);
    options.onClose?.();
    menu.remove();
    ownerDocument.querySelector(`style[${STYLE_ATTRIBUTE}]`)?.remove();
  };

  const openFor = (editor: HTMLElement): void => {
    editor.focus({ preventScroll: true });
    const trigger = (previous: string): string => (previous && !/\s/u.test(previous) ? " #" : "#");
    if (insertNativeTextAtSelection(editor, trigger)) return;
    const selection = ownerDocument.getSelection();
    const node = selection?.anchorNode;
    const previous =
      node?.nodeType === node?.TEXT_NODE && selection && selection.anchorOffset > 0
        ? (node as Text).data.charAt(selection.anchorOffset - 1)
        : "";
    ownerDocument.execCommand("insertText", false, trigger(previous));
  };

  const syncStyles = (): void => {
    const allRoles = (options.readRoles?.() ?? []).map((role) => ({
      role,
      avatarUrl: resolveRoleMentionAvatarUrl(role, view),
    }));
    if (allRoles.length === 0 && lastTargets.length === 0) return;
    syncChipStylesFor(lastTargets, allRoles);
  };

  return {
    openFor,
    refresh: () => {
      if (openedFor) flushScheduledRefresh();
    },
    syncStyles,
    dispose,
  };
}

/** Returns true when the editor consumed the paste. */
function dispatchPlainTextPaste(editor: HTMLElement, text: string): boolean {
  const view = editor.ownerDocument.defaultView;
  if (!view?.DataTransfer || !view.ClipboardEvent) return false;
  const data = new view.DataTransfer();
  data.setData("text/plain", text);
  const event = new view.ClipboardEvent("paste", {
    bubbles: true,
    cancelable: true,
    clipboardData: data,
  });
  editor.dispatchEvent(event);
  return event.defaultPrevented;
}
