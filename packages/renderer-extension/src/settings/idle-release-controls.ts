import {
  IDLE_RELEASE_TIMEOUT_MINUTES_MAX,
  IDLE_RELEASE_TIMEOUT_MINUTES_MIN,
  idleReleaseSettingsSchema,
  type IdleReleaseSettings,
} from "@codexhost/shared-contracts";
import {
  IDLE_RELEASE_CHANGE_EVENT,
  IDLE_RELEASE_STATUS_EVENT,
  readIdleReleasePreference,
  writeIdleReleasePreference,
  type IdleReleaseSyncStatus,
} from "../renderer-idle-release-preference.js";
import { rendererHarnessPreferenceStatus } from "../renderer-harness-preferences.js";
import type { RendererSettingsMessages } from "./localization.js";
import type { RendererSettingsPageMountContext } from "./core.js";
import { mountLoadedSessionsTable, type LoadedSessionsClient } from "./loaded-sessions-table.js";
import {
  mountCodexIsolationControls,
  type CodexIsolationClient,
} from "./codex-isolation-controls.js";
import {
  mountStorageWorktreesControls,
  type StorageWorktreesClient,
} from "./storage-worktrees-controls.js";
import {
  createNumberField,
  createPreferenceGroup,
  createPreferenceItem,
  createPreferenceSwitch,
  preferenceId,
} from "./preference-ui.js";

export interface MountIdleReleaseControlsOptions {
  readonly headingTarget?: {
    readonly header: HTMLElement;
    readonly headingId: string;
  };
}

export function mountIdleReleaseControls(
  context: RendererSettingsPageMountContext,
  messages: RendererSettingsMessages,
  getLoadedSessionsClient: () =>
    (LoadedSessionsClient & StorageWorktreesClient & CodexIsolationClient) | null,
  options?: MountIdleReleaseControlsOptions,
): () => void {
  const { content } = context;
  const document = content.ownerDocument;
  const owner = document.defaultView;
  if (!owner) return () => undefined;
  let group: HTMLElement;
  let header: HTMLElement;
  let card: HTMLElement;
  if (options?.headingTarget) {
    group = document.createElement("section");
    group.setAttribute("aria-labelledby", options.headingTarget.headingId);
    header = options.headingTarget.header;
    card = document.createElement("div");
    card.className = "rounded-[12px] border-0 bg-settings-panel shadow-settings-card";
    group.append(card);
  } else {
    ({ group, header, card } = createPreferenceGroup(document, messages.idleReleaseSection));
  }

  const status = document.createElement("div");
  status.className =
    "group/status ml-auto inline-flex items-center gap-1.5 text-xs leading-[18px] text-settings-muted data-[state=failed]:text-settings-danger data-[state=unavailable]:text-settings-warning";
  const statusDot = document.createElement("span");
  statusDot.setAttribute("aria-hidden", "true");
  statusDot.className =
    "size-1.5 shrink-0 rounded-full bg-settings-subtle group-data-[state=failed]/status:bg-settings-danger group-data-[state=unavailable]/status:bg-settings-warning";
  const statusText = document.createElement("span");
  statusText.setAttribute("role", "status");
  status.append(statusDot, statusText);
  header.append(status);

  const enabledId = preferenceId("idle-release-enabled");
  const toggle = createPreferenceItem(document, {
    title: messages.idleReleaseTitle,
    description: messages.idleReleaseDescription,
    controlId: enabledId,
    help: { label: messages.idleReleaseHelpLabel, lines: messages.idleReleaseHelp },
  });
  const enabled = createPreferenceSwitch(document, enabledId, toggle.description.id);
  toggle.item.append(enabled);

  const minutesId = preferenceId("idle-release-minutes");
  const timeout = createPreferenceItem(document, {
    title: messages.idleReleaseTimeout,
    description: messages.idleReleaseTimeoutDescription,
    controlId: minutesId,
  });
  const { field, control: minutes } = createNumberField(document, {
    id: minutesId,
    describedBy: timeout.description.id,
    unit: messages.idleReleaseMinutes,
    min: IDLE_RELEASE_TIMEOUT_MINUTES_MIN,
    max: IDLE_RELEASE_TIMEOUT_MINUTES_MAX,
  });
  timeout.item.append(field);
  const timeoutCollapse = document.createElement("div");
  timeoutCollapse.id = preferenceId("idle-release-timeout");
  timeoutCollapse.className =
    "settings-idle-timeout-row relative before:pointer-events-none before:absolute before:top-0 before:right-4 before:left-4 before:h-px before:bg-settings-divider";
  const timeoutInner = document.createElement("div");
  timeoutInner.className = "settings-idle-timeout-row__inner";
  timeout.item.className = timeout.item.className.replace(
    " before:pointer-events-none before:absolute before:top-0 before:right-4 before:left-4 before:h-px before:bg-settings-divider first:before:hidden",
    "",
  );
  timeoutInner.append(timeout.item);
  timeoutCollapse.append(timeoutInner);
  enabled.setAttribute("aria-controls", timeoutCollapse.id);
  card.append(toggle.item, timeoutCollapse);
  content.append(group);
  const disposeTable = mountLoadedSessionsTable(
    { ...context, content: card },
    messages,
    getLoadedSessionsClient,
  );
  const disposeCodexIsolation = mountCodexIsolationControls(
    context,
    messages,
    getLoadedSessionsClient,
  );
  const disposeStorage = mountStorageWorktreesControls(context, messages, getLoadedSessionsClient);

  const statusMessages: Record<Exclude<IdleReleaseSyncStatus, "applied">, string> = {
    pending: messages.idleReleasePending,
    unavailable: messages.idleReleaseUnavailable,
    failed: messages.idleReleaseFailed,
  };
  const showStatus = (value: IdleReleaseSyncStatus): void => {
    status.dataset.state = value;
    // An applied setting needs no message; only pending, unsupported or failed sync is shown.
    status.hidden = value === "applied";
    statusText.textContent = value === "applied" ? "" : statusMessages[value];
  };
  const setInvalid = (invalid: boolean): void => {
    field.dataset.invalid = String(invalid);
    timeout.description.dataset.invalid = String(invalid);
    timeout.description.textContent = invalid
      ? messages.idleReleaseInvalid
      : messages.idleReleaseTimeoutDescription;
    minutes.setAttribute("aria-invalid", String(invalid));
    minutes.setCustomValidity(invalid ? messages.idleReleaseInvalid : "");
  };
  const sync = (): void => {
    const settings = readIdleReleasePreference(owner);
    enabled.checked = settings.enabled;
    // The timeout only matters while release is enabled; collapsing it discards an invalid draft.
    timeoutCollapse.dataset.open = String(settings.enabled);
    timeoutCollapse.setAttribute("aria-hidden", String(!settings.enabled));
    timeoutCollapse.inert = !settings.enabled;
    if (!settings.enabled && minutes.getAttribute("aria-invalid") === "true") setInvalid(false);
    // Otherwise keep an invalid draft visible until the user corrects it.
    if (minutes.getAttribute("aria-invalid") !== "true") {
      minutes.value = String(settings.timeoutMinutes);
    }
  };
  const save = (settings: IdleReleaseSettings): void => {
    if (writeIdleReleasePreference(owner, settings)) return;
    sync();
    showStatus("failed");
  };

  enabled.addEventListener("change", () => {
    save({ ...readIdleReleasePreference(owner), enabled: enabled.checked });
  });
  minutes.addEventListener("change", () => {
    const parsed = idleReleaseSettingsSchema.safeParse({
      ...readIdleReleasePreference(owner),
      timeoutMinutes: minutes.valueAsNumber,
    });
    setInvalid(!parsed.success);
    if (parsed.success) save(parsed.data);
  });
  minutes.addEventListener("input", () => {
    if (minutes.getAttribute("aria-invalid") === "true") setInvalid(false);
  });
  const onStatus = (event: Event): void =>
    showStatus((event as CustomEvent<IdleReleaseSyncStatus>).detail);
  owner.addEventListener(IDLE_RELEASE_CHANGE_EVENT, sync);
  owner.addEventListener(IDLE_RELEASE_STATUS_EVENT, onStatus);
  sync();
  showStatus(rendererHarnessPreferenceStatus());
  return () => {
    disposeTable();
    disposeCodexIsolation();
    disposeStorage();
    owner.removeEventListener(IDLE_RELEASE_CHANGE_EVENT, sync);
    owner.removeEventListener(IDLE_RELEASE_STATUS_EVENT, onStatus);
  };
}
