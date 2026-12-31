import {
  getSharedAgentGroupPreferenceStore,
  type AgentGroupPreferenceStore,
} from "./agent-group-preference.js";
import {
  isPickerAgentSelectable,
  isPickerGuidanceAvailability,
  type ComposerAgentPhase,
  type ExternalRendererAgent,
  type PickerAgentAvailability,
  type PickerGuidanceAvailability,
  type RendererAgent,
} from "./agent-selection-state.js";
import type { CodexAccountSummary, HarnessPluginDescriptor } from "@codexhost/shared-contracts";
import { createRendererAgentIcon, rendererAgentLabel } from "./renderer-agent-icon.js";
import { createRoleAvatarElement, type SidebarThreadRole } from "./renderer-sidebar-role-badge.js";
import { createSwapIcon } from "./renderer-handoff-view.js";
import {
  mountRendererModelSelectionNotice,
  type RendererModelSelectionNotice,
} from "./renderer-model-selection-notice.js";
import { requestConnectionsPageFocus } from "./settings/connections-page.js";
import { createRendererSettingsBrandGlyph, createRendererSettingsIcon } from "./settings/icons.js";
import {
  rendererSettingsMessages,
  resolveRendererSettingsLocale,
  type RendererSettingsLocale,
} from "./settings/localization.js";
import type { RendererAdapterStatus } from "./versioned-renderer-adapter.js";

// The picker's own strings (labels, tooltips, "Install ...") stay hardcoded
// English by longstanding convention in this file — only the newer
// Main/More grouping copy below is localized, since it mirrors text the
// user already sees (translated) on the Connections settings page.
function pickerGroupMessages(locale?: RendererSettingsLocale): Pick<
  ReturnType<typeof rendererSettingsMessages>,
  | "locale"
  | "pickerMoreAgentsLabel"
  | "pickerManageLink"
  | "connectionGoSignIn"
  | "connectionGoConfigure"
  | "connectionGoAuthorize"
> & {
  readonly ownershipErrorLabel: string;
  readonly handoffSectionLabel: string;
  readonly handoffHintLabel: string;
  readonly handoffSameLabel: (name: string) => string;
  readonly handoffTooltipSuffix: string;
} {
  const languages = typeof navigator !== "undefined" ? navigator.languages : [];
  const messages = rendererSettingsMessages(locale ?? resolveRendererSettingsLocale(languages));
  const isZh = messages.locale === "zh-CN";
  return {
    ...messages,
    ownershipErrorLabel: isZh
      ? "无法确认会话的 Agent；重新聚焦窗口以重试"
      : "Unable to determine the Thread Agent; refocus the window to retry",
    handoffSectionLabel: isZh ? "交接上下文到新会话" : "Hand off to new conversation",
    handoffHintLabel: isZh
      ? "原会话保留只读，交接后在新会话继续。"
      : "Original stays read-only; continues in a new conversation.",
    handoffSameLabel: (name) => (isZh ? `用 ${name} 新开交接会话` : `New ${name} handoff`),
    handoffTooltipSuffix: isZh ? " · 上下文交接" : " · Context handoff",
  };
}

// Opens the Connections settings page from the picker's "More Agents" group.
// The shell installs this handle globally (see settings/shell.ts) as
// `window.__codexhostSettingsShellV1`; it is a no-op before the settings
// surface has mounted. Read through a local structural type instead of
// augmenting the global `Window` interface, so this stays a no-op import
// away from the settings module.
interface MinimalSettingsShellHandle {
  openSettings(opener?: HTMLElement, pageId?: string): boolean;
}

function openSettingsPage(pageId: "connections", opener?: HTMLElement): void {
  const shell = (window as unknown as { __codexhostSettingsShellV1?: MinimalSettingsShellHandle })
    .__codexhostSettingsShellV1;
  shell?.openSettings(opener, pageId);
}

function openConnectionsSettings(opener?: HTMLElement): void {
  openSettingsPage("connections", opener);
}

type AgentAvailability = Partial<Record<ExternalRendererAgent, PickerAgentAvailability>>;

export const CONTROL_ATTRIBUTE = "data-codexhost-agent-control";
const AGENT_MENU_WIDTH = 224;

interface AgentOptionControl {
  row: HTMLElement;
  button: HTMLButtonElement;
  actionSlot: HTMLElement;
  check: HTMLElement;
  swap: HTMLElement;
  // Shared action slot: renders as an Install ("+") action when the Agent is
  // not installed, a borderless soft-blue text action when setup/sign-in is
  // required, or a red error ("!") action once it has failed.
  action: HTMLButtonElement | null;
}

export interface PickerRoleOption {
  readonly slug: string;
  readonly name: string;
  readonly harnessId: string;
  readonly avatar: string;
}

export interface PickerSettingsEntry {
  readonly label: string;
  readonly updateLabel?: string | null;
  readonly onOpen: () => void;
}

export interface RendererAgentPickerControl {
  root: HTMLElement;
  trigger: HTMLButtonElement;
  iconSlot: HTMLElement;
  spinner: HTMLElement;
  ownershipError: HTMLElement;
  menu: HTMLElement;
  agents: readonly RendererAgent[];
  plugins: readonly HarnessPluginDescriptor[];
  options: Partial<Record<RendererAgent, AgentOptionControl>>;
  updateAvailability(availability: AgentAvailability): void;
  setRoles?(
    roles: readonly PickerRoleOption[],
    onSelectRole: (roleSlug: string) => void,
    onManageRoles?: () => void,
  ): void;
  setSelectedRole?(slug: string | undefined): void;
  setSettingsEntry?(entry: PickerSettingsEntry | null): void;
  setSpinnerActive?(active: boolean): void;
  setBoundHandoff(agent: RendererAgent | null, showSameHandoff: boolean): void;
  showSwitchFailure(): void;
  close(): void;
  dispose(): void;
}

export interface RendererAgentPickerView {
  label: string;
  triggerDisabled: boolean;
  nativeModelHidden: boolean;
  optionDisabled: Partial<Record<RendererAgent, boolean>>;
  downloadVisible: Partial<Record<ExternalRendererAgent, boolean>>;
  /** True while availability is `error`. In-flight retries must keep that status, not flash back to `checking`. */
  errorVisible: Partial<Record<ExternalRendererAgent, boolean>>;
  /** True when the Harness needs sign-in, configuration, or credential authorization rather than reporting an error. */
  setupVisible: Partial<Record<ExternalRendererAgent, boolean>>;
}

export function rendererAgentMenuPlacement(
  triggerRect: Pick<DOMRectReadOnly, "right" | "top">,
  viewport: { width: number; height: number },
  windowZoom: number,
): { left: number; bottom: number } {
  const zoom = Number.isFinite(windowZoom) && windowZoom > 0 ? windowZoom : 1;
  const viewportWidth = viewport.width / zoom;
  const viewportHeight = viewport.height / zoom;
  const left = Math.max(
    8,
    Math.min(triggerRect.right / zoom - AGENT_MENU_WIDTH, viewportWidth - AGENT_MENU_WIDTH - 8),
  );
  return {
    left,
    bottom: Math.max(8, viewportHeight - triggerRect.top / zoom + 6),
  };
}

export function rendererAgentPickerTooltip(
  state: { agent: RendererAgent; phase: ComposerAgentPhase },
  activeAccount: CodexAccountSummary | undefined,
  plugin?: HarnessPluginDescriptor,
  handoffAvailable = false,
  role?: SidebarThreadRole,
): string {
  const account =
    state.agent === "codex" && activeAccount
      ? ` · ${activeAccount.email ?? activeAccount.label}`
      : "";
  const suffix =
    state.phase === "locked"
      ? handoffAvailable
        ? pickerGroupMessages().handoffTooltipSuffix
        : " (locked)"
      : "";
  const roleLabel = role?.name.trim();
  const base = `${rendererAgentLabel(state.agent, plugin)}${account}${suffix}`;
  return roleLabel ? `${roleLabel} · ${base}` : `Agent: ${base}`;
}

export function rendererAgentPickerView(
  state: { agent: RendererAgent; phase: ComposerAgentPhase },
  adapterState: RendererAdapterStatus["state"],
  switching: boolean,
  agents: readonly RendererAgent[],
  availability: AgentAvailability = {},
  plugin?: HarnessPluginDescriptor,
  handoffAvailable = false,
): RendererAgentPickerView {
  const boundHandoff = state.phase === "locked" && handoffAvailable;
  const optionDisabled = Object.fromEntries(
    agents.map((agent) => [
      agent,
      boundHandoff
        ? switching ||
          (agent !== state.agent &&
            agent !== "codex" &&
            (adapterState !== "ready" || !isPickerAgentSelectable(availability[agent])))
        : switching ||
          state.phase === "locked" ||
          (agent !== "codex" &&
            (adapterState !== "ready" || !isPickerAgentSelectable(availability[agent]))),
    ]),
  ) as Partial<Record<RendererAgent, boolean>>;
  const downloadVisible = Object.fromEntries(
    agents
      .filter((agent): agent is ExternalRendererAgent => agent !== "codex")
      .map((agent) => [agent, availability[agent] === "notInstalled"]),
  ) as Partial<Record<ExternalRendererAgent, boolean>>;
  const errorVisible = Object.fromEntries(
    agents
      .filter((agent): agent is ExternalRendererAgent => agent !== "codex")
      .map((agent) => [agent, availability[agent] === "error"]),
  ) as Partial<Record<ExternalRendererAgent, boolean>>;
  const setupVisible = Object.fromEntries(
    agents
      .filter((agent): agent is ExternalRendererAgent => agent !== "codex")
      .map((agent) => [agent, isPickerGuidanceAvailability(availability[agent])]),
  ) as Partial<Record<ExternalRendererAgent, boolean>>;
  return {
    label: rendererAgentLabel(state.agent, plugin),
    triggerDisabled:
      switching ||
      (state.phase === "locked" && !handoffAvailable) ||
      (state.phase === "draft" && agents.length < 2 && state.agent === "codex"),
    nativeModelHidden: switching || state.agent !== "codex",
    optionDisabled,
    downloadVisible,
    errorVisible,
    setupVisible,
  };
}

function setMenuPosition(control: RendererAgentPickerControl): void {
  const rect = control.trigger.getBoundingClientRect();
  const rawWindowZoom = getComputedStyle(document.documentElement)
    .getPropertyValue("--codex-window-zoom")
    .trim();
  const placement = rendererAgentMenuPlacement(
    rect,
    { width: window.innerWidth, height: window.innerHeight },
    Number.parseFloat(rawWindowZoom),
  );
  control.menu.style.left = `${placement.left}px`;
  control.menu.style.bottom = `${placement.bottom}px`;
}

function popoverOpen(menu: HTMLElement): boolean {
  if (typeof menu.showPopover !== "function") return !menu.hidden;
  try {
    return menu.matches(":popover-open");
  } catch {
    return !menu.hidden;
  }
}

export function mountRendererAgentPicker(
  composerId: string,
  enabledAgents: readonly RendererAgent[],
  onSelect: (agent: RendererAgent) => void,
  onDownload: (agent: ExternalRendererAgent) => void,
  onOpen?: () => void,
  groupPreference: AgentGroupPreferenceStore = getSharedAgentGroupPreferenceStore(),
  plugins: readonly HarnessPluginDescriptor[] = [],
  onHandoff?: (agent: RendererAgent, anchor: HTMLButtonElement) => void,
): RendererAgentPickerControl {
  const root = document.createElement("div");
  root.setAttribute(CONTROL_ATTRIBUTE, composerId);
  root.style.display = "inline-flex";
  root.style.alignItems = "center";
  root.style.alignSelf = "center";
  root.style.verticalAlign = "middle";
  root.style.width = "30px";
  root.style.height = "28px";
  root.style.marginInline = "4px";
  root.style.color = "inherit";

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  trigger.style.position = "relative";
  trigger.style.display = "inline-flex";
  trigger.style.alignItems = "center";
  trigger.style.justifyContent = "center";
  trigger.style.width = "30px";
  trigger.style.height = "28px";
  trigger.style.padding = "0";
  trigger.style.border = "0";
  trigger.style.borderRadius = "6px";
  trigger.style.background = "rgba(127, 127, 127, 0.08)";
  trigger.style.color = "inherit";
  trigger.style.cursor = "pointer";
  trigger.addEventListener("pointerenter", () => {
    if (!trigger.disabled) trigger.style.background = "rgba(127, 127, 127, 0.16)";
  });
  trigger.addEventListener("pointerleave", () => {
    trigger.style.background = "rgba(127, 127, 127, 0.08)";
  });

  const iconSlot = document.createElement("span");
  iconSlot.style.display = "inline-flex";
  iconSlot.style.alignItems = "center";
  iconSlot.style.justifyContent = "center";
  iconSlot.style.width = "20px";
  iconSlot.style.height = "20px";

  const spinner = document.createElement("span");
  spinner.setAttribute("aria-hidden", "true");
  spinner.style.display = "none";
  spinner.style.width = "16px";
  spinner.style.height = "16px";
  spinner.style.border = "2px solid currentColor";
  spinner.style.borderTopColor = "transparent";
  spinner.style.borderRadius = "50%";
  const spinnerAnimation =
    typeof spinner.animate === "function"
      ? spinner.animate([{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }], {
          duration: 800,
          iterations: Infinity,
        })
      : undefined;
  spinnerAnimation?.pause();
  let spinnerActive = false;
  const setSpinnerActive = (active: boolean): void => {
    const display = active ? "block" : "none";
    if (spinner.style.display !== display) spinner.style.display = display;
    if (spinnerActive === active) return;
    spinnerActive = active;
    if (active) spinnerAnimation?.play();
    else spinnerAnimation?.pause();
  };
  const ownershipError = document.createElement("span");
  ownershipError.textContent = "!";
  ownershipError.setAttribute("aria-hidden", "true");
  ownershipError.style.display = "none";
  ownershipError.style.font = "bold 16px/1 system-ui, sans-serif";
  trigger.append(iconSlot, spinner, ownershipError);

  const menu = document.createElement("div");
  menu.id = `${composerId}-agent-menu`;
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Agent");
  menu.setAttribute("popover", "auto");
  menu.hidden = typeof menu.showPopover !== "function";
  menu.style.position = "fixed";
  menu.style.inset = "auto";
  menu.style.width = `${AGENT_MENU_WIDTH}px`;
  menu.style.padding = "4px";
  menu.style.border = "0";
  menu.style.borderRadius = "6px";
  menu.style.background = "Canvas";
  menu.style.color = "CanvasText";
  menu.style.boxShadow = "0 8px 24px rgba(0, 0, 0, 0.28)";
  menu.style.boxSizing = "border-box";
  menu.style.maxHeight = "min(420px, calc(100vh - 16px))";
  menu.style.overflowX = "hidden";
  menu.style.overflowY = "auto";
  menu.style.zIndex = "2147483647";
  trigger.setAttribute("aria-controls", menu.id);

  const options: Partial<Record<RendererAgent, AgentOptionControl>> = {};
  const rowsByAgent = new Map<RendererAgent, HTMLDivElement>();
  const groupMessages = pickerGroupMessages();
  let switchFailureNotice: RendererModelSelectionNotice | undefined;
  let boundHandoffAgent: RendererAgent | null = null;
  let showSameHandoff = false;

  let moreOpen = false;
  let regroupMenu: (() => void) | null = null;
  const close = (): void => {
    if (!popoverOpen(menu)) return;
    if (typeof menu.hidePopover === "function") menu.hidePopover();
    else menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (moreOpen) {
      moreOpen = false;
      regroupMenu?.();
    }
  };
  const focusOption = (position: "first" | "last" | "selected"): void => {
    const available = [
      ...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"], [role="menuitem"]'),
    ].filter((button) => !button.disabled && !button.closest<HTMLElement>("[hidden]"));
    const selected = available.find(
      (button) =>
        button.getAttribute("aria-checked") === "true" ||
        button.getAttribute("aria-current") === "true",
    );
    const target =
      position === "last" ? available.at(-1) : position === "selected" ? selected : available[0];
    target?.focus();
  };
  const open = (focus: "first" | "last" | "selected" = "selected"): void => {
    switchFailureNotice?.hide();
    if (trigger.disabled || popoverOpen(menu)) return;
    setMenuPosition(control);
    if (typeof menu.showPopover === "function") menu.showPopover();
    else menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    onOpen?.();
    queueMicrotask(() => focusOption(focus));
  };

  for (const agent of enabledAgents) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.agent = agent;
    button.setAttribute("role", "menuitemradio");
    button.style.display = "flex";
    button.style.alignItems = "center";
    button.style.gap = "8px";
    button.style.minWidth = "0";
    button.style.width = "100%";
    button.style.flex = "1 1 auto";
    button.style.height = "36px";
    button.style.padding = "0 34px 0 8px";
    button.style.border = "0";
    button.style.borderRadius = "4px";
    button.style.background = "transparent";
    button.style.color = "inherit";
    button.style.font = "500 13px/1 system-ui, sans-serif";
    button.style.letterSpacing = "0";
    button.style.textAlign = "left";
    button.style.cursor = "pointer";
    const updateHighlight = (active: boolean): void => {
      const selected = button.getAttribute("aria-checked") === "true";
      button.style.background =
        selected || (active && !button.disabled)
          ? `rgba(127, 127, 127, ${selected ? "0.16" : "0.1"})`
          : "transparent";
    };
    button.addEventListener("pointerenter", () => updateHighlight(true));
    button.addEventListener("pointerleave", () => updateHighlight(false));
    button.addEventListener("focus", () => updateHighlight(true));
    button.addEventListener("blur", () => updateHighlight(false));

    const check = document.createElement("span");
    check.textContent = "\u2713";
    check.setAttribute("aria-hidden", "true");
    check.style.position = "absolute";
    check.style.inset = "0";
    check.style.display = "inline-flex";
    check.style.alignItems = "center";
    check.style.justifyContent = "center";
    check.style.visibility = "hidden";

    const swap = document.createElement("span");
    swap.setAttribute("aria-hidden", "true");
    swap.style.position = "absolute";
    swap.style.inset = "0";
    swap.style.display = "inline-flex";
    swap.style.alignItems = "center";
    swap.style.justifyContent = "center";
    swap.style.opacity = "0.55";
    swap.style.visibility = "hidden";
    swap.append(createSwapIcon(document, 14));

    const label = document.createElement("span");
    const plugin = plugins.find(({ id }) => id === agent);
    label.textContent = rendererAgentLabel(agent, plugin);
    label.style.minWidth = "0";
    label.style.flex = "1 1 auto";
    label.style.overflow = "hidden";
    label.style.textOverflow = "ellipsis";
    label.style.whiteSpace = "nowrap";
    button.append(createRendererAgentIcon(agent, 20, document, plugin), label);
    button.addEventListener("click", () => {
      if (boundHandoffAgent !== null) {
        close();
        if (agent === boundHandoffAgent) {
          trigger.focus();
        } else {
          onHandoff?.(agent, trigger);
        }
        return;
      }
      const selected = button.getAttribute("aria-pressed") === "true";
      close();
      trigger.focus();
      if (!selected) onSelect(agent);
    });

    const action =
      agent === "codex"
        ? null
        : (() => {
            const control = document.createElement("button");
            control.type = "button";
            control.style.position = "absolute";
            control.style.inset = "0";
            control.style.display = "inline-flex";
            control.style.alignItems = "center";
            control.style.justifyContent = "center";
            control.style.width = "24px";
            control.style.height = "24px";
            control.style.flex = "none";
            control.style.padding = "0";
            control.style.border = "0";
            control.style.borderRadius = "4px";
            control.style.background = "transparent";
            control.style.cursor = "pointer";
            control.addEventListener("pointerenter", () => {
              if (!control.disabled) {
                if (control.dataset.mode === "setup") {
                  control.style.opacity = "1";
                  control.style.background =
                    "light-dark(rgba(37, 99, 235, 0.12), rgba(96, 165, 250, 0.16))";
                } else {
                  control.style.background = "rgba(127, 127, 127, 0.16)";
                }
              }
            });
            control.addEventListener("pointerleave", () => {
              if (control.dataset.mode === "setup") {
                control.style.opacity = "0.88";
              }
              control.style.background = "transparent";
            });
            control.addEventListener("click", (event) => {
              event.stopPropagation();
              if (control.dataset.mode === "error" || control.dataset.mode === "setup") {
                requestConnectionsPageFocus(agent);
                openConnectionsSettings(trigger);
              } else {
                onDownload(agent);
              }
            });
            return control;
          })();
    const row = document.createElement("div");
    row.style.position = "relative";
    row.style.display = "flex";
    row.style.alignItems = "center";
    const actionSlot = document.createElement("span");
    actionSlot.style.position = "absolute";
    actionSlot.style.top = "6px";
    actionSlot.style.right = "4px";
    actionSlot.style.zIndex = "1";
    actionSlot.style.display = "inline-block";
    actionSlot.style.width = "24px";
    actionSlot.style.height = "24px";
    actionSlot.style.pointerEvents = "none";
    actionSlot.append(check, swap);
    if (action) actionSlot.append(action);
    row.append(button, actionSlot);
    options[agent] = { row, button, actionSlot, check, swap, action };
    rowsByAgent.set(agent, row);
  }

  const boundCurrentGroup = document.createElement("div");
  boundCurrentGroup.style.display = "none";
  boundCurrentGroup.style.flexDirection = "column";
  boundCurrentGroup.style.gap = "2px";

  const handoffSeparator = document.createElement("div");
  handoffSeparator.setAttribute("role", "separator");
  handoffSeparator.style.display = "none";
  handoffSeparator.style.height = "1px";
  handoffSeparator.style.margin = "4px 2px";
  handoffSeparator.style.background = "rgba(127, 127, 127, 0.16)";

  const createHeaderManageButton = (): HTMLButtonElement => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("data-codexhost-picker-manage", "");
    btn.style.display = "inline-flex";
    btn.style.alignItems = "center";
    btn.style.gap = "4px";
    btn.style.padding = "2px 6px";
    btn.style.marginRight = "-4px";
    btn.style.border = "0";
    btn.style.borderRadius = "4px";
    btn.style.background = "transparent";
    btn.style.color = "inherit";
    btn.style.opacity = "0.72";
    btn.style.font = "500 11px/1.2 system-ui, sans-serif";
    btn.style.whiteSpace = "nowrap";
    btn.style.cursor = "pointer";
    btn.append(createRendererSettingsIcon("settings", 12), groupMessages.pickerManageLink);
    btn.addEventListener("pointerenter", () => {
      btn.style.opacity = "1";
      btn.style.background = "rgba(127, 127, 127, 0.12)";
    });
    btn.addEventListener("pointerleave", () => {
      btn.style.opacity = "0.72";
      btn.style.background = "transparent";
    });
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      close();
      openConnectionsSettings(trigger);
    });
    return btn;
  };

  const harnessHeader = document.createElement("div");
  harnessHeader.setAttribute("role", "presentation");
  harnessHeader.setAttribute("data-codexhost-picker-harness-header", "");
  harnessHeader.style.display = "flex";
  harnessHeader.style.alignItems = "center";
  harnessHeader.style.justifyContent = "space-between";
  harnessHeader.style.gap = "8px";
  harnessHeader.style.padding = "2px 8px 3px";
  harnessHeader.style.font = "600 11px/1.2 system-ui, sans-serif";
  const harnessTitle = document.createElement("span");
  harnessTitle.textContent = "Harness";
  harnessTitle.style.opacity = "0.65";
  harnessHeader.append(harnessTitle, createHeaderManageButton());

  const handoffHeading = document.createElement("div");
  handoffHeading.setAttribute("role", "presentation");
  handoffHeading.style.display = "none";
  handoffHeading.style.alignItems = "center";
  handoffHeading.style.justifyContent = "space-between";
  handoffHeading.style.gap = "8px";
  handoffHeading.style.padding = "4px 8px";
  handoffHeading.style.font = "400 11px/15px system-ui, sans-serif";
  const handoffHeadingLabel = document.createElement("span");
  handoffHeadingLabel.textContent = groupMessages.handoffSectionLabel;
  handoffHeadingLabel.style.opacity = "0.62";
  handoffHeading.append(handoffHeadingLabel, createHeaderManageButton());

  const sameHandoffRow = document.createElement("div");
  sameHandoffRow.style.position = "relative";
  sameHandoffRow.style.display = "none";
  sameHandoffRow.style.alignItems = "center";
  const sameHandoffButton = document.createElement("button");
  sameHandoffButton.type = "button";
  sameHandoffButton.setAttribute("role", "menuitem");
  sameHandoffButton.style.display = "flex";
  sameHandoffButton.style.alignItems = "center";
  sameHandoffButton.style.gap = "8px";
  sameHandoffButton.style.minWidth = "0";
  sameHandoffButton.style.width = "100%";
  sameHandoffButton.style.height = "36px";
  sameHandoffButton.style.padding = "0 34px 0 8px";
  sameHandoffButton.style.border = "0";
  sameHandoffButton.style.borderRadius = "4px";
  sameHandoffButton.style.background = "transparent";
  sameHandoffButton.style.color = "inherit";
  sameHandoffButton.style.font = "500 13px/1 system-ui, sans-serif";
  sameHandoffButton.style.textAlign = "left";
  sameHandoffButton.style.cursor = "pointer";
  sameHandoffButton.addEventListener("pointerenter", () => {
    sameHandoffButton.style.background = "rgba(127, 127, 127, 0.1)";
  });
  sameHandoffButton.addEventListener("pointerleave", () => {
    sameHandoffButton.style.background = "transparent";
  });
  sameHandoffButton.addEventListener("focus", () => {
    sameHandoffButton.style.background = "rgba(127, 127, 127, 0.1)";
  });
  sameHandoffButton.addEventListener("blur", () => {
    sameHandoffButton.style.background = "transparent";
  });
  const sameHandoffIconSlot = document.createElement("span");
  sameHandoffIconSlot.style.display = "inline-flex";
  sameHandoffIconSlot.style.alignItems = "center";
  sameHandoffIconSlot.style.justifyContent = "center";
  sameHandoffIconSlot.style.width = "20px";
  sameHandoffIconSlot.style.height = "20px";
  sameHandoffIconSlot.style.flex = "none";
  const sameHandoffLabel = document.createElement("span");
  sameHandoffLabel.style.minWidth = "0";
  sameHandoffLabel.style.flex = "1 1 auto";
  sameHandoffLabel.style.overflow = "hidden";
  sameHandoffLabel.style.textOverflow = "ellipsis";
  sameHandoffLabel.style.whiteSpace = "nowrap";
  sameHandoffButton.append(sameHandoffIconSlot, sameHandoffLabel);
  sameHandoffButton.addEventListener("click", () => {
    const current = boundHandoffAgent;
    close();
    if (current) onHandoff?.(current, trigger);
  });
  const sameHandoffSwapSlot = document.createElement("span");
  sameHandoffSwapSlot.setAttribute("aria-hidden", "true");
  sameHandoffSwapSlot.style.position = "absolute";
  sameHandoffSwapSlot.style.top = "6px";
  sameHandoffSwapSlot.style.right = "4px";
  sameHandoffSwapSlot.style.display = "inline-flex";
  sameHandoffSwapSlot.style.alignItems = "center";
  sameHandoffSwapSlot.style.justifyContent = "center";
  sameHandoffSwapSlot.style.width = "24px";
  sameHandoffSwapSlot.style.height = "24px";
  sameHandoffSwapSlot.style.opacity = "0.55";
  sameHandoffSwapSlot.style.pointerEvents = "none";
  sameHandoffSwapSlot.append(createSwapIcon(document, 14));
  sameHandoffRow.append(sameHandoffButton, sameHandoffSwapSlot);

  const handoffFooter = document.createElement("div");
  handoffFooter.setAttribute("role", "presentation");
  handoffFooter.textContent = groupMessages.handoffHintLabel;
  handoffFooter.style.display = "none";
  handoffFooter.style.marginTop = "4px";
  handoffFooter.style.padding = "6px 8px 4px";
  handoffFooter.style.borderTop = "1px solid rgba(127, 127, 127, 0.16)";
  handoffFooter.style.font = "400 11px/15px system-ui, sans-serif";
  handoffFooter.style.opacity = "0.62";
  handoffFooter.style.whiteSpace = "normal";

  // "Main" holds every enabled Agent by default; a user can fold the ones
  // they never switch to into "More" from the Connections settings page.
  // Codex always stays pinned to Main — it is the always-on default and is
  // not offered in Connections' grouping list.
  const mainGroup = document.createElement("div");
  mainGroup.style.display = "flex";
  mainGroup.style.flexDirection = "column";
  mainGroup.style.gap = "2px";
  const moreToggle = document.createElement("button");
  moreToggle.type = "button";
  moreToggle.style.display = "none";
  moreToggle.style.alignItems = "center";
  moreToggle.style.gap = "6px";
  moreToggle.style.width = "100%";
  moreToggle.style.height = "32px";
  moreToggle.style.marginTop = "2px";
  moreToggle.style.padding = "0 8px";
  moreToggle.style.border = "0";
  moreToggle.style.borderRadius = "4px";
  moreToggle.style.background = "transparent";
  moreToggle.style.color = "inherit";
  moreToggle.style.font = "500 12px/1 system-ui, sans-serif";
  moreToggle.style.opacity = "0.72";
  moreToggle.style.cursor = "pointer";
  moreToggle.addEventListener("pointerenter", () => {
    moreToggle.style.background = "rgba(127, 127, 127, 0.1)";
  });
  moreToggle.addEventListener("pointerleave", () => {
    moreToggle.style.background = "transparent";
  });
  const moreArrow = document.createElement("span");
  moreArrow.setAttribute("aria-hidden", "true");
  moreArrow.style.width = "12px";
  moreArrow.style.flex = "none";
  moreArrow.textContent = "▸";
  const moreLabel = document.createElement("span");
  moreToggle.append(moreArrow, moreLabel);

  const morePanel = document.createElement("div");
  morePanel.style.display = "none";
  morePanel.style.flexDirection = "column";
  morePanel.style.gap = "2px";
  morePanel.style.paddingLeft = "8px";
  const moreRows = document.createElement("div");
  moreRows.style.display = "flex";
  moreRows.style.flexDirection = "column";
  moreRows.style.gap = "2px";
  morePanel.append(moreRows);

  let notInstalled = new Set<RendererAgent>();
  let mainAgents: RendererAgent[] = [...enabledAgents];
  let moreAgents: RendererAgent[] = [];
  const regroup = (): void => {
    const enabledSet = new Set(enabledAgents);
    const seen = new Set<RendererAgent>();
    const nextMain: RendererAgent[] = [];
    const nextMore: RendererAgent[] = [];

    // In bound-handoff mode, the current Agent is pinned above the handoff
    // divider instead of appearing inside Main/More.
    if (boundHandoffAgent !== null) {
      seen.add(boundHandoffAgent);
    }

    // Order follows `groupPreference.list()` — the same order the user just
    // dragged into on the Connections page — not `enabledAgents`'s fixed
    // (host-configured) order, so reordering actually shows up here too.
    const catalog = enabledAgents.map((id) => ({
      id,
      name: rendererAgentLabel(
        id,
        plugins.find((plugin) => plugin.id === id),
      ),
    }));
    for (const entry of groupPreference.list(notInstalled, catalog)) {
      const agent = entry.agent;
      if (!enabledSet.has(agent) || seen.has(agent)) continue;
      seen.add(agent);
      const section = groupPreference.sectionOf(entry.agent, notInstalled.has(agent));
      (section === "more" ? nextMore : nextMain).push(agent);
    }

    // Defensive: an enabled Agent the preference store hasn't recorded yet
    // (should not normally happen) still needs to render somewhere.
    for (const agent of enabledAgents) {
      if (seen.has(agent)) continue;
      seen.add(agent);
      nextMain.push(agent);
    }

    // Stable sorting preserves the default/custom order within each section.
    // Only confirmed missing installations move back, not checking/error states.
    const installationOrder = (a: RendererAgent, b: RendererAgent): number =>
      Number(notInstalled.has(a)) - Number(notInstalled.has(b));
    mainAgents = nextMain.sort(installationOrder);
    moreAgents = nextMore.sort(installationOrder);
    const boundRow = boundHandoffAgent ? rowsByAgent.get(boundHandoffAgent) : undefined;
    boundCurrentGroup.replaceChildren(...(boundRow ? [boundRow] : []));
    boundCurrentGroup.style.display = boundRow ? "flex" : "none";

    const mainChildren: HTMLElement[] = [];
    for (const agent of mainAgents) {
      const row = rowsByAgent.get(agent);
      if (row) mainChildren.push(row);
    }
    mainGroup.replaceChildren(...mainChildren);
    moreRows.replaceChildren(
      ...moreAgents
        .map((agent) => rowsByAgent.get(agent))
        .filter((el): el is HTMLDivElement => !!el),
    );
    const hasSecondaryRows = mainAgents.length > 0 || moreAgents.length > 0 || showSameHandoff;
    harnessHeader.style.display = boundHandoffAgent === null ? "flex" : "none";
    handoffSeparator.style.display = boundRow && hasSecondaryRows ? "block" : "none";
    handoffHeading.style.display = boundHandoffAgent && hasSecondaryRows ? "flex" : "none";
    if (boundHandoffAgent && showSameHandoff) {
      const plugin = plugins.find(({ id }) => id === boundHandoffAgent);
      sameHandoffIconSlot.replaceChildren(
        createRendererAgentIcon(boundHandoffAgent, 20, document, plugin),
      );
      sameHandoffLabel.textContent = groupMessages.handoffSameLabel(
        rendererAgentLabel(boundHandoffAgent, plugin),
      );
      sameHandoffRow.style.display = "flex";
    } else {
      sameHandoffRow.style.display = "none";
    }
    handoffFooter.style.display = boundHandoffAgent ? "block" : "none";
    const showMoreGroup = moreAgents.length > 0;
    moreToggle.style.display = showMoreGroup ? "flex" : "none";
    morePanel.style.display = showMoreGroup && moreOpen ? "flex" : "none";
    moreLabel.textContent = `${groupMessages.pickerMoreAgentsLabel} (${moreAgents.length})`;
    moreArrow.textContent = moreOpen ? "▾" : "▸";
  };
  regroupMenu = regroup;
  moreToggle.addEventListener("click", () => {
    moreOpen = !moreOpen;
    regroup();
  });
  regroup();
  const unsubscribeGroup = groupPreference.subscribe(regroup);

  const rolesSection = document.createElement("div");
  rolesSection.setAttribute("data-codexhost-picker-roles", "");
  rolesSection.hidden = true;
  rolesSection.style.display = "none";
  rolesSection.style.flexDirection = "column";
  rolesSection.style.gap = "2px";
  rolesSection.style.paddingBottom = "4px";
  rolesSection.style.marginBottom = "4px";
  rolesSection.style.borderBottom = "1px solid rgba(127, 127, 127, 0.16)";

  let currentRoles: readonly PickerRoleOption[] = [];
  let currentSelectRole: ((roleSlug: string) => void) | null = null;
  let currentManageRoles: (() => void) | undefined;
  let selectedRoleSlug: string | undefined;

  const renderRolesSection = (): void => {
    const visible =
      boundHandoffAgent === null && currentRoles.length > 0 && currentSelectRole !== null;
    rolesSection.hidden = !visible;
    rolesSection.style.display = visible ? "flex" : "none";
    if (!visible) {
      rolesSection.replaceChildren();
      return;
    }
    const isZh = groupMessages.locale === "zh-CN";
    const header = document.createElement("div");
    header.style.display = "flex";
    header.style.alignItems = "center";
    header.style.justifyContent = "space-between";
    header.style.padding = "2px 8px 3px";
    header.style.font = "600 11px/1.2 system-ui, sans-serif";
    header.style.opacity = "0.65";
    const title = document.createElement("span");
    title.textContent = isZh ? "角色" : "Roles";
    header.append(title);
    if (currentManageRoles) {
      const manageBtn = document.createElement("button");
      manageBtn.type = "button";
      manageBtn.textContent = isZh ? "管理 →" : "Manage →";
      manageBtn.style.border = "0";
      manageBtn.style.padding = "0 2px";
      manageBtn.style.background = "transparent";
      manageBtn.style.color = "#6d9fff";
      manageBtn.style.font = "500 11px/1.2 system-ui, sans-serif";
      manageBtn.style.cursor = "pointer";
      manageBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        close();
        currentManageRoles?.();
      });
      header.append(manageBtn);
    }

    const resolveAvatar = (
      window as unknown as { __codexhostDesktopRoleAvatarUrlV1?: (avatar: string) => string }
    ).__codexhostDesktopRoleAvatarUrlV1;

    const nodes: HTMLElement[] = [header];
    for (const role of currentRoles) {
      const btn = document.createElement("button");
      const selected = role.slug === selectedRoleSlug;
      btn.type = "button";
      btn.setAttribute("role", "menuitem");
      if (selected) btn.setAttribute("aria-current", "true");
      btn.setAttribute("data-codexhost-picker-role", role.slug);
      btn.style.display = "flex";
      btn.style.alignItems = "center";
      btn.style.gap = "8px";
      btn.style.width = "100%";
      btn.style.height = "30px";
      btn.style.padding = "0 8px";
      btn.style.border = "0";
      btn.style.borderRadius = "4px";
      const background = selected ? "rgba(127, 127, 127, 0.16)" : "transparent";
      btn.style.background = background;
      btn.style.color = "inherit";
      btn.style.font = "500 12.5px/1 system-ui, sans-serif";
      btn.style.textAlign = "left";
      btn.style.cursor = "pointer";
      btn.addEventListener("pointerenter", () => {
        btn.style.background = "rgba(127, 127, 127, 0.12)";
      });
      btn.addEventListener("pointerleave", () => {
        btn.style.background = background;
      });

      const avatarSrc = resolveAvatar?.(role.avatar) ?? "";
      if (avatarSrc) {
        const img = document.createElement("img");
        img.src = avatarSrc;
        img.alt = "";
        img.width = 18;
        img.height = 18;
        img.style.width = "18px";
        img.style.height = "18px";
        img.style.borderRadius = "5px";
        img.style.objectFit = "cover";
        img.style.flex = "none";
        btn.append(img);
      } else {
        const fallback = document.createElement("span");
        fallback.textContent = role.name.slice(0, 1);
        fallback.style.display = "inline-flex";
        fallback.style.alignItems = "center";
        fallback.style.justifyContent = "center";
        fallback.style.width = "18px";
        fallback.style.height = "18px";
        fallback.style.borderRadius = "5px";
        fallback.style.background = "rgba(127, 127, 127, 0.18)";
        fallback.style.fontSize = "11px";
        fallback.style.flex = "none";
        btn.append(fallback);
      }

      const nameEl = document.createElement("span");
      nameEl.textContent = role.name;
      nameEl.style.flex = "1 1 auto";
      nameEl.style.minWidth = "0";
      nameEl.style.overflow = "hidden";
      nameEl.style.textOverflow = "ellipsis";
      nameEl.style.whiteSpace = "nowrap";
      btn.append(nameEl);

      const plugin = plugins.find((item) => item.id === role.harnessId);
      const harnessTag = document.createElement("span");
      harnessTag.textContent = rendererAgentLabel(role.harnessId as RendererAgent, plugin);
      harnessTag.style.fontSize = "10.5px";
      harnessTag.style.opacity = "0.55";
      harnessTag.style.flex = "none";
      btn.append(harnessTag);

      btn.addEventListener("click", () => {
        close();
        currentSelectRole?.(role.slug);
      });
      nodes.push(btn);
    }
    rolesSection.replaceChildren(...nodes);
  };

  const settingsSection = document.createElement("div");
  settingsSection.setAttribute("data-codexhost-picker-settings", "");
  settingsSection.hidden = true;
  settingsSection.style.display = "none";
  settingsSection.style.flexDirection = "column";
  settingsSection.style.marginTop = "4px";
  settingsSection.style.paddingTop = "4px";
  settingsSection.style.borderTop = "1px solid rgba(127, 127, 127, 0.16)";

  const settingsButton = document.createElement("button");
  settingsButton.type = "button";
  settingsButton.setAttribute("role", "menuitem");
  settingsButton.setAttribute("data-codexhost-picker-settings-button", "");
  settingsButton.style.display = "flex";
  settingsButton.style.alignItems = "center";
  settingsButton.style.gap = "8px";
  settingsButton.style.width = "100%";
  settingsButton.style.minWidth = "0";
  settingsButton.style.minHeight = "32px";
  settingsButton.style.padding = "5px 8px";
  settingsButton.style.border = "0";
  settingsButton.style.borderRadius = "4px";
  settingsButton.style.background = "transparent";
  settingsButton.style.color = "inherit";
  settingsButton.style.font = "500 12.5px/1.25 system-ui, sans-serif";
  settingsButton.style.textAlign = "left";
  settingsButton.style.cursor = "pointer";
  settingsButton.addEventListener("pointerenter", () => {
    settingsButton.style.background = "rgba(127, 127, 127, 0.1)";
  });
  settingsButton.addEventListener("pointerleave", () => {
    settingsButton.style.background = "transparent";
  });
  settingsButton.addEventListener("focus", () => {
    settingsButton.style.background = "rgba(127, 127, 127, 0.1)";
  });
  settingsButton.addEventListener("blur", () => {
    settingsButton.style.background = "transparent";
  });

  const settingsIconSlot = document.createElement("span");
  settingsIconSlot.setAttribute("aria-hidden", "true");
  settingsIconSlot.style.display = "inline-flex";
  settingsIconSlot.style.alignItems = "center";
  settingsIconSlot.style.justifyContent = "center";
  settingsIconSlot.style.width = "20px";
  settingsIconSlot.style.height = "20px";
  settingsIconSlot.style.flex = "none";
  settingsIconSlot.style.opacity = "0.78";
  settingsIconSlot.append(createRendererSettingsBrandGlyph(16, document));

  const settingsCopy = document.createElement("span");
  settingsCopy.style.display = "flex";
  settingsCopy.style.flexDirection = "column";
  settingsCopy.style.flex = "1 1 auto";
  settingsCopy.style.minWidth = "0";
  settingsCopy.style.gap = "2px";

  const settingsLabel = document.createElement("span");
  settingsLabel.setAttribute("data-codexhost-picker-settings-label", "");
  settingsLabel.style.overflow = "hidden";
  settingsLabel.style.textOverflow = "ellipsis";
  settingsLabel.style.whiteSpace = "nowrap";

  const settingsUpdateLabel = document.createElement("span");
  settingsUpdateLabel.setAttribute("data-codexhost-picker-settings-update-label", "");
  settingsUpdateLabel.style.display = "none";
  settingsUpdateLabel.style.font = "500 11px/1.25 system-ui, sans-serif";
  settingsUpdateLabel.style.color = "light-dark(#2563eb, #60a5fa)";
  settingsUpdateLabel.style.overflow = "hidden";
  settingsUpdateLabel.style.textOverflow = "ellipsis";
  settingsUpdateLabel.style.whiteSpace = "nowrap";

  settingsCopy.append(settingsLabel, settingsUpdateLabel);

  const settingsUpdateDot = document.createElement("span");
  settingsUpdateDot.setAttribute("aria-hidden", "true");
  settingsUpdateDot.setAttribute("data-codexhost-picker-settings-update-dot", "");
  settingsUpdateDot.style.display = "none";
  settingsUpdateDot.style.width = "7px";
  settingsUpdateDot.style.height = "7px";
  settingsUpdateDot.style.borderRadius = "50%";
  settingsUpdateDot.style.background = "#3b82f6";
  settingsUpdateDot.style.flex = "none";

  settingsButton.append(settingsIconSlot, settingsCopy, settingsUpdateDot);
  settingsSection.append(settingsButton);

  let currentSettingsEntry: PickerSettingsEntry | null = null;
  settingsButton.addEventListener("click", (event) => {
    event.stopPropagation();
    const onOpenSettings = currentSettingsEntry?.onOpen;
    close();
    onOpenSettings?.();
  });

  const renderSettingsEntry = (): void => {
    const entry = currentSettingsEntry;
    const visible = entry !== null;
    settingsSection.hidden = !visible;
    settingsSection.style.display = visible ? "flex" : "none";
    if (!entry) return;
    settingsLabel.textContent = entry.label;
    const updateText = entry.updateLabel?.trim() || "";
    const hasUpdate = updateText.length > 0;
    settingsUpdateLabel.textContent = updateText;
    settingsUpdateLabel.style.display = hasUpdate ? "block" : "none";
    settingsUpdateDot.style.display = hasUpdate ? "inline-block" : "none";
    settingsButton.toggleAttribute("data-update-available", hasUpdate);
  };

  menu.append(
    rolesSection,
    boundCurrentGroup,
    handoffSeparator,
    handoffHeading,
    sameHandoffRow,
    harnessHeader,
    mainGroup,
    moreToggle,
    morePanel,
    handoffFooter,
    settingsSection,
  );
  root.append(trigger, menu);

  const onTriggerClick = (): void => {
    if (popoverOpen(menu)) close();
    else open();
  };
  const onTriggerKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    open(event.key === "ArrowUp" ? "last" : "first");
  };
  const onMenuKeyDown = (event: KeyboardEvent): void => {
    const buttons = [
      ...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"], [role="menuitem"]'),
    ].filter((button) => !button.disabled && !button.closest<HTMLElement>("[hidden]"));
    const current = event.target instanceof Element ? event.target.closest("button") : null;
    const index = buttons.indexOf(current as HTMLButtonElement);
    if (event.key === "Escape") {
      close();
      trigger.focus();
      return;
    }
    if (event.key === "Tab") {
      close();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const target =
      event.key === "Home"
        ? buttons[0]
        : event.key === "End"
          ? buttons.at(-1)
          : event.key === "ArrowDown"
            ? buttons[(index + 1 + buttons.length) % buttons.length]
            : buttons[(index - 1 + buttons.length) % buttons.length];
    target?.focus();
  };
  const onToggle = (): void => {
    trigger.setAttribute("aria-expanded", String(popoverOpen(menu)));
  };
  const onViewportChange = (): void => {
    if (popoverOpen(menu)) setMenuPosition(control);
  };
  trigger.addEventListener("click", onTriggerClick);
  trigger.addEventListener("keydown", onTriggerKeyDown);
  menu.addEventListener("keydown", onMenuKeyDown);
  menu.addEventListener("toggle", onToggle);
  window.addEventListener("resize", onViewportChange);
  window.addEventListener("scroll", onViewportChange, true);

  const control: RendererAgentPickerControl = {
    root,
    trigger,
    iconSlot,
    spinner,
    ownershipError,
    menu,
    agents: [...enabledAgents],
    plugins,
    options,
    updateAvailability(availability) {
      const next = new Set(enabledAgents.filter((agent) => availability[agent] === "notInstalled"));
      if (next.size === notInstalled.size && [...next].every((agent) => notInstalled.has(agent))) {
        return;
      }
      notInstalled = next;
      regroup();
    },
    setRoles(roles, onSelectRole, onManageRoles) {
      currentRoles = roles;
      currentSelectRole = onSelectRole;
      currentManageRoles = onManageRoles;
      renderRolesSection();
    },
    setSelectedRole(slug) {
      if (selectedRoleSlug === slug) return;
      selectedRoleSlug = slug;
      renderRolesSection();
    },
    setSettingsEntry(entry) {
      currentSettingsEntry = entry;
      renderSettingsEntry();
    },
    setSpinnerActive,
    setBoundHandoff(agent, sameHandoff) {
      if (boundHandoffAgent === agent && showSameHandoff === sameHandoff) return;
      boundHandoffAgent = agent;
      showSameHandoff = sameHandoff;
      regroup();
      renderRolesSection();
    },
    showSwitchFailure() {
      switchFailureNotice ??= mountRendererModelSelectionNotice(trigger);
      if (groupMessages.locale === "zh-CN") {
        switchFailureNotice.show("无法切换 Agent", "当前草稿暂时无法使用所选 Agent。");
      } else {
        switchFailureNotice.show(
          "Couldn’t switch Agent",
          "The selected Agent isn’t available for this draft.",
        );
      }
    },
    close,
    dispose() {
      close();
      spinnerAnimation?.cancel();
      switchFailureNotice?.dispose();
      unsubscribeGroup();
      trigger.removeEventListener("click", onTriggerClick);
      trigger.removeEventListener("keydown", onTriggerKeyDown);
      menu.removeEventListener("keydown", onMenuKeyDown);
      menu.removeEventListener("toggle", onToggle);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
      root.remove();
    },
  };
  return control;
}

function setAttributeIfChanged(element: HTMLElement, name: string, value: string): void {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

function setDisabled(button: HTMLButtonElement, disabled: boolean): void {
  if (button.disabled !== disabled) button.disabled = disabled;
}

export function renderRendererAgentPicker(
  control: RendererAgentPickerControl,
  state: { agent: RendererAgent; phase: ComposerAgentPhase },
  adapterState: RendererAdapterStatus["state"],
  switching: boolean,
  availability: AgentAvailability = {},
  currentCodexAccount: CodexAccountSummary | null = null,
  ownershipError = false,
  handoffAvailable = false,
  role?: SidebarThreadRole,
  locale?: RendererSettingsLocale,
): RendererAgentPickerView {
  const groupMessages = pickerGroupMessages(locale);
  const effectiveHandoff = handoffAvailable && !ownershipError;
  const plugin = control.plugins.find(({ id }) => id === state.agent);
  const view = rendererAgentPickerView(
    state,
    adapterState,
    switching,
    control.agents,
    availability,
    plugin,
    effectiveHandoff,
  );
  const boundHandoff = state.phase === "locked" && effectiveHandoff;
  const hasOtherReady =
    boundHandoff &&
    control.agents.some((agent) => agent !== state.agent && !(view.optionDisabled[agent] ?? true));
  control.updateAvailability(availability);
  control.setBoundHandoff(boundHandoff ? state.agent : null, boundHandoff && !hasOtherReady);
  const draftRole = state.phase === "draft" ? role?.slug : undefined;
  control.setSelectedRole?.(draftRole);
  const iconKey = role
    ? JSON.stringify([state.agent, role.slug, role.avatar, role.accentColor, role.avatarUrl])
    : state.agent;
  if (control.iconSlot.dataset.agent !== iconKey) {
    control.iconSlot.replaceChildren(
      role
        ? createRoleAvatarElement({
            role,
            agent: state.agent,
            size: 20,
            ownerDocument: control.iconSlot.ownerDocument,
            plugin,
            fallbackIconSize: 14,
          })
        : createRendererAgentIcon(state.agent, 20, control.iconSlot.ownerDocument, plugin),
    );
    control.iconSlot.dataset.agent = iconKey;
  }
  setDisabled(control.trigger, view.triggerDisabled || ownershipError);
  setAttributeIfChanged(control.trigger, "aria-busy", String(switching));
  const roleName = role?.name.trim();
  const ariaLabelTarget = roleName ? `${roleName} (${view.label})` : view.label;
  setAttributeIfChanged(
    control.trigger,
    "aria-label",
    ownershipError
      ? groupMessages.ownershipErrorLabel
      : state.phase === "locked" && !effectiveHandoff
        ? `Agent: ${ariaLabelTarget}`
        : `Select Agent, current ${ariaLabelTarget}`,
  );
  const title = ownershipError
    ? groupMessages.ownershipErrorLabel
    : rendererAgentPickerTooltip(
        state,
        currentCodexAccount ?? undefined,
        plugin,
        effectiveHandoff,
        role,
      );
  if (control.trigger.title !== title) control.trigger.title = title;
  control.trigger.style.cursor = control.trigger.disabled ? "not-allowed" : "pointer";
  control.trigger.style.opacity = control.trigger.disabled && !switching ? "0.72" : "1";
  control.iconSlot.style.display = switching || ownershipError ? "none" : "inline-flex";
  if (control.setSpinnerActive) control.setSpinnerActive(switching);
  else control.spinner.style.display = switching ? "block" : "none";
  control.ownershipError.style.display = ownershipError && !switching ? "block" : "none";
  if (control.trigger.disabled) control.close();

  for (const agent of control.agents) {
    const option = control.options[agent];
    if (!option) continue;
    const selected = agent === state.agent && draftRole === undefined;
    const externalAgent = agent !== "codex" ? (agent as ExternalRendererAgent) : null;
    const showInstall = externalAgent !== null && view.downloadVisible[externalAgent] === true;
    const showSetup = externalAgent !== null && view.setupVisible[externalAgent] === true;
    const showError = externalAgent !== null && view.errorVisible[externalAgent] === true;
    const actionVisible = showInstall || showSetup || showError;
    setDisabled(option.button, view.optionDisabled[agent] ?? true);
    setAttributeIfChanged(option.button, "aria-checked", String(selected));
    setAttributeIfChanged(option.button, "aria-pressed", String(selected));
    option.button.style.background = selected ? "rgba(127, 127, 127, 0.16)" : "transparent";
    option.button.style.cursor = option.button.disabled ? "not-allowed" : "pointer";
    option.button.style.opacity = option.button.disabled && !selected ? "0.5" : "1";
    const nextButtonPadding = showSetup ? "0 6px 0 8px" : "0 34px 0 8px";
    if (option.button.style.padding !== nextButtonPadding) {
      option.button.style.padding = nextButtonPadding;
    }
    if (showSetup) {
      if (option.actionSlot.style.position !== "static") {
        option.actionSlot.style.position = "static";
        option.actionSlot.style.top = "";
        option.actionSlot.style.right = "";
        option.actionSlot.style.width = "auto";
        option.actionSlot.style.height = "auto";
        option.actionSlot.style.flex = "none";
        option.actionSlot.style.marginRight = "4px";
        option.actionSlot.style.pointerEvents = "auto";
      }
    } else if (option.actionSlot.style.position !== "absolute") {
      option.actionSlot.style.position = "absolute";
      option.actionSlot.style.top = "6px";
      option.actionSlot.style.right = "4px";
      option.actionSlot.style.width = "24px";
      option.actionSlot.style.height = "24px";
      option.actionSlot.style.flex = "";
      option.actionSlot.style.marginRight = "";
      option.actionSlot.style.pointerEvents = "none";
    }
    option.check.style.visibility = selected && !showSetup ? "visible" : "hidden";
    option.swap.style.visibility =
      boundHandoff && !selected && !option.button.disabled && !actionVisible ? "visible" : "hidden";
    const action = option.action;
    if (action) {
      if (action.hidden) action.hidden = false;
      setDisabled(action, !actionVisible);
      action.style.display = "inline-flex";
      action.style.visibility = actionVisible ? "visible" : "hidden";
      action.style.pointerEvents = actionVisible ? "auto" : "none";
      const setupKind: PickerGuidanceAvailability | "" =
        showSetup &&
        externalAgent !== null &&
        isPickerGuidanceAvailability(availability[externalAgent])
          ? availability[externalAgent]
          : "";
      const mode = showError ? "error" : showSetup ? "setup" : "install";
      const isZh = groupMessages.locale === "zh-CN";
      const setupActionText =
        setupKind === "authenticationRequired"
          ? groupMessages.connectionGoSignIn
          : setupKind === "configurationRequired"
            ? groupMessages.connectionGoConfigure
            : groupMessages.connectionGoAuthorize;
      const nextText = mode === "setup" ? setupActionText : showError ? "!" : "+";
      if (action.dataset.mode !== mode) action.dataset.mode = mode;
      if ((action.dataset.setupKind ?? "") !== setupKind) {
        if (setupKind) action.dataset.setupKind = setupKind;
        else delete action.dataset.setupKind;
      }
      if (action.textContent !== nextText) {
        action.textContent = nextText;
      }
      if (showSetup) {
        if (action.style.position !== "static") {
          action.style.position = "static";
          action.style.inset = "";
          action.style.width = "auto";
          action.style.height = "auto";
          action.style.padding = "2px 6px";
          action.style.borderRadius = "5px";
          action.style.whiteSpace = "nowrap";
        }
      } else if (action.style.position !== "absolute") {
        action.style.position = "absolute";
        action.style.inset = "0";
        action.style.width = "24px";
        action.style.height = "24px";
        action.style.padding = "0";
        action.style.borderRadius = "4px";
        action.style.whiteSpace = "";
      }
      action.style.color = showError
        ? "#f87171"
        : showSetup
          ? "light-dark(#2563eb, #8ec0fa)"
          : "inherit";
      action.style.background = "transparent";
      action.style.font = showError
        ? "800 13px/1 system-ui, sans-serif"
        : showSetup
          ? "500 11px/1.2 system-ui, sans-serif"
          : "600 18px/1 system-ui, sans-serif";
      action.style.opacity = showError ? "1" : showSetup ? "0.88" : "0.72";
      const name = rendererAgentLabel(
        agent,
        control.plugins.find(({ id }) => id === agent),
      );
      const label = showError
        ? `${name} connection error — open Settings for details`
        : showSetup
          ? setupKind === "authenticationRequired"
            ? isZh
              ? `${name} 未登录，点击前往设置登录`
              : `${name} not signed in — open Settings to sign in`
            : setupKind === "configurationRequired"
              ? isZh
                ? `${name} 待配置，点击前往设置配置`
                : `${name} setup required — open Settings to configure`
              : isZh
                ? `${name} 待授权，点击前往设置授权`
                : `${name} access needed — open Settings to authorize`
          : `Install ${name}`;
      setAttributeIfChanged(action, "aria-label", label);
      if (action.title !== label) action.title = label;
      setAttributeIfChanged(action, "aria-hidden", String(!actionVisible));
    }
  }
  return view;
}
