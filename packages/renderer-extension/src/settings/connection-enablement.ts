import type { HarnessEnablementSetResult } from "@codexhost/shared-contracts";
import type { RendererSettingsMessages } from "./localization.js";
import { createPreferenceSwitch, preferenceId } from "./preference-ui.js";

export interface ConnectionEnablementControl {
  enabled: boolean;
  save(enabled: boolean): Promise<HarnessEnablementSetResult | undefined>;
}

export function createConnectionEnablementSwitch(
  document: Document,
  messages: RendererSettingsMessages,
  signal: AbortSignal,
) {
  const element = document.createElement("div");
  element.dataset.connectionEnablement = "";
  const label = document.createElement("label");
  label.className = "flex w-fit items-center gap-3 text-xs pointer-coarse:min-h-11";
  const title = document.createElement("span");
  const feedback = document.createElement("div");
  feedback.id = preferenceId("harness-enablement-feedback");
  feedback.className = "text-xs text-settings-muted";
  feedback.setAttribute("role", "status");
  feedback.hidden = true;
  const input = createPreferenceSwitch(document, preferenceId("harness-enablement"), feedback.id);
  input.className = input.className.replace(
    "checked:bg-settings-focus",
    "checked:bg-settings-muted",
  );
  label.append(title, input);
  element.append(label, feedback);

  let current: ConnectionEnablementControl;
  let saving = false;
  input.addEventListener("click", (event) => {
    if (saving) event.preventDefault();
  });
  input.addEventListener("change", async () => {
    const enabled = input.checked;
    input.checked = current.enabled;
    if (saving || signal.aborted || enabled === current.enabled) return;
    saving = true;
    input.setAttribute("aria-disabled", "true");
    feedback.hidden = true;
    try {
      if (await current.save(enabled)) return;
    } catch {
      // Both an unavailable setter and a failed write leave the previous value selected.
    } finally {
      saving = false;
      input.setAttribute("aria-disabled", "false");
    }
    feedback.textContent = messages.connectionEnablementError;
    feedback.hidden = false;
  });
  return {
    element,
    input,
    update(name: string, control: ConnectionEnablementControl) {
      current = control;
      title.textContent = messages.connectionEnablementLabel.replace("{name}", name);
      input.checked = control.enabled;
    },
  };
}
