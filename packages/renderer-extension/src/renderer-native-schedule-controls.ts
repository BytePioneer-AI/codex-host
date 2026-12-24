import {
  nativeScheduleModelRows,
  readNativeScheduleForm,
  readNativeScheduleWorkspaces,
  type NativeScheduleWorkspace,
  type NativeScheduleWorkspaceThread,
  type NativeScheduleModel,
} from "@codexhost/desktop-control/renderer-bindings";
import {
  encodeHarnessPluginRoute,
  harnessModelRefFromKey,
  harnessModelRefKey,
  sameHarnessModelRef,
  type HarnessId,
  type HarnessModel,
  type HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";
import { createRendererAgentIcon } from "./renderer-agent-icon.js";
import type { RendererModelClient } from "./renderer-model-client.js";
import {
  createSchedulePicker,
  schedulePickerStyles,
  type SchedulePickerItem,
} from "./renderer-native-schedule-picker.js";

type ModelClient = Pick<RendererModelClient, "inspectHarness">;
type ModelRow = ReturnType<typeof nativeScheduleModelRows>[number];
type RowAppearance = { hidden: boolean; display: string; priority: string };
function restoreRow(row: ModelRow, appearance: RowAppearance) {
  row.hidden = appearance.hidden;
  row.style.setProperty("display", appearance.display, appearance.priority);
}
export interface NativeScheduleControlsOptions {
  getClient(): ModelClient | null;
  /** Already confirmed ready in the current local connection's cache. Never probes. */
  getAvailablePlugins(): readonly HarnessPluginDescriptor[];
  subscribeAvailability(listener: () => void): () => void;
  canRouteExternal(): boolean;
  createWorkspaceThread(
    input: { workspace: NativeScheduleWorkspace; model: string; title: string },
    signal: AbortSignal,
  ): Promise<NativeScheduleWorkspaceThread>;
  locale(): string;
}

/** Desktop owns task storage and navigation. Only an explicitly chosen external
 * workspace prepares a native chat before submitting the official target form.
 */
export function installRendererNativeScheduleControls(
  document: Document,
  options: NativeScheduleControlsOptions,
) {
  const view = document.defaultView ?? window;
  const mounted = new Map<HTMLFormElement, ReturnType<typeof mount>>();
  let disposed = false;
  let frame: number | null = null;
  const text = (zh: string, en: string, es: string) => {
    const locale = options.locale();
    return locale === "zh-CN" ? zh : locale === "es" ? es : en;
  };
  const schedule = () => {
    if (!disposed && frame === null) frame = view.requestAnimationFrame(scan);
  };
  function mount(form: HTMLFormElement) {
    const root = document.createElement("div");
    root.dataset.codexhostScheduleControls = "true";
    // Shadow controls are not native form fields; React retains the task form.
    const shadow = root.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      :host { display:block; contain:inline-size; margin:0 0 16px; color:inherit; font:inherit; --text:var(--color-text-primary,CanvasText); --muted:var(--color-text-secondary,light-dark(#6b6b6b,#b5b5b5)); --border:var(--color-border-default,light-dark(#e1e1e1,#454545)); --hover:var(--color-token-list-hover-background,light-dark(rgba(0,0,0,.05),rgba(255,255,255,.08))); --surface:var(--color-token-dropdown-background,var(--color-background-surface,Canvas)); --focus:var(--color-text-info,#387aff); }
      * { box-sizing:border-box; }
      fieldset { border:1px solid var(--border); border-radius:16px; padding:0 12px; margin:0; min-width:0; }
      .row { display:flex; align-items:center; justify-content:space-between; gap:16px; min-width:0; min-height:52px; padding:8px 0 8px 4px; font:inherit; }
      .row + .row { border-top:1px solid var(--border); }
      .name { flex:none; }
      .value { display:flex; justify-content:flex-end; min-width:0; max-width:72%; }
      fieldset:disabled { opacity:.6; }
      ${schedulePickerStyles}
      .message { display:flex; align-items:baseline; gap:8px; margin:8px 4px 0; color:var(--muted); font-size:12px; line-height:1.5; }
      p { margin:0; min-width:0; overflow-wrap:anywhere; }
      button.retry { border:0; border-radius:4px; padding:2px 4px; color:inherit; background:transparent; font:inherit; text-decoration:underline; cursor:pointer; flex-shrink:0; }
      button.retry:focus-visible { outline:2px solid var(--focus); outline-offset:2px; }
      [hidden] { display:none!important; }
    `;
    const fields = document.createElement("fieldset");
    const harness = createSchedulePicker(document, {
      label: "Harness",
      listLabel: text("选择 Harness", "Choose a Harness", "Elegir un Harness"),
      retainMissing: true,
      onChange: () => onHarness(),
    });
    const model = createSchedulePicker(document, {
      label: text("模型", "Model", "Modelo"),
      listLabel: text("选择模型", "Choose a Model", "Elegir un modelo"),
      retainMissing: true,
      onChange: () => applyModel(),
    });
    const workspace = createSchedulePicker(document, {
      label: text("工作区", "Workspace", "Espacio de trabajo"),
      listLabel: text("选择工作区", "Choose a workspace", "Elegir un espacio de trabajo"),
      retainMissing: true,
      onOpen: () => refreshWorkspaces(),
      onChange: () => {
        const next = workspaces.find(({ id }) => id === workspace.value) ?? null;
        if (next?.id === selectedWorkspace?.id && next?.cwd === selectedWorkspace?.cwd) return;
        selectedWorkspace = next;
        void loadModels({ preserveSelection: models.length > 0 });
      },
    });
    const label = (name: string, picker: { root: HTMLElement }) => {
      const row = document.createElement("div");
      row.className = "row";
      const title = document.createElement("span");
      title.className = "name";
      title.textContent = name;
      const value = document.createElement("div");
      value.className = "value";
      value.append(picker.root);
      row.append(title, value);
      fields.append(row);
      return row;
    };
    label("Harness", harness);
    const modelRow = label(text("模型", "Model", "Modelo"), model);
    const workspaceRow = label(text("工作区", "Workspace", "Espacio de trabajo"), workspace);
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "retry";
    retry.textContent = text("重试", "Retry", "Reintentar");
    retry.hidden = true;
    const messageRow = document.createElement("div");
    messageRow.className = "message";
    messageRow.append(status, retry);
    shadow.append(style, fields, messageRow);
    const editor = form.querySelector('[contenteditable="true"][role="textbox"], textarea');
    const container = editor?.closest("fieldset")?.querySelector(":scope > div") ?? form;
    container.prepend(root);
    let retired = false;
    let client = options.getClient();
    let selectedHarness = "codex";
    let availablePlugins: readonly HarnessPluginDescriptor[] = [];
    let generation = 0;
    let loading = false;
    let confirming = false;
    let confirmationTimer: number | undefined;
    let error = "";
    let models: HarnessModel[] = [];
    let workspaces: NativeScheduleWorkspace[] = [];
    let selectedWorkspace: NativeScheduleWorkspace | null = null;
    let workspaceCreation: {
      controller: AbortController;
      pending: boolean;
      error: string;
      thread: NativeScheduleWorkspaceThread | undefined;
    } | null = null;
    let carrier: string | null = null;
    let original: NativeScheduleModel | null = null;
    let restoring: NativeScheduleModel | null = null;
    const hiddenRows = new Map<ModelRow, RowAppearance>();
    const external = () => selectedHarness !== "codex";
    const available = () =>
      options.getAvailablePlugins().some((plugin) => plugin.id === selectedHarness);
    const harnessItem = (
      id: string,
      name: string,
      plugin?: HarnessPluginDescriptor,
    ): SchedulePickerItem => ({
      value: id,
      label: name,
      icon: createRendererAgentIcon(id, 18, document, plugin),
    });
    // A cold cache has no external plugins, and sync skips an unchanged empty list.
    harness.setItems([harnessItem("codex", "Codex")]);
    harness.value = "codex";
    const syncAvailablePlugins = () => {
      const next = options.getAvailablePlugins();
      if (
        next.length === availablePlugins.length &&
        next.every(
          (plugin, index) =>
            plugin.id === availablePlugins[index]?.id &&
            plugin.name === availablePlugins[index]?.name,
        )
      )
        return;
      availablePlugins = next;
      harness.setItems([
        harnessItem("codex", "Codex"),
        ...next.map((plugin) => harnessItem(plugin.id, plugin.name, plugin)),
      ]);
      // A disappeared selection is not an implicit switch to Codex.
      harness.value = selectedHarness;
    };
    function refreshWorkspaces() {
      workspaces = readNativeScheduleWorkspaces(document);
      workspace.setItems([
        { value: "", label: text("自动分配", "Automatic", "Automático") },
        ...workspaces.map(({ id, label, cwd }) => ({ value: id, label: `${label} · ${cwd}` })),
      ]);
      workspace.value = selectedWorkspace?.id ?? "";
      update();
    }
    const cancelConfirmation = () => {
      if (confirmationTimer !== undefined) view.clearTimeout(confirmationTimer);
      confirmationTimer = undefined;
      confirming = false;
    };
    const restoredSelection = (selection: NativeScheduleModel) =>
      restoring &&
      (restoring.model === null
        ? !selection.model?.startsWith("codexhost/")
        : selection.model === restoring.model &&
          selection.reasoningEffort === restoring.reasoningEffort);
    // React can commit a draft Model without changing any DOM (Advanced closed).
    // Briefly read committed props; never replay the setter or schedule writes.
    const confirmSelection = () => {
      cancelConfirmation();
      confirming = true;
      const deadline = Date.now() + 5000;
      const check = () => {
        if (retired) return;
        const binding = readNativeScheduleForm(form);
        const confirmed =
          binding &&
          (external()
            ? binding.selection.model === carrier
            : !restoring || restoredSelection(binding.selection));
        if (
          !binding ||
          !options.canRouteExternal() ||
          client !== options.getClient() ||
          confirmed ||
          Date.now() >= deadline
        )
          cancelConfirmation();
        else confirmationTimer = view.setTimeout(check, 50);
        update();
      };
      confirmationTimer = view.setTimeout(check, 0);
    };
    const restore = () => {
      const binding = readNativeScheduleForm(form);
      if (original && carrier && (!binding || binding.selection.model === carrier || confirming)) {
        restoring = original;
        binding?.setModel(original);
        confirmSelection();
      }
      carrier = null;
      original = null;
      selectedWorkspace = null;
      workspace.value = "";
    };
    const findModel = (key: string) => {
      if (!key) return undefined;
      const ref = harnessModelRefFromKey(key);
      return models.find((entry) => sameHarnessModelRef(entry.ref, ref));
    };
    const applyModel = () => {
      const binding = readNativeScheduleForm(form);
      const selected = findModel(model.value);
      if (
        !external() ||
        workspaceCreation !== null ||
        !binding?.supportsExternal ||
        !available() ||
        binding.hasTarget ||
        binding.isSaving ||
        !selected
      )
        return;
      original ??= restoring ?? binding.selection;
      restoring = null;
      carrier = encodeHarnessPluginRoute({
        harnessId: selectedHarness as HarnessId,
        model: selected.ref,
      });
      binding.setModel({ model: carrier, reasoningEffort: null });
      confirmSelection();
      update();
    };
    const loadModels = async ({
      preserveSelection = false,
      credentialAccess,
    }: { preserveSelection?: boolean; credentialAccess?: "allow" | "retry" } = {}) => {
      const request = ++generation;
      const previousModel = model.value;
      if (!preserveSelection) {
        cancelConfirmation();
        models = [];
        model.setItems([]);
        model.value = "";
        model.setPlaceholder(text("正在加载模型…", "Loading models…", "Cargando modelos…"), true);
      }
      error = "";
      loading = true;
      update();
      const requestedHarness = selectedHarness;
      const selectedClient = client;
      try {
        if (!selectedClient)
          throw Error(
            text(
              "本地连接不可用。",
              "Local connection unavailable.",
              "Conexión local no disponible.",
            ),
          );
        const result = await selectedClient.inspectHarness({
          harnessId: requestedHarness as HarnessId,
          ...(selectedWorkspace ? { cwd: selectedWorkspace.cwd } : {}),
          ...(credentialAccess ? { credentialAccess } : {}),
        });
        if (retired || request !== generation || selectedClient !== options.getClient()) return;
        if (result.status !== "ready")
          throw Error(
            result.error.message ||
              text(
                "所选 Harness 不可用。",
                "The selected Harness is unavailable.",
                "El Harness seleccionado no está disponible.",
              ),
          );
        const selectedModel = preserveSelection ? model.value : previousModel;
        const next = result.catalog.models;
        const changed =
          next.length !== models.length ||
          next.some(
            (entry, index) =>
              !sameHarnessModelRef(entry.ref, models[index]?.ref) ||
              entry.label !== models[index]?.label,
          );
        models = next;
        if (changed || !preserveSelection)
          model.setItems(
            models.map((entry) => ({ value: harnessModelRefKey(entry.ref), label: entry.label })),
          );
        const defaultModel = result.catalog.defaultModel;
        const fallback =
          models.find((entry) => sameHarnessModelRef(entry.ref, defaultModel)) ?? models[0];
        model.value =
          preserveSelection || findModel(selectedModel)
            ? selectedModel
            : fallback
              ? harnessModelRefKey(fallback.ref)
              : "";
        model.setPlaceholder("");
        if (!models.length)
          throw Error(
            text("没有可用模型。", "No models are available.", "No hay modelos disponibles."),
          );
        // A workspace changes creation context, not the user's Model choice.
        if (!preserveSelection) applyModel();
      } catch (cause) {
        if (retired || request !== generation) return;
        error =
          cause instanceof Error
            ? cause.message
            : text("模型读取失败。", "Could not read models.", "No se pudieron leer los modelos.");
        if (!preserveSelection)
          model.setPlaceholder(
            text("模型加载失败", "Models unavailable", "Modelos no disponibles"),
          );
      } finally {
        if (!retired && request === generation) {
          loading = false;
          update();
        }
      }
    };
    const onHarness = () => {
      const binding = readNativeScheduleForm(form);
      if (binding?.hasTarget || binding?.isSaving || workspaceCreation) return;
      selectedHarness = harness.value;
      client = options.getClient();
      if (!external()) restore();
      generation++;
      models = [];
      model.setItems([]);
      model.value = "";
      model.setPlaceholder("");
      error = "";
      loading = false;
      if (external()) {
        refreshWorkspaces();
        void loadModels({ credentialAccess: "allow" });
      }
      update();
    };
    retry.addEventListener("click", () => {
      if (error)
        void loadModels({ preserveSelection: models.length > 0, credentialAccess: "retry" });
      else applyModel();
    });
    function blockedReason(): string {
      const binding = readNativeScheduleForm(form);
      if (!external()) {
        // A null native Model delegates to Desktop's current default. Its
        // render-time normalization may already have filled Model and Effort.
        const restored = binding && restoredSelection(binding.selection);
        if (restoring && !restored)
          return text(
            "正在恢复 Codex 配置，请稍后提交。",
            "Restoring Codex settings. Submit again once ready.",
            "Restaurando la configuración de Codex. Vuelve a enviar cuando esté listo.",
          );
        restoring = null;
        if (binding?.selection.model?.startsWith("codexhost/"))
          return text(
            "任务仍携带外部 Model，请重新打开弹窗。",
            "The task still carries an external Model. Reopen the dialog.",
            "La tarea todavía tiene un modelo externo. Vuelve a abrir el cuadro de diálogo.",
          );
        return "";
      }
      if (!binding || !options.canRouteExternal() || client !== options.getClient())
        return text(
          "任务接入或本地连接不可用，请重新打开弹窗。",
          "Task binding or local connection unavailable. Reopen the dialog.",
          "Vinculación de tarea o conexión local no disponible. Vuelve a abrir el cuadro de diálogo.",
        );
      if (!available())
        return text(
          "所选 Harness 已不在本地可用列表中，请重新选择。",
          "The selected Harness is no longer available locally. Choose another Harness.",
          "El Harness seleccionado ya no está disponible localmente. Elige otro Harness.",
        );
      if (!binding.supportsExternal)
        return text(
          "外部 Harness 仅支持本地固定聊天：请启用“在此电脑上运行”，关闭“每次运行都开启新聊天”，并选择个人定时任务。",
          "External Harnesses require a personal local task in the same chat. Enable Run on this computer and disable Start each run in new chat.",
          "Los Harness externos requieren una tarea local personal en el mismo chat. Activa Ejecutar en esta computadora y desactiva Iniciar cada ejecución en un nuevo chat.",
        );
      if (workspaceCreation?.error) return workspaceCreation.error;
      if (workspaceCreation?.pending)
        return text(
          "正在创建工作区会话…",
          "Creating workspace chat…",
          "Creando chat del espacio de trabajo…",
        );
      const chosen = selectedWorkspace;
      if (
        chosen &&
        !binding.hasTarget &&
        !workspaces.some(({ id, cwd }) => id === chosen.id && cwd === chosen.cwd)
      )
        return text(
          "所选工作区已不可用，请重新选择。",
          "The selected workspace is no longer available. Choose another workspace.",
          "El espacio de trabajo seleccionado ya no está disponible. Elige otro espacio de trabajo.",
        );
      if (error) return error;
      if (loading)
        return models.length > 0
          ? text(
              "正在确认工作区的模型配置，请稍后提交。",
              "Checking workspace models. Submit again once ready.",
              "Comprobando modelos del espacio de trabajo. Vuelve a enviar cuando esté listo.",
            )
          : text(
              "请等待并选择可用的 Model。",
              "Wait for an available Model and select it.",
              "Espera a que haya un modelo disponible y selecciónalo.",
            );
      if (!carrier || !findModel(model.value))
        return text(
          "当前模型在此工作区不可用，请重新选择模型。",
          "The selected Model is unavailable in this workspace. Choose another Model.",
          "El modelo seleccionado no está disponible en este espacio de trabajo. Elige otro modelo.",
        );
      if (binding.selection.model !== carrier && confirming)
        return text("正在应用模型…", "Applying Model…", "Aplicando modelo…");
      if (binding.selection.model !== carrier)
        return text(
          "任务的 Model 尚未确认，请重新选择 Model。",
          "The task Model is not confirmed. Select the Model again.",
          "El modelo de la tarea no está confirmado. Selecciona el modelo nuevamente.",
        );
      return "";
    }
    function update() {
      if (retired) return;
      syncAvailablePlugins();
      const binding = readNativeScheduleForm(form);
      const active = external();
      modelRow.hidden = !active;
      workspaceRow.hidden = !active;
      fields.disabled = Boolean(binding?.isSaving || binding?.hasTarget || workspaceCreation);
      workspace.disabled =
        (loading && models.length === 0) ||
        confirming ||
        !binding?.supportsExternal ||
        !available();
      const modelBusy = (loading && models.length === 0) || (confirming && active);
      model.disabled =
        modelBusy || models.length === 0 || !binding?.supportsExternal || !available();
      model.busy = modelBusy;
      harness.busy = confirming && !active;
      harness.disabled = fields.disabled;
      const externalBlocked = !binding?.supportsExternal || !options.canRouteExternal();
      harness.setDisabledValues(externalBlocked ? (id) => id !== "codex" : () => false);
      const blocked = blockedReason();
      const message =
        (loading && models.length === 0) || confirming
          ? ""
          : active
            ? blocked
            : blocked ||
              error ||
              (!binding?.supportsExternal
                ? text(
                    "外部 Harness 需要在高级设置中选择本地、固定聊天。",
                    "For external Harnesses, choose local execution in the same chat under Advanced.",
                    "Para Harness externos, elige ejecución local en el mismo chat en Avanzado.",
                  )
                : "");
      if (status.textContent !== message) status.textContent = message;
      messageRow.hidden = !message;
      retry.hidden =
        !active ||
        loading ||
        confirming ||
        Boolean(workspaceCreation) ||
        (!error && models.length > 0 && !findModel(model.value)) ||
        !message ||
        !binding?.supportsExternal ||
        Boolean(binding.hasTarget || binding.isSaving) ||
        client !== options.getClient() ||
        !options.canRouteExternal() ||
        !available();
      const rows = active ? new Set(nativeScheduleModelRows(form)) : new Set<ModelRow>();
      for (const [row, appearance] of hiddenRows) {
        if (rows.has(row)) continue;
        restoreRow(row, appearance);
        hiddenRows.delete(row);
      }
      for (const row of rows) {
        if (!hiddenRows.has(row))
          hiddenRows.set(row, {
            hidden: row.hidden,
            display: row.style.getPropertyValue("display"),
            priority: row.style.getPropertyPriority("display"),
          });
        row.hidden = true;
        // Desktop's flex/grid classes override the user-agent [hidden] rule.
        row.style.setProperty("display", "none", "important");
      }
    }
    async function prepareWorkspace(chosen: NativeScheduleWorkspace, routeModel: string) {
      if (workspaceCreation) return;
      const attempt = {
        controller: new AbortController(),
        pending: true,
        error: "",
        thread: undefined as NativeScheduleWorkspaceThread | undefined,
      };
      workspaceCreation = attempt;
      update();
      try {
        const binding = readNativeScheduleForm(form);
        if (!binding) throw Error("Task binding unavailable");
        attempt.thread = await options.createWorkspaceThread(
          { workspace: chosen, model: routeModel, title: binding.title },
          attempt.controller.signal,
        );
        attempt.controller.signal.throwIfAborted();
        if (retired || !form.isConnected) throw Error("Task dialog closed");
        const current = readNativeScheduleForm(form);
        if (
          !current?.supportsExternal ||
          current.selection.model !== routeModel ||
          client !== options.getClient()
        )
          throw Error("Task configuration or connection changed. Reopen the dialog.");
        current.setTargetThread(attempt.thread.threadId, routeModel);
        const deadline = Date.now() + 5000;
        while (readNativeScheduleForm(form)?.targetThreadId !== attempt.thread.threadId) {
          attempt.controller.signal.throwIfAborted();
          if (Date.now() >= deadline)
            throw Error("The task's target chat was not confirmed. Reopen the dialog.");
          await new Promise<void>((resolve) => view.setTimeout(resolve, 25));
        }
        attempt.controller.signal.throwIfAborted();
        attempt.pending = false;
        update();
        // Continue this user submission once, after React commits the target.
        // Further saves/retries belong to the official form and reuse that chat.
        form.requestSubmit();
      } catch (cause) {
        let cleanupError = "";
        if (attempt.thread?.discard) {
          if (readNativeScheduleForm(form)?.targetThreadId === attempt.thread.threadId)
            attempt.thread.retain();
          else {
            try {
              await attempt.thread.discard();
            } catch (error) {
              cleanupError = ` ${text("会话清理失败：", "Chat cleanup failed:", "Falló la limpieza del chat:")} ${error instanceof Error ? error.message : String(error)}`;
            }
          }
        }
        attempt.error = `${cause instanceof Error ? cause.message : text("会话创建失败。", "Chat creation failed.", "Falló la creación del chat.")}${cleanupError} ${text("请先检查会话列表，勿重复创建。", "Check the chat list before creating another task.", "Revisa la lista de chats antes de crear otra tarea.")}`;
      } finally {
        attempt.pending = false;
        if (!retired) update();
      }
    }
    const onSubmit = (event: Event) => {
      if (external() && selectedWorkspace) refreshWorkspaces();
      const reason = blockedReason();
      if (!reason) {
        if (external() && selectedWorkspace) {
          const binding = readNativeScheduleForm(form);
          const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
          if (!button || button.matches(":disabled") || binding?.isSaving) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
          }
          if (!binding?.hasTarget && carrier) {
            event.preventDefault();
            event.stopImmediatePropagation();
            void prepareWorkspace(selectedWorkspace, carrier);
            return;
          }
          workspaceCreation?.thread?.retain();
        }
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      messageRow.hidden = (loading && models.length === 0) || confirming;
      status.textContent = reason;
    };
    // Guard before React's delegated handler; do not call its callback directly.
    form.addEventListener("submit", onSubmit, true);
    update();
    return {
      root,
      update,
      dispose() {
        retired = true;
        generation++;
        if (form.isConnected) restore();
        cancelConfirmation();
        harness.close();
        model.close();
        workspace.close();
        if (
          form.isConnected &&
          workspaceCreation?.thread &&
          readNativeScheduleForm(form)?.targetThreadId === workspaceCreation.thread.threadId
        )
          workspaceCreation.thread.retain();
        workspaceCreation?.controller.abort();
        for (const [row, appearance] of hiddenRows) restoreRow(row, appearance);
        form.removeEventListener("submit", onSubmit, true);
        root.remove();
      },
    };
  }
  function scan() {
    frame = null;
    if (disposed) return;
    for (const [form, control] of mounted) {
      if (!form.isConnected || !control.root.isConnected) {
        control.dispose();
        mounted.delete(form);
      } else control.update();
    }
    for (const form of document.querySelectorAll<HTMLFormElement>('form[data-density="form"]')) {
      if (!mounted.has(form) && readNativeScheduleForm(form)) mounted.set(form, mount(form));
    }
  }
  const unsubscribeAvailability = options.subscribeAvailability(schedule);
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener("change", schedule, true);
  document.addEventListener("click", schedule, true);
  view.addEventListener("codexhost:draft-prewarm-policy-changed", schedule);
  scan();
  return {
    refresh: schedule,
    dispose() {
      disposed = true;
      if (frame !== null) view.cancelAnimationFrame(frame);
      observer.disconnect();
      unsubscribeAvailability();
      document.removeEventListener("change", schedule, true);
      document.removeEventListener("click", schedule, true);
      view.removeEventListener("codexhost:draft-prewarm-policy-changed", schedule);
      for (const control of mounted.values()) control.dispose();
      mounted.clear();
    },
  };
}
