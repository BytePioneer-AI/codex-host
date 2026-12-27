import type { UpdatePreferences, UpdatePreferencesSetParams } from "@codexhost/shared-contracts";

import type { RendererSettingsPageMountContext } from "./core.js";
import type { RendererSettingsMessages } from "./localization.js";
import { createPreferenceItem, createPreferenceSwitch, preferenceId } from "./preference-ui.js";

export interface UpdatePreferencesClient {
  readUpdatePreferences?(): Promise<UpdatePreferences>;
  setUpdatePreferences?(params: UpdatePreferencesSetParams): Promise<UpdatePreferences>;
}

/**
 * Renders the "Download updates in the background" preference toggle on the
 * Updates settings page, degrading gracefully on Hosts without the RPC method.
 */
export function mountUpdatePreferencesControl(
  context: RendererSettingsPageMountContext,
  messages: RendererSettingsMessages,
  getClient: () => UpdatePreferencesClient | null,
  options: {
    onChanged?(enabled: boolean): void;
  } = {},
): HTMLElement {
  const document = context.content.ownerDocument;
  const group = document.createElement("section");
  group.className = "settings-update-group settings-update-preferences";
  const heading = document.createElement("h2");
  heading.id = preferenceId("update-preferences-heading");
  heading.className = "settings-update-group__title";
  heading.textContent = messages.updatePreferencesGroup;
  group.setAttribute("aria-labelledby", heading.id);
  const card = document.createElement("div");
  card.className = "settings-update-group__card";
  group.append(heading, card);

  const controlId = preferenceId("update-background-staging");
  const { item, description } = createPreferenceItem(document, {
    title: messages.updateBackgroundStagingTitle,
    description: messages.updateBackgroundStagingDescription,
    controlId,
  });
  const toggle = createPreferenceSwitch(document, controlId, description.id);
  toggle.checked = true;
  toggle.disabled = true;
  item.append(toggle);
  card.append(item);

  const client = getClient();
  if (!client?.readUpdatePreferences || !client?.setUpdatePreferences) {
    group.hidden = true;
    return group;
  }

  const readPreferences = client.readUpdatePreferences.bind(client);
  const setPreferences = client.setUpdatePreferences.bind(client);
  let saving = false;
  let hydrated = false;

  const setErrorState = (invalid: boolean): void => {
    if (invalid) {
      description.dataset.invalid = "true";
      description.textContent = messages.updatePreferencesSaveFailed;
    } else {
      delete description.dataset.invalid;
      description.textContent = messages.updateBackgroundStagingDescription;
    }
  };

  void readPreferences().then(
    (preferences) => {
      if (context.signal.aborted) return;
      hydrated = true;
      toggle.checked = preferences.backgroundStagingEnabled;
      toggle.disabled = saving;
      setErrorState(false);
    },
    () => {
      if (context.signal.aborted) return;
      group.hidden = true;
    },
  );

  toggle.addEventListener("change", () => {
    if (!hydrated || saving) return;
    const next = toggle.checked;
    const previous = !next;
    saving = true;
    toggle.disabled = true;
    setErrorState(false);
    void setPreferences({ backgroundStagingEnabled: next }).then(
      (saved) => {
        if (context.signal.aborted) return;
        saving = false;
        toggle.checked = saved.backgroundStagingEnabled;
        toggle.disabled = false;
        setErrorState(false);
        options.onChanged?.(saved.backgroundStagingEnabled);
      },
      () => {
        if (context.signal.aborted) return;
        saving = false;
        toggle.checked = previous;
        toggle.disabled = false;
        setErrorState(true);
      },
    );
  });

  return group;
}
