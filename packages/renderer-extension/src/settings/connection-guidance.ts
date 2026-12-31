import type { CodexhostError } from "@codexhost/shared-contracts";

import { createRendererSettingsIcon, type RendererSettingsIconName } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

export type ConnectionGuidanceCode =
  "authenticationRequired" | "configurationRequired" | "credentialAccessRequired";

export function connectionGuidanceCode(
  error: Pick<CodexhostError, "code"> | null | undefined,
): ConnectionGuidanceCode | null {
  if (!error) return null;
  if (
    error.code === "authenticationRequired" ||
    error.code === "configurationRequired" ||
    error.code === "credentialAccessRequired"
  ) {
    return error.code;
  }
  return null;
}

export function isConnectionGuidanceError(
  error: Pick<CodexhostError, "code"> | null | undefined,
): boolean {
  return connectionGuidanceCode(error) !== null;
}

export function connectionGuidanceStatusLabel(
  code: ConnectionGuidanceCode,
  messages: RendererSettingsMessages,
): string {
  if (code === "authenticationRequired") return messages.connectionLoginRequired;
  if (code === "configurationRequired") return messages.connectionConfigurationRequired;
  return messages.connectionCredentialAccessRequired;
}

export function connectionGuidanceActionLabel(
  code: ConnectionGuidanceCode,
  messages: RendererSettingsMessages,
): string {
  if (code === "authenticationRequired") return messages.connectionGoSignIn;
  if (code === "configurationRequired") return messages.connectionGoConfigure;
  return messages.connectionGoAuthorize;
}

export function connectionGuidanceIconName(code: ConnectionGuidanceCode): RendererSettingsIconName {
  if (code === "authenticationRequired") return "key-round";
  if (code === "configurationRequired") return "sliders";
  return "shield-check";
}

export interface ConnectionGuidanceCardOptions {
  readonly code: ConnectionGuidanceCode;
  readonly title?: string;
  readonly description?: string;
  readonly onRecheck?: () => void;
  readonly recheckLabel?: string;
  readonly recheckingLabel?: string;
  readonly recheckDisabled?: boolean;
  readonly diagnosticText?: string;
}

/**
 * Calm guidance surface for Agents that require user sign-in, configuration, or
 * credential authorization rather than reporting a system fault.
 */
export function createConnectionGuidanceCard(
  document: Document,
  messages: RendererSettingsMessages,
  options: ConnectionGuidanceCardOptions,
): HTMLElement {
  const card = document.createElement("div");
  card.className = "settings-connection-guidance-card";
  card.dataset.connectionGuidanceCode = options.code;

  const iconWrap = document.createElement("div");
  iconWrap.className = "settings-connection-guidance-card__icon";
  iconWrap.setAttribute("aria-hidden", "true");
  iconWrap.append(createRendererSettingsIcon(connectionGuidanceIconName(options.code), 20));

  const title = document.createElement("strong");
  title.className = "settings-connection-guidance-card__title";
  title.textContent =
    options.title ??
    (options.code === "authenticationRequired"
      ? messages.connectionLoginTitle
      : options.code === "configurationRequired"
        ? messages.connectionConfigurationTitle
        : messages.connectionCredentialAccessTitle);

  const description = document.createElement("p");
  description.className = "settings-connection-guidance-card__description";
  description.textContent =
    options.description ??
    (options.code === "authenticationRequired"
      ? messages.connectionLoginDescription
      : options.code === "configurationRequired"
        ? messages.connectionConfigurationDescription
        : messages.connectionCredentialAccessDescription);

  card.append(iconWrap, title, description);

  if (options.onRecheck) {
    const actions = document.createElement("div");
    actions.className = "settings-connection-guidance-card__actions";
    const recheck = document.createElement("button");
    recheck.type = "button";
    recheck.className = "settings-command-button settings-command-button--secondary";
    recheck.dataset.connectionAction = "recheck-guidance";
    recheck.disabled = options.recheckDisabled === true;
    recheck.textContent = options.recheckLabel ?? messages.connectionRecheck;
    recheck.addEventListener("click", () => {
      if (recheck.disabled) return;
      recheck.disabled = true;
      recheck.textContent = options.recheckingLabel ?? messages.connectionRefreshing;
      options.onRecheck?.();
    });
    actions.append(recheck);
    card.append(actions);
  }

  if (options.diagnosticText) {
    const details = document.createElement("details");
    details.className = "settings-connection-guidance-details";
    const summary = document.createElement("summary");
    summary.className = "settings-connection-guidance-details__summary";
    const chevron = document.createElement("span");
    chevron.className = "settings-connection-guidance-details__chevron";
    chevron.setAttribute("aria-hidden", "true");
    chevron.append(createRendererSettingsIcon("chevron-right", 13));
    const label = document.createElement("span");
    label.textContent = messages.connectionGuidanceDetailsToggle;
    summary.append(chevron, label);
    const log = document.createElement("pre");
    log.className = "settings-connection-stderr";
    log.textContent = options.diagnosticText;
    details.append(summary, log);
    card.append(details);
  }

  return card;
}
