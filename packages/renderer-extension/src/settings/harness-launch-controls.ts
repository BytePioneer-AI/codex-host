import type { HarnessLaunchSettings } from "@codexhost/shared-contracts";
import type { ConnectionListItem } from "./connection-row.js";
import type { RendererConnectionDiagnostics } from "./connections-page.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

export interface LaunchPathDraft {
  source: string;
  name: string;
  path: string;
}

export type HarnessLaunchControls = ReturnType<typeof createHarnessLaunchControls>;

export function appendHarnessLaunchControls(
  body: HTMLElement,
  messages: RendererSettingsMessages,
  item: ConnectionListItem,
  hostId: string,
  diagnostics: RendererConnectionDiagnostics | null,
  existing: HarnessLaunchControls | null,
  compatibility: HTMLElement | null,
): HarnessLaunchControls | null {
  const agent = item.agentSnapshot?.agent;
  const plugin = item.agentSnapshot?.plugin;
  if (
    hostId !== "local" ||
    !agent ||
    !plugin?.launchCommand ||
    !diagnostics?.getLaunchSettings ||
    !diagnostics.setLaunchSettings
  )
    return null;
  const get = diagnostics.getLaunchSettings.bind(diagnostics);
  const set = diagnostics.setLaunchSettings.bind(diagnostics);
  const controls =
    existing ??
    createHarnessLaunchControls(body.ownerDocument, messages, agent, {
      get: (id = agent) => get(hostId, id),
      set: (path) => set(hostId, agent, path),
    });
  controls.showCompatibility(compatibility, plugin.links?.documentation, item);
  body.append(controls.element);
  return controls;
}

function createHarnessLaunchControls(
  document: Document,
  messages: RendererSettingsMessages,
  agent: string,
  settings: {
    get(id?: string): Promise<HarnessLaunchSettings>;
    set(path: string | null): Promise<HarnessLaunchSettings>;
  },
) {
  const dsh = agent === "deepseek-harness";
  const zh = messages.locale === "zh-CN";
  const advanced = dsh ? document.createElement("details") : null;
  const section = document.createElement("section");
  section.className = "settings-harness-launch";
  section.dataset.harnessLaunch = agent;
  const label = document.createElement("label");
  const pathLabel = dsh ? messages.dshLaunchPathLabel : messages.launchPathLabel;
  label.textContent = pathLabel;
  const input = document.createElement("input");
  input.type = "text";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.placeholder = dsh
    ? messages.dshLaunchPathPlaceholder
    : zh
      ? "应用安装目录的绝对路径"
      : messages.locale === "es"
        ? "Directorio de instalación absoluto"
        : "Absolute installation directory";
  input.setAttribute("aria-label", pathLabel);
  label.append(input);
  const help = document.createElement("p");
  const defaultHelp =
    messages.locale === "zh-CN"
      ? "填写插件对应应用的安装目录；清除后恢复自动发现。修改后需重启 codexhost。"
      : messages.locale === "es"
        ? "Elige el directorio de instalación de la aplicación; bórralo para restaurar la detección automática. Reinicia codexhost después de cambiarlo."
        : "Choose the application's installation directory; clear it to restore automatic discovery. Restart codexhost after changing it.";
  help.textContent = dsh ? messages.dshLaunchPathHelp : defaultHelp;
  const actions = document.createElement("div");
  actions.className = "settings-harness-launch__actions";
  const save = document.createElement("button");
  save.type = "button";
  save.className = "settings-command-button settings-command-button--tinted";
  save.textContent = messages.launchPathSave;
  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "settings-command-button settings-command-button--secondary";
  reset.textContent = dsh ? messages.dshLaunchPathReset : messages.launchPathReset;
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  actions.append(save, reset);
  section.append(label, help, actions, status);
  const summary = advanced ? document.createElement("summary") : null;
  const summaryLabel = advanced ? document.createElement("span") : null;
  if (advanced && summary && summaryLabel) {
    advanced.className = "group/dsh";
    summary.className =
      "flex cursor-pointer list-none items-center gap-1 py-1 text-xs font-medium [&::-webkit-details-marker]:hidden";
    const chevron = createRendererSettingsIcon("chevron-right", 14);
    chevron.classList.add("group-open/dsh:rotate-90");
    summaryLabel.textContent = messages.dshAdvancedSettings;
    summary.append(chevron, summaryLabel);
    advanced.append(summary, section);
  }

  let draft: LaunchPathDraft | undefined;
  let savedPath: string | null = null;
  let guide: { path: string; name: string; open(path: string): void } | undefined;
  const open = document.createElement("button");
  open.type = "button";
  open.className = "settings-command-button settings-command-button--secondary";
  open.addEventListener("click", () => {
    if (!busy && savedPath && savedPath === input.value && guide?.path === savedPath)
      guide.open(savedPath);
  });
  let busy = true;
  let loaded = false;
  let loadFailed = false;
  const controls = () => {
    input.disabled = busy || !loaded;
    save.disabled = busy || !loaded || !input.value.trim();
    reset.disabled =
      busy || !loaded || Boolean(draft) || (dsh && savedPath === null && !loadFailed);
    if (agent !== "workbuddy" && agent !== "workbuddy-cn") return;
    if (guide && savedPath && savedPath === input.value && !draft && guide.path === savedPath) {
      help.textContent = messages.launchPathMismatch.replace("{target}", guide.name);
      open.disabled = busy;
      if (open.parentElement !== actions) actions.append(open);
    } else {
      help.textContent = defaultHelp;
      open.remove();
    }
  };
  const show = (value: HarnessLaunchSettings) => {
    if (advanced && summaryLabel) {
      summaryLabel.textContent = value.path ? messages.dshCustomPath : messages.dshDefaultPath;
      if (value.restartRequired) advanced.open = true;
    }
    loadFailed = false;
    savedPath = value.path;
    input.value = value.path ?? "";
    status.textContent = value.restartRequired
      ? messages.launchPathRestart
      : value.path
        ? messages.launchPathSaved
        : messages.launchPathAutomatic;
  };
  const blockDraft = (message: string) => {
    loaded = false;
    status.textContent = message;
  };
  const persist = async (value: string | null) => {
    if (busy || !loaded || (draft && !value)) return;
    busy = true;
    controls();
    status.textContent = messages.launchPathSaving;
    try {
      if (draft) {
        // Recheck both saved paths after the user reviews the draft. The Host has no conditional write.
        try {
          const [source, target] = await Promise.all([settings.get(draft.source), settings.get()]);
          if (target.path) {
            show(target);
            return blockDraft(messages.launchPathOccupied);
          }
          if (source.path !== draft.path || !section.isConnected)
            return blockDraft(messages.launchPathCheckFailed);
        } catch {
          return blockDraft(messages.launchPathCheckFailed);
        }
      }
      show(await settings.set(value));
      if (draft) {
        status.textContent = messages.launchPathCleanup.replace("{source}", draft.name);
        draft = undefined;
      }
    } catch {
      if (advanced) advanced.open = true;
      status.textContent = messages.launchPathSaveError;
    } finally {
      busy = false;
      controls();
    }
  };
  input.addEventListener("input", controls);
  save.addEventListener("click", () => {
    if (input.value.trim()) void persist(input.value.trim());
  });
  reset.addEventListener("click", () => {
    void persist(null);
  });
  controls();
  status.textContent = messages.launchPathLoading;
  void settings
    .get()
    .then((value) => {
      loaded = true;
      show(value);
      if (draft) {
        if (value.path) return blockDraft(messages.launchPathOccupied);
        input.value = draft.path;
        status.textContent = messages.launchPathDraft.replace("{source}", draft.name);
      }
    })
    .catch(() => {
      if (draft) return blockDraft(messages.launchPathCheckFailed);
      // Saving or resetting replaces unreadable settings without reading them first.
      loaded = true;
      if (advanced) advanced.open = true;
      loadFailed = true;
      status.textContent = messages.launchPathLoadError;
    })
    .finally(() => {
      busy = false;
      controls();
      if (draft && section.isConnected) {
        if (loaded) input.focus();
        else status.scrollIntoView?.({ block: "nearest" });
      }
    });
  return {
    element: advanced ?? section,
    showCompatibility(
      notice: HTMLElement | null,
      documentation: string | undefined,
      item: ConnectionListItem,
    ) {
      if (!advanced || !summary) return;
      if (item.error || item.availability === "notInstalled") advanced.open = true;
      advanced.replaceChildren(summary, section);
      if (!notice) return;
      notice.className = "mt-3 whitespace-pre-line text-xs text-settings-muted";
      if (documentation) {
        const link = document.createElement("a");
        link.href = documentation;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.className = "mt-2 flex items-center gap-1 text-settings-focus hover:underline";
        link.append(
          messages.dshVerificationHistory,
          createRendererSettingsIcon("external-link", 12),
        );
        notice.append(link);
      }
      advanced.append(notice);
    },
    updateGuide(
      item: ConnectionListItem,
      items: readonly ConnectionListItem[],
      select: (target: ConnectionListItem, draft: LaunchPathDraft) => void,
      incoming?: LaunchPathDraft,
    ) {
      if (agent !== "workbuddy" && agent !== "workbuddy-cn") return;
      if (incoming) draft = incoming;
      guide = undefined;
      const targetId = agent === "workbuddy" ? "workbuddy-cn" : "workbuddy";
      const target = items.find((candidate) => candidate.key === targetId);
      const error = item.error;
      if (
        target?.agentSnapshot?.plugin?.launchCommand &&
        target.availability !== "disabled" &&
        error?.code === "invalidRequest" &&
        error.retryable === false
      ) {
        // The adapter reports the release mismatch as text, optionally prefixed by the Host.
        const suffix = ` is ${target.name}, not ${item.name}; select the ${targetId} Harness for it`;
        if (error.message.endsWith(suffix)) {
          const prefix = item.name + ": ";
          const path = error.message.slice(
            error.message.startsWith(prefix) ? prefix.length : 0,
            -suffix.length,
          );
          open.textContent = messages.launchPathOpen.replace("{target}", target.name);
          guide = {
            path,
            name: target.name,
            open: (path) => select(target, { source: agent, name: item.name, path }),
          };
        }
      }
      controls();
    },
  };
}
