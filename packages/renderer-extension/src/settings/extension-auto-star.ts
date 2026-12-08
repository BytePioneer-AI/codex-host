import type {
  ExtensionAutoStarGetParams,
  ExtensionAutoStarState,
} from "@codexhost/shared-contracts";
import type { RendererSettingsMessages } from "./localization.js";
import { preferenceId } from "./preference-ui.js";
import { runBoundedRendererUpdateRequest } from "./update-request.js";

export type ExtensionAutoStarMode = "ask" | "always" | "off";

export interface ExtensionAutoStarClient {
  getExtensionAutoStar?(params?: ExtensionAutoStarGetParams): Promise<ExtensionAutoStarState>;
  setExtensionAutoStar?(enabled: boolean | null): Promise<ExtensionAutoStarState>;
}

const MODES: readonly { readonly mode: ExtensionAutoStarMode; readonly enabled: boolean | null }[] =
  [
    { mode: "ask", enabled: null },
    { mode: "always", enabled: true },
    { mode: "off", enabled: false },
  ];

export function extensionAutoStarModeFromEnabled(enabled: boolean | null): ExtensionAutoStarMode {
  if (enabled === true) return "always";
  if (enabled === false) return "off";
  return "ask";
}

/**
 * The About page row that controls whether installing plugins stars their GitHub repositories.
 * Stays hidden until the Host confirms the local `gh` login is available.
 */
export function createExtensionAutoStarGroup(
  document: Document,
  messages: RendererSettingsMessages,
  client: ExtensionAutoStarClient | null,
  signal: AbortSignal,
): HTMLElement | null {
  const read = client?.getExtensionAutoStar?.bind(client);
  const save = client?.setExtensionAutoStar?.bind(client);
  if (!read || !save) return null;

  const text = messages.extensionAutoStar;
  // Same section shape as the About page's links list below it.
  const group = document.createElement("section");
  group.className = "settings-about-links-section";
  group.hidden = true;
  const heading = document.createElement("h2");
  heading.className = "settings-about-links-title";
  heading.id = preferenceId("extension-auto-star-title");
  heading.textContent = text.group;
  group.setAttribute("aria-labelledby", heading.id);

  const card = document.createElement("div");
  card.className = "settings-about-links-card";
  group.append(heading, card);

  const item = document.createElement("div");
  item.className =
    "flex min-h-[60px] flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-settings-divider px-4 py-3 first:border-t-0";

  const copy = document.createElement("div");
  copy.className = "flex min-w-0 flex-1 flex-col gap-0.5";
  const title = document.createElement("div");
  title.id = preferenceId("extension-auto-star-row-title");
  title.className = "text-[13px] leading-5 font-medium text-settings-text";
  title.textContent = text.title;
  const description = document.createElement("div");
  description.id = preferenceId("extension-auto-star-description");
  description.className =
    "text-xs leading-[18px] text-settings-muted data-[invalid=true]:text-settings-danger";
  description.textContent = text.description;
  copy.append(title, description);

  const control = document.createElement("div");
  control.setAttribute("role", "radiogroup");
  control.setAttribute("aria-labelledby", title.id);
  control.setAttribute("aria-describedby", description.id);
  control.setAttribute("aria-label", text.modeGroupLabel);
  control.className =
    "inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-settings-border bg-settings-surface p-0.5";

  let currentMode: ExtensionAutoStarMode = "ask";
  let saving = false;

  const buttons = new Map<ExtensionAutoStarMode, HTMLButtonElement>();
  const applyMode = (mode: ExtensionAutoStarMode) => {
    currentMode = mode;
    for (const [candidate, button] of buttons) {
      const active = candidate === mode;
      button.setAttribute("aria-checked", active ? "true" : "false");
      button.dataset.state = active ? "active" : "inactive";
      button.tabIndex = active ? 0 : -1;
    }
  };
  const setDisabled = (disabled: boolean) => {
    saving = disabled;
    for (const button of buttons.values()) button.disabled = disabled;
  };

  const selectMode = async (mode: ExtensionAutoStarMode, enabled: boolean | null) => {
    if (saving || mode === currentMode) return;
    const previousMode = currentMode;
    applyMode(mode);
    setDisabled(true);
    description.dataset.invalid = "false";
    description.textContent = text.description;
    const state = await runBoundedRendererUpdateRequest(() => save(enabled), signal).catch(
      () => null,
    );
    if (signal.aborted) return;
    setDisabled(false);
    if (state) {
      show(state);
      return;
    }
    applyMode(previousMode);
    description.dataset.invalid = "true";
    description.textContent = text.saveFailed;
  };

  for (let index = 0; index < MODES.length; index += 1) {
    const entry = MODES[index]!;
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "radio");
    button.dataset.mode = entry.mode;
    button.textContent = text.modes[entry.mode];
    button.className = [
      "cursor-pointer rounded-md border-0 bg-transparent px-2.5 py-1 text-xs leading-5 font-medium whitespace-nowrap",
      "text-settings-muted transition-colors hover:text-settings-text",
      "disabled:cursor-wait disabled:opacity-60",
      "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-settings-focus",
      "data-[state=active]:bg-settings-panel data-[state=active]:text-settings-text data-[state=active]:shadow-[0_1px_2px_rgb(0_0_0/0.12)]",
    ].join(" ");
    button.addEventListener("click", () => {
      void selectMode(entry.mode, entry.enabled);
    });
    button.addEventListener("keydown", (event) => {
      if (saving) return;
      let delta = 0;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") delta = 1;
      else if (event.key === "ArrowLeft" || event.key === "ArrowUp") delta = -1;
      if (delta === 0) return;
      event.preventDefault();
      const next = MODES[(index + delta + MODES.length) % MODES.length]!;
      buttons.get(next.mode)?.focus();
      void selectMode(next.mode, next.enabled);
    });
    buttons.set(entry.mode, button);
    control.append(button);
  }

  applyMode("ask");
  item.append(copy, control);
  card.append(item);

  const show = (state: ExtensionAutoStarState) => {
    applyMode(extensionAutoStarModeFromEnabled(state.enabled));
    group.hidden = !state.ghAvailable;
  };

  void runBoundedRendererUpdateRequest(() => read(), signal)
    .then((state) => {
      if (!signal.aborted) show(state);
    })
    .catch(() => {});

  return group;
}
