import type { RendererSettingsPageDefinition } from "./core.js";
import type { RendererSettingsMessages } from "./localization.js";

export interface HarnessSchedulesPageOptions {
  openSchedules(signal: AbortSignal): Promise<void>;
}

/** Sidebar shortcut; Desktop owns the schedule list and all task operations. */
export function createHarnessSchedulesPage(
  messages: RendererSettingsMessages,
  options: HarnessSchedulesPageOptions,
): RendererSettingsPageDefinition {
  return {
    id: "harness-schedules",
    label: messages.schedulesLabel,
    icon: "schedules",
    mount(context) {
      const navigate = () => {
        context.content.replaceChildren();
        void context.runLatest((signal) => options.openSchedules(signal), {
          success() {},
          failure() {
            const document = context.content.ownerDocument;
            const status = document.createElement("p");
            status.setAttribute("role", "status");
            status.className = "text-sm text-settings-muted";
            status.textContent = messages.schedulesOpenFailed;
            const retry = document.createElement("button");
            retry.type = "button";
            retry.className =
              "rounded-lg px-3 py-2 text-sm text-settings-text hover:bg-settings-hover focus-visible:outline-2 focus-visible:outline-settings-focus";
            retry.textContent = messages.schedulesRetry;
            retry.addEventListener("click", navigate);
            context.content.replaceChildren(status, retry);
          },
        });
      };
      navigate();
      return undefined;
    },
  };
}
