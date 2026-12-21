import type { MacOsLocalSigningStatus, UpdateInstallation } from "@codexhost/shared-contracts";

import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import { preferenceId } from "./preference-ui.js";

export interface MacOsSigningClient {
  getMacOsSigningStatus?(): Promise<MacOsLocalSigningStatus | null>;
  setupMacOsSigning?(): Promise<MacOsLocalSigningStatus>;
  removeMacOsSigning?(): Promise<MacOsLocalSigningStatus>;
}

export interface MacOsSigningController {
  readonly card: HTMLElement;
  sync(options: {
    installation: UpdateInstallation | null;
    client: MacOsSigningClient | null;
  }): void;
}

function createSigningHelpTooltip(
  document: Document,
  label: string,
  lines: readonly string[],
): HTMLElement {
  const wrapper = document.createElement("span");
  wrapper.className = "settings-update-help";

  const button = document.createElement("button");
  button.type = "button";
  button.className = "settings-update-help__trigger";
  button.setAttribute("aria-label", label);
  button.append(createRendererSettingsIcon("help", 14));

  const tooltip = document.createElement("div");
  tooltip.id = preferenceId("macos-signing-help");
  tooltip.className = "settings-update-help__tooltip";
  tooltip.setAttribute("role", "tooltip");

  const list = document.createElement("ul");
  list.className = "settings-update-help__list";
  for (const line of lines) {
    const item = document.createElement("li");
    item.textContent = line;
    list.append(item);
  }
  tooltip.append(list);

  button.setAttribute("aria-describedby", tooltip.id);
  button.addEventListener("keydown", (event) => {
    if (event.key === "Escape") button.blur();
  });

  wrapper.append(button, tooltip);
  return wrapper;
}

export function createMacOsSigningSection(
  document: Document,
  messages: RendererSettingsMessages,
  signal: AbortSignal,
): MacOsSigningController {
  const section = document.createElement("section");
  section.className = "settings-update-group settings-macos-signing";
  section.hidden = true;

  const switchId = preferenceId("macos-signing-switch");
  const descriptionId = preferenceId("macos-signing-desc");
  const groupTitleId = preferenceId("macos-signing-group");
  section.setAttribute("aria-labelledby", groupTitleId);

  // Build stable DOM once so switch thumb transitions run smoothly on state updates.
  const groupTitle = document.createElement("h2");
  groupTitle.id = groupTitleId;
  groupTitle.className = "settings-update-group__title";
  groupTitle.textContent = messages.updateOptionsGroup;

  const groupCard = document.createElement("div");
  groupCard.className = "settings-update-group__card";

  const row = document.createElement("div");
  row.className = "settings-update-row settings-macos-signing__row";

  const copy = document.createElement("div");
  copy.className = "settings-macos-signing__copy";

  const titleRow = document.createElement("div");
  titleRow.className = "settings-macos-signing__title-row";

  const title = document.createElement("label");
  title.className = "settings-macos-signing__title";
  title.htmlFor = switchId;
  title.textContent = messages.macosSigningTitle;

  const helpTooltip = createSigningHelpTooltip(
    document,
    messages.macosSigningHelpLabel,
    messages.macosSigningHelpLines,
  );

  const badge = document.createElement("span");
  badge.className = "settings-macos-signing__badge";
  badge.dataset.state = "warn";
  badge.textContent = messages.macosSigningStatusNeedsResign;
  badge.hidden = true;

  titleRow.append(title, helpTooltip, badge);

  const description = document.createElement("p");
  description.id = descriptionId;
  description.className = "settings-macos-signing__description";
  description.textContent = messages.macosSigningDescription;

  copy.append(titleRow, description);

  const actions = document.createElement("div");
  actions.className = "settings-macos-signing__actions";

  const busyLabel = document.createElement("span");
  busyLabel.className = "settings-macos-signing__busy";
  busyLabel.setAttribute("role", "status");
  busyLabel.setAttribute("aria-live", "polite");
  busyLabel.hidden = true;

  const resignButton = document.createElement("button");
  resignButton.type = "button";
  resignButton.className = "settings-command-button settings-command-button--secondary";
  resignButton.hidden = true;

  const cleanupButton = document.createElement("button");
  cleanupButton.type = "button";
  cleanupButton.className = "settings-command-button settings-command-button--secondary";
  cleanupButton.hidden = true;

  const switchWrap = document.createElement("span");
  switchWrap.className = "settings-affect-switch";

  const switchInput = document.createElement("input");
  switchInput.type = "checkbox";
  switchInput.id = switchId;
  switchInput.className = "settings-affect-switch__input";
  switchInput.setAttribute("role", "switch");
  switchInput.setAttribute("aria-describedby", descriptionId);

  const track = document.createElement("span");
  track.className = "settings-affect-switch__track";
  track.setAttribute("aria-hidden", "true");
  const thumb = document.createElement("span");
  thumb.className = "settings-affect-switch__thumb";
  track.append(thumb);

  switchWrap.append(switchInput, track);
  actions.append(busyLabel, resignButton, cleanupButton, switchWrap);

  row.append(copy, actions);

  const errorRow = document.createElement("div");
  errorRow.className = "settings-macos-signing__error-row";
  errorRow.hidden = true;
  const errorMessage = document.createElement("p");
  errorMessage.className = "settings-update-error";
  errorMessage.setAttribute("role", "alert");
  errorRow.append(errorMessage);

  groupCard.append(row, errorRow);
  section.append(groupTitle, groupCard);

  let currentClient: MacOsSigningClient | null = null;
  let currentInstallation: UpdateInstallation | null = null;
  let status: MacOsLocalSigningStatus | null = null;
  let busy: "setup" | "remove" | null = null;
  let errorText: string | null = null;
  let loadedForClient: MacOsSigningClient | null = null;

  const runAction = (action: "setup" | "remove"): void => {
    if (busy || !currentClient) return;
    const invoke =
      action === "setup"
        ? currentClient.setupMacOsSigning?.bind(currentClient)
        : currentClient.removeMacOsSigning?.bind(currentClient);
    if (!invoke) return;
    busy = action;
    errorText = null;
    renderSection();
    void invoke()
      .then((next) => {
        if (signal.aborted) return;
        status = next;
        busy = null;
        renderSection();
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        busy = null;
        errorText = error instanceof Error ? error.message : String(error);
        renderSection();
      });
  };

  resignButton.addEventListener("click", () => runAction("setup"));
  cleanupButton.addEventListener("click", () => runAction("remove"));
  switchInput.addEventListener("change", () => {
    if (switchInput.checked) {
      runAction("setup");
    } else {
      runAction("remove");
    }
  });

  const renderSection = (): void => {
    const developerIdSigned = Boolean(status?.appSignedWithDeveloperId);
    const hasLegacyLocalSigning = Boolean(status?.enabled || status?.certificatePresent);
    const legacyCleanupMode = developerIdSigned && hasLegacyLocalSigning;
    const visible =
      currentInstallation === "macos-dmg" &&
      status !== null &&
      status.supported &&
      (!developerIdSigned || hasLegacyLocalSigning);
    section.hidden = !visible;
    if (!visible || !status) return;

    if (legacyCleanupMode) {
      title.removeAttribute("for");
      title.textContent = messages.macosSigningLegacyCleanupTitle;
      description.textContent = messages.macosSigningLegacyCleanupDescription;
      helpTooltip.hidden = true;
      badge.hidden = true;
      if (badge.parentElement) badge.remove();

      busyLabel.hidden = true;
      busyLabel.textContent = "";
      resignButton.hidden = true;
      switchWrap.hidden = true;

      cleanupButton.hidden = false;
      cleanupButton.disabled = busy !== null || !currentClient?.removeMacOsSigning;
      cleanupButton.textContent =
        busy === "remove"
          ? messages.macosSigningLegacyCleaningUp
          : messages.macosSigningLegacyCleanupButton;

      errorRow.hidden = !errorText;
      errorMessage.textContent = errorText ?? "";
      return;
    }

    title.htmlFor = switchId;
    title.textContent = messages.macosSigningTitle;
    description.textContent = messages.macosSigningDescription;
    helpTooltip.hidden = false;
    cleanupButton.hidden = true;
    switchWrap.hidden = false;

    const fullyActive =
      status.enabled && status.certificatePresent && status.appSignedWithLocalCert;
    const needsResign = status.enabled && !fullyActive;

    badge.hidden = !needsResign;
    if (needsResign) {
      badge.textContent = messages.macosSigningStatusNeedsResign;
      if (!badge.parentElement) titleRow.append(badge);
    } else if (badge.parentElement) {
      badge.remove();
    }

    busyLabel.hidden = busy === null;
    busyLabel.textContent =
      busy === "setup"
        ? messages.macosSigningSettingUp
        : busy === "remove"
          ? messages.macosSigningRemoving
          : "";

    resignButton.hidden = !needsResign;
    resignButton.disabled = busy !== null || !currentClient?.setupMacOsSigning;
    resignButton.textContent =
      busy === "setup" ? messages.macosSigningSettingUp : messages.macosSigningResignButton;

    const isOn = fullyActive || needsResign;
    const canToggle = isOn
      ? Boolean(currentClient?.removeMacOsSigning)
      : Boolean(currentClient?.setupMacOsSigning);
    const switchDisabled = busy !== null || !canToggle;

    if (switchDisabled) {
      switchWrap.dataset.disabled = "true";
    } else {
      delete switchWrap.dataset.disabled;
    }
    if (busy !== null) {
      switchInput.setAttribute("aria-busy", "true");
    } else {
      switchInput.removeAttribute("aria-busy");
    }
    switchInput.checked = isOn;
    switchInput.disabled = switchDisabled;

    errorRow.hidden = !errorText;
    errorMessage.textContent = errorText ?? "";
  };

  return {
    card: section,
    sync({ installation, client }) {
      currentInstallation = installation;
      currentClient = client;
      if (installation !== "macos-dmg" || !client?.getMacOsSigningStatus) {
        section.hidden = true;
        return;
      }
      renderSection();
      if (loadedForClient === client) return;
      loadedForClient = client;
      void client
        .getMacOsSigningStatus()
        .then((next) => {
          if (signal.aborted || !next) return;
          status = next;
          renderSection();
        })
        .catch(() => {
          // Older Hosts without macOS local signing keep the card hidden.
        });
    },
  };
}
