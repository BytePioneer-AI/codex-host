import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import type { AccountUsageDisplay } from "./accounts-usage.js";

export function createAccountsToolbar(
  document: Document,
  messages: RendererSettingsMessages,
  onDisplayChange: (display: AccountUsageDisplay) => void,
) {
  const toolbar = document.createElement("div");
  toolbar.className = "settings-account-toolbar";

  const connected = document.createElement("div");
  connected.className = "settings-account-count";
  const connectedLabel = document.createElement("span");
  connectedLabel.textContent = messages.accountConnected;
  const connectedCount = document.createElement("span");
  connected.append(connectedLabel, connectedCount);

  const privacyToggle = document.createElement("button");
  privacyToggle.type = "button";
  privacyToggle.className = "settings-icon-button settings-account-privacy-toggle";
  const updatePrivacyToggle = (hideEmails: boolean): void => {
    const label = hideEmails ? messages.accountEmailsShow : messages.accountEmailsHide;
    privacyToggle.title = label;
    privacyToggle.setAttribute("aria-label", label);
    privacyToggle.setAttribute("aria-pressed", String(hideEmails));
    privacyToggle.replaceChildren(createRendererSettingsIcon(hideEmails ? "eye-off" : "eye", 15));
  };
  updatePrivacyToggle(false);

  const searchWrapper = document.createElement("label");
  searchWrapper.className = "settings-account-search";
  const search = document.createElement("input");
  search.type = "search";
  search.name = "account-search";
  search.autocomplete = "off";
  search.spellcheck = false;
  search.placeholder = messages.accountSearch;
  search.setAttribute("aria-label", messages.accountSearch);
  searchWrapper.append(createRendererSettingsIcon("search", 15), search);

  const displayControls = document.createElement("div");
  displayControls.className = "settings-account-display-controls";
  displayControls.setAttribute("role", "group");
  displayControls.setAttribute("aria-label", messages.accountCreditsRemainingQuota);
  const displayButtons = new Map<AccountUsageDisplay, HTMLButtonElement>();
  for (const display of ["used", "remaining"] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent =
      display === "used" ? messages.accountCreditsUsed : messages.accountCreditsRemaining;
    button.addEventListener("click", () => {
      onDisplayChange(display);
    });
    displayButtons.set(display, button);
    displayControls.append(button);
  }

  const refreshUsage = document.createElement("button");
  refreshUsage.type = "button";
  refreshUsage.className = "settings-icon-button";
  refreshUsage.title = messages.accountCreditsRefresh;
  refreshUsage.setAttribute("aria-label", messages.accountCreditsRefresh);
  refreshUsage.append(createRendererSettingsIcon("refresh", 15));

  const addAccountBtn = document.createElement("button");
  addAccountBtn.type = "button";
  addAccountBtn.className = "settings-account-add-btn";
  addAccountBtn.dataset.accountsAction = "add-account";
  addAccountBtn.setAttribute("aria-haspopup", "dialog");
  addAccountBtn.hidden = true;
  addAccountBtn.append(createRendererSettingsIcon("add", 14), messages.harnessAuth.addAccount);

  const toolbarRight = document.createElement("div");
  toolbarRight.className = "settings-account-toolbar__right";
  toolbarRight.append(displayControls, refreshUsage, addAccountBtn);

  toolbar.append(connected, privacyToggle, searchWrapper, toolbarRight);

  return {
    toolbar,
    connectedCount,
    privacyToggle,
    updatePrivacyToggle,
    search,
    displayButtons,
    refreshUsage,
    addAccountBtn,
  };
}
