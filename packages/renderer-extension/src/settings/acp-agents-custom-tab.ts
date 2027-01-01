import {
  CUSTOM_ACP_ENV_KEY_PATTERN,
  CUSTOM_ACP_ID_PREFIX,
  customAcpAgentConfigSchema,
  isForbiddenCustomAcpEnvKey,
  type CustomAcpAgentConfig,
  type CustomAcpAgentsListResult,
} from "@codexhost/shared-contracts";
import type { RendererAcpAgentsClient } from "../acp-registry-client.js";
import type { AcpAgentsMessages } from "./acp-agents-messages.js";
import { formatAcpMessage } from "./acp-agents-messages.js";
import type { AcpCustomDraftSeed } from "./acp-agents-registry-tab.js";
import {
  ACP_BADGE_NEUTRAL,
  ACP_BADGE_SUCCESS,
  ACP_BTN_DANGER_GHOST,
  ACP_BTN_DANGER_SOLID,
  ACP_BTN_GHOST,
  ACP_BTN_PRIMARY,
  ACP_BTN_SECONDARY,
  ACP_BTN_TINTED,
  ACP_INPUT_CLASS,
  ACP_NOTICE_CLASSES,
  ACP_TEXTAREA_CLASS,
  createAcpButton,
  extractErrorMessage,
  isAbortError,
  isImeComposing,
  type AcpNoticePayload,
} from "./acp-agents-shared.js";
import { createRendererSettingsIcon, createRendererSettingsSpinner } from "./icons.js";
import { createPreferenceSwitch, preferenceId } from "./preference-ui.js";

export interface AcpCustomTabController {
  readonly element: HTMLElement;
  load(): Promise<void>;
  openAddForm(seed?: AcpCustomDraftSeed): void;
  hasSubView(): boolean;
  closeSubView(): boolean;
  isBusy(): boolean;
  dispose(): void;
}

export interface AcpCustomTabOptions {
  readonly document: Document;
  readonly messages: AcpAgentsMessages;
  readonly client: RendererAcpAgentsClient;
  readonly onNotice: (notice: AcpNoticePayload | null) => void;
  readonly onListLoaded: (result: CustomAcpAgentsListResult) => void;
  readonly onMutated: () => void;
}

type FormFieldKey = "name" | "id" | "command" | "args" | "env";

export function suggestCustomAcpId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^[._-]+|[._-]+$/gu, "");
  return slug ? `${CUSTOM_ACP_ID_PREFIX}${slug}` : CUSTOM_ACP_ID_PREFIX;
}

function formatCommandPreview(command: string, args: readonly string[]): string {
  return args.length > 0 ? `${command} ${args.join(" ")}` : command;
}

function needsJsonArgsFormat(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  if (args[0]!.trimStart().startsWith("[")) return true;
  return args.some((arg) => arg.length === 0 || arg.trim() !== arg || /[\r\n]/u.test(arg));
}

function formatArgsText(args: readonly string[] | undefined): string {
  if (!args || args.length === 0) return "";
  if (needsJsonArgsFormat(args)) {
    return JSON.stringify(args, null, 2);
  }
  return args.join("\n");
}

function parseArgsText(
  raw: string,
  messages: AcpAgentsMessages,
): { args: string[]; error?: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { args: [] };
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        !Array.isArray(parsed) ||
        !parsed.every((item): item is string => typeof item === "string")
      ) {
        return { args: [], error: messages.validationArgsJsonInvalid };
      }
      return { args: parsed };
    } catch {
      return { args: [], error: messages.validationArgsJsonInvalid };
    }
  }
  return {
    args: raw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  };
}

function parseEnvText(
  raw: string,
  messages: AcpAgentsMessages,
): { env: Record<string, string> | undefined; error?: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { env: undefined };
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { env: undefined, error: messages.validationEnvJsonInvalid };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { env: undefined, error: messages.validationEnvJsonInvalid };
    }
    const env: Record<string, string> = {};
    let count = 0;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== "string") {
        return { env: undefined, error: messages.validationEnvJsonInvalid };
      }
      if (!CUSTOM_ACP_ENV_KEY_PATTERN.test(key)) {
        return {
          env: undefined,
          error: formatAcpMessage(messages.validationEnvKeyFormat, { line: 1, key }),
        };
      }
      if (isForbiddenCustomAcpEnvKey(key)) {
        return {
          env: undefined,
          error: formatAcpMessage(messages.validationEnvKeyForbidden, { line: 1, key }),
        };
      }
      env[key] = value;
      count += 1;
    }
    return { env: count > 0 ? env : undefined };
  }

  const lines = raw.split(/\r?\n/u);
  const env: Record<string, string> = {};
  let count = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0) continue;
    const eqIndex = line.indexOf("=");
    const lineNum = index + 1;
    if (eqIndex <= 0) {
      return {
        env: undefined,
        error: formatAcpMessage(messages.validationEnvLineFormat, { line: lineNum }),
      };
    }
    const key = line.slice(0, eqIndex).trim();
    const value = line.slice(eqIndex + 1);
    if (!CUSTOM_ACP_ENV_KEY_PATTERN.test(key)) {
      return {
        env: undefined,
        error: formatAcpMessage(messages.validationEnvKeyFormat, { line: lineNum, key }),
      };
    }
    if (isForbiddenCustomAcpEnvKey(key)) {
      return {
        env: undefined,
        error: formatAcpMessage(messages.validationEnvKeyForbidden, { line: lineNum, key }),
      };
    }
    if (Object.hasOwn(env, key)) {
      return {
        env: undefined,
        error: formatAcpMessage(messages.validationEnvDuplicateKey, { line: lineNum, key }),
      };
    }
    env[key] = value;
    count += 1;
  }

  return { env: count > 0 ? env : undefined };
}

function formatEnvText(env: Readonly<Record<string, string>> | undefined): string {
  if (!env) return "";
  const entries = Object.entries(env);
  if (entries.length === 0) return "";
  if (entries.some(([, value]) => /[\r\n]/u.test(value))) {
    return JSON.stringify(env, null, 2);
  }
  return entries.map(([key, value]) => `${key}=${value}`).join("\n");
}

export function createAcpCustomTab(options: AcpCustomTabOptions): AcpCustomTabController {
  const { document, messages, client } = options;

  const root = document.createElement("div");
  root.className = "flex min-w-0 flex-col gap-3";
  root.dataset.acpTabPanel = "custom";

  let listResult: CustomAcpAgentsListResult | null = null;
  let loading = false;
  let loadError: string | null = null;
  let confirmDeleteId: string | null = null;
  let deletingId: string | null = null;
  let saving = false;
  const togglingIds = new Set<string>();

  let formState: {
    readonly mode: "add" | "edit";
    readonly existing?: CustomAcpAgentConfig;
    readonly seed?: AcpCustomDraftSeed;
  } | null = null;

  let loadController: AbortController | null = null;
  let saveController: AbortController | null = null;
  let deleteController: AbortController | null = null;
  let disposed = false;

  const listHeader = document.createElement("div");
  listHeader.className = "flex flex-wrap items-center justify-between gap-2";

  const headerCopy = document.createElement("div");
  headerCopy.className = "flex min-w-0 flex-wrap items-center gap-2";
  const headerDesc = document.createElement("p");
  headerDesc.className = "m-0 text-xs leading-[18px] text-settings-muted";
  headerDesc.textContent = messages.customHeaderDescription;
  const countBadge = document.createElement("span");
  countBadge.className = `${ACP_BADGE_NEUTRAL} tabular-nums`;
  countBadge.hidden = true;
  headerCopy.append(headerDesc, countBadge);

  const addBtn = createAcpButton(document, messages.addCustomButton, ACP_BTN_TINTED, "add");
  addBtn.dataset.acpAddCustom = "true";
  addBtn.addEventListener("click", () => {
    openAddForm();
  });
  listHeader.append(headerCopy, addBtn);

  const readOnlyBanner = document.createElement("div");
  readOnlyBanner.className = ACP_NOTICE_CLASSES.warning;
  readOnlyBanner.setAttribute("role", "status");
  readOnlyBanner.hidden = true;
  readOnlyBanner.append(createRendererSettingsIcon("info", 14));
  const readOnlyText = document.createElement("span");
  readOnlyText.textContent = messages.readOnlyNotice;
  readOnlyBanner.append(readOnlyText);

  const listRegion = document.createElement("div");
  listRegion.className = "flex min-w-0 flex-col";

  const formRegion = document.createElement("div");
  formRegion.className = "flex min-w-0 flex-col gap-3";
  formRegion.hidden = true;

  root.append(listHeader, readOnlyBanner, listRegion, formRegion);

  const runToggle = async (
    agent: CustomAcpAgentConfig,
    nextEnabled: boolean,
    checkbox: HTMLInputElement,
  ): Promise<void> => {
    if (togglingIds.has(agent.id)) return;
    togglingIds.add(agent.id);
    checkbox.disabled = true;
    options.onNotice(null);
    try {
      const updated: CustomAcpAgentConfig = { ...agent, enabled: nextEnabled };
      const result = await client.upsertCustomAgent({ agent: updated });
      if (disposed) return;
      if (listResult) {
        listResult = {
          ...listResult,
          agents: listResult.agents.map((item) =>
            item.id === result.agent.id ? result.agent : item,
          ),
        };
        options.onListLoaded(listResult);
      }
      if (result.restartRequired) {
        options.onNotice({ tone: "warning", text: messages.restartRequiredNotice });
      }
      options.onMutated();
    } catch (error) {
      if (disposed) return;
      checkbox.checked = !nextEnabled;
      options.onNotice({
        tone: "error",
        text: extractErrorMessage(error, messages.toggleFailedFallback),
      });
    } finally {
      togglingIds.delete(agent.id);
      if (!disposed) renderListRegion();
    }
  };

  const runDelete = async (agent: CustomAcpAgentConfig): Promise<void> => {
    if (deletingId) return;
    deletingId = agent.id;
    confirmDeleteId = null;
    options.onNotice(null);
    renderListRegion();

    deleteController?.abort();
    const controller = new AbortController();
    deleteController = controller;
    try {
      const result = await client.removeCustomAgent({ id: agent.id }, controller.signal);
      if (disposed || controller.signal.aborted) return;
      deletingId = null;
      options.onNotice({
        tone: result.restartRequired ? "warning" : "success",
        text: formatAcpMessage(
          result.restartRequired ? messages.deleteSucceededRestart : messages.deleteSucceeded,
          { name: agent.name },
        ),
      });
      await load();
      options.onMutated();
    } catch (error) {
      if (disposed || isAbortError(error)) return;
      deletingId = null;
      options.onNotice({
        tone: "error",
        text: extractErrorMessage(error, messages.deleteFailedFallback),
      });
      renderListRegion();
    }
  };

  const renderAgentRow = (agent: CustomAcpAgentConfig, writable: boolean): HTMLElement => {
    const row = document.createElement("div");
    row.className =
      "relative flex flex-wrap items-center justify-between gap-3 py-3 before:pointer-events-none before:absolute before:top-0 before:right-0 before:left-0 before:h-px before:bg-settings-divider first:before:hidden";
    row.dataset.acpCustomAgent = agent.id;

    const info = document.createElement("div");
    info.className = "flex min-w-0 flex-1 flex-col gap-1";

    const titleLine = document.createElement("div");
    titleLine.className = "flex min-w-0 flex-wrap items-center gap-1.5";
    const nameEl = document.createElement("span");
    nameEl.className = "truncate text-[13px] leading-5 font-medium text-settings-text";
    nameEl.textContent = agent.name;
    const idBadge = document.createElement("code");
    idBadge.className =
      "rounded bg-settings-inset px-1.5 py-0.5 font-mono [font-variant-ligatures:none] text-[11px] leading-4 text-settings-muted";
    idBadge.textContent = agent.id;
    const stateBadge = document.createElement("span");
    stateBadge.className = agent.enabled ? ACP_BADGE_SUCCESS : ACP_BADGE_NEUTRAL;
    stateBadge.textContent = agent.enabled ? messages.enabledBadge : messages.disabledBadge;
    titleLine.append(nameEl, idBadge, stateBadge);

    const preview = document.createElement("code");
    preview.id = preferenceId("acp-custom-cmd");
    preview.className =
      "block truncate font-mono [font-variant-ligatures:none] text-xs leading-[18px] text-settings-subtle";
    const previewText = formatCommandPreview(agent.command, agent.args);
    preview.textContent = previewText;
    preview.title = previewText;

    info.append(titleLine, preview);

    const actions = document.createElement("div");
    actions.className = "flex shrink-0 flex-wrap items-center gap-2 max-sm:w-full";

    const isBusyRow = deletingId === agent.id || togglingIds.has(agent.id);
    const toggle = createPreferenceSwitch(document, preferenceId("acp-custom-toggle"), preview.id);
    toggle.checked = agent.enabled;
    toggle.disabled = !writable || isBusyRow;
    toggle.dataset.acpToggleAgent = agent.id;
    toggle.setAttribute(
      "aria-label",
      formatAcpMessage(messages.toggleAgentLabel, { name: agent.name }),
    );
    toggle.addEventListener("change", () => {
      void runToggle(agent, toggle.checked, toggle);
    });
    actions.append(toggle);

    const editBtn = createAcpButton(document, messages.editButton, ACP_BTN_SECONDARY);
    editBtn.dataset.acpEditAgent = agent.id;
    editBtn.disabled = !writable || isBusyRow;
    if (!writable) editBtn.title = messages.readOnlyNotice;
    editBtn.addEventListener("click", () => {
      confirmDeleteId = null;
      formState = { mode: "edit", existing: agent };
      options.onNotice(null);
      renderListRegion();
      renderFormRegion();
    });
    actions.append(editBtn);

    if (confirmDeleteId === agent.id) {
      const confirmBtn = createAcpButton(
        document,
        messages.confirmDeleteButton,
        ACP_BTN_DANGER_SOLID,
        "trash",
      );
      confirmBtn.dataset.acpConfirmDelete = agent.id;
      confirmBtn.disabled = !writable || isBusyRow;
      confirmBtn.addEventListener("click", () => {
        void runDelete(agent);
      });
      const cancelBtn = createAcpButton(document, messages.cancel, ACP_BTN_SECONDARY);
      cancelBtn.addEventListener("click", () => {
        confirmDeleteId = null;
        renderListRegion();
      });
      actions.append(confirmBtn, cancelBtn);
    } else {
      const deleteBtn = createAcpButton(
        document,
        deletingId === agent.id ? messages.deletingButton : messages.deleteButton,
        ACP_BTN_DANGER_GHOST,
        "trash",
      );
      deleteBtn.dataset.acpDeleteAgent = agent.id;
      deleteBtn.disabled = !writable || isBusyRow;
      if (!writable) deleteBtn.title = messages.readOnlyNotice;
      deleteBtn.addEventListener("click", () => {
        confirmDeleteId = agent.id;
        renderListRegion();
      });
      actions.append(deleteBtn);
    }

    row.append(info, actions);
    return row;
  };

  const renderListRegion = (): void => {
    const showForm = formState !== null;
    const writable = listResult?.writable ?? true;
    listHeader.hidden = showForm;
    readOnlyBanner.hidden = showForm || !listResult || listResult.writable;
    listRegion.hidden = showForm;
    formRegion.hidden = !showForm;

    addBtn.disabled = !writable || loading;
    if (!writable) addBtn.title = messages.readOnlyNotice;
    else addBtn.removeAttribute("title");

    if (listResult) {
      countBadge.hidden = false;
      countBadge.textContent = formatAcpMessage(messages.customCountBadge, {
        count: listResult.agents.length,
      });
    } else {
      countBadge.hidden = true;
    }

    if (showForm) return;

    listRegion.replaceChildren();
    if (loading && !listResult) {
      const box = document.createElement("div");
      box.className = "flex items-center justify-center gap-2 py-10 text-xs text-settings-muted";
      box.setAttribute("role", "status");
      box.append(createRendererSettingsSpinner(14, document), messages.loadingCustom);
      listRegion.append(box);
      return;
    }

    if (loadError && !listResult) {
      const box = document.createElement("div");
      box.className = "flex flex-col items-start gap-2.5 py-6";
      const alert = document.createElement("div");
      alert.className = `${ACP_NOTICE_CLASSES.error} w-full`;
      alert.setAttribute("role", "alert");
      alert.append(createRendererSettingsIcon("alert", 14));
      const text = document.createElement("span");
      text.textContent = loadError;
      alert.append(text);
      const retryBtn = createAcpButton(document, messages.retry, ACP_BTN_SECONDARY, "refresh");
      retryBtn.addEventListener("click", () => {
        void load();
      });
      box.append(alert, retryBtn);
      listRegion.append(box);
      return;
    }

    const agents = listResult?.agents ?? [];
    if (agents.length === 0) {
      const empty = document.createElement("div");
      empty.className =
        "flex flex-col items-center gap-2 rounded-xl border border-settings-border bg-settings-subpanel-fill px-4 py-8 text-center";
      const title = document.createElement("p");
      title.className = "m-0 text-[13px] font-medium text-settings-text";
      title.textContent = messages.emptyCustomTitle;
      const desc = document.createElement("p");
      desc.className = "m-0 max-w-md text-xs leading-[18px] text-settings-muted";
      desc.textContent = messages.emptyCustomDescription;
      empty.append(title, desc);
      listRegion.append(empty);
      return;
    }

    for (const agent of agents) {
      listRegion.append(renderAgentRow(agent, listResult?.writable ?? false));
    }
  };

  const renderFormRegion = (): void => {
    formRegion.replaceChildren();
    if (!formState) return;
    const { mode, existing, seed } = formState;

    const topRow = document.createElement("div");
    topRow.className = "flex items-center justify-between gap-2";
    const backBtn = createAcpButton(document, messages.backToList, ACP_BTN_GHOST, "chevron-left");
    backBtn.dataset.acpFormBack = "true";
    backBtn.disabled = saving;
    backBtn.addEventListener("click", () => {
      if (saving) return;
      formState = null;
      renderListRegion();
    });
    topRow.append(backBtn);

    const formTitle = document.createElement("h3");
    formTitle.className = "m-0 text-[15px] leading-6 font-medium text-settings-text";
    formTitle.textContent =
      mode === "edit" && existing
        ? formatAcpMessage(messages.formEditTitle, { name: existing.name })
        : messages.formAddTitle;

    const form = document.createElement("form");
    form.className = "flex min-w-0 flex-col gap-3";
    form.noValidate = true;
    form.dataset.acpCustomForm = mode;

    const summaryError = document.createElement("div");
    summaryError.className = ACP_NOTICE_CLASSES.error;
    summaryError.setAttribute("role", "alert");
    summaryError.hidden = true;

    const fieldErrors = new Map<FormFieldKey, HTMLElement>();
    const fieldInputs = new Map<FormFieldKey, HTMLInputElement | HTMLTextAreaElement>();

    const buildField = (config: {
      key: FormFieldKey;
      label: string;
      placeholder: string;
      value: string;
      hint?: string;
      mono?: boolean;
      multiline?: boolean;
      readOnly?: boolean;
    }): HTMLInputElement | HTMLTextAreaElement => {
      const wrapper = document.createElement("div");
      wrapper.className = "flex min-w-0 flex-col gap-1";
      const inputId = preferenceId(`acp-field-${config.key}`);
      const labelEl = document.createElement("label");
      labelEl.htmlFor = inputId;
      labelEl.className = "text-xs leading-4 font-medium text-settings-text";
      labelEl.textContent = config.label;

      const control = config.multiline
        ? document.createElement("textarea")
        : document.createElement("input");
      control.id = inputId;
      if (control instanceof HTMLInputElement) {
        control.type = "text";
        control.className = config.mono
          ? `${ACP_INPUT_CLASS} font-mono [font-variant-ligatures:none]`
          : ACP_INPUT_CLASS;
      } else {
        control.rows = 3;
        control.className = ACP_TEXTAREA_CLASS;
      }
      control.placeholder = config.placeholder;
      control.value = config.value;
      control.autocomplete = "off";
      control.spellcheck = false;
      if (config.readOnly) {
        control.readOnly = true;
        control.disabled = true;
      }
      control.dataset.acpFormInput = config.key;

      const errorEl = document.createElement("p");
      errorEl.id = `${inputId}-error`;
      errorEl.className = "m-0 text-xs leading-4 text-settings-danger";
      errorEl.setAttribute("role", "alert");
      errorEl.dataset.acpFieldError = config.key;
      errorEl.hidden = true;

      wrapper.append(labelEl, control);
      if (config.hint) {
        const hintEl = document.createElement("p");
        hintEl.id = `${inputId}-hint`;
        hintEl.className = "m-0 text-[11px] leading-4 text-settings-subtle";
        hintEl.textContent = config.hint;
        control.setAttribute("aria-describedby", `${hintEl.id} ${errorEl.id}`);
        wrapper.append(hintEl);
      } else {
        control.setAttribute("aria-describedby", errorEl.id);
      }
      wrapper.append(errorEl);
      form.append(wrapper);
      fieldErrors.set(config.key, errorEl);
      fieldInputs.set(config.key, control);
      return control;
    };

    const nameInput = buildField({
      key: "name",
      label: messages.formNameLabel,
      placeholder: messages.formNamePlaceholder,
      value: existing?.name ?? seed?.name ?? "",
    }) as HTMLInputElement;

    const idInput = buildField({
      key: "id",
      label: messages.formIdLabel,
      placeholder: messages.formIdPlaceholder,
      value: existing?.id ?? seed?.id ?? CUSTOM_ACP_ID_PREFIX,
      hint: mode === "edit" ? messages.formIdReadOnlyHint : messages.formIdHint,
      mono: true,
      readOnly: mode === "edit",
    }) as HTMLInputElement;

    let idTouched = mode === "edit" || Boolean(seed?.id);
    idInput.addEventListener("input", () => {
      idTouched = true;
    });
    nameInput.addEventListener("input", () => {
      if (mode === "add" && !idTouched) {
        idInput.value = suggestCustomAcpId(nameInput.value);
      }
    });

    const commandInput = buildField({
      key: "command",
      label: messages.formCommandLabel,
      placeholder: messages.formCommandPlaceholder,
      value: existing?.command ?? "",
      mono: true,
    }) as HTMLInputElement;

    const argsInput = buildField({
      key: "args",
      label: messages.formArgsLabel,
      placeholder: messages.formArgsPlaceholder,
      value: formatArgsText(existing?.args),
      hint: messages.formArgsHint,
      multiline: true,
    }) as HTMLTextAreaElement;

    const envInput = buildField({
      key: "env",
      label: messages.formEnvLabel,
      placeholder: messages.formEnvPlaceholder,
      value: formatEnvText(existing?.env),
      hint: messages.formEnvHint,
      multiline: true,
    }) as HTMLTextAreaElement;

    const enabledRow = document.createElement("div");
    enabledRow.className =
      "flex items-center justify-between gap-4 rounded-xl border border-settings-border bg-settings-subpanel-fill px-3.5 py-2.5";
    const enabledCopy = document.createElement("div");
    enabledCopy.className = "flex min-w-0 flex-col gap-0.5";
    const enabledSwitchId = preferenceId("acp-form-enabled");
    const enabledDescId = preferenceId("acp-form-enabled-desc");
    const enabledLabel = document.createElement("label");
    enabledLabel.htmlFor = enabledSwitchId;
    enabledLabel.className = "cursor-pointer text-[13px] leading-5 font-medium text-settings-text";
    enabledLabel.textContent = messages.formEnabledLabel;
    const enabledDesc = document.createElement("span");
    enabledDesc.id = enabledDescId;
    enabledDesc.className = "text-xs leading-[18px] text-settings-subtle";
    enabledDesc.textContent = messages.formEnabledDescription;
    enabledCopy.append(enabledLabel, enabledDesc);
    const enabledSwitch = createPreferenceSwitch(document, enabledSwitchId, enabledDescId);
    enabledSwitch.checked = existing?.enabled ?? true;
    enabledSwitch.dataset.acpFormInput = "enabled";
    enabledRow.append(enabledCopy, enabledSwitch);
    form.append(enabledRow);

    const actions = document.createElement("div");
    actions.className = "flex flex-wrap items-center justify-end gap-2 pt-1";
    const cancelBtn = createAcpButton(document, messages.cancel, ACP_BTN_SECONDARY);
    cancelBtn.addEventListener("click", () => {
      if (saving) return;
      formState = null;
      renderListRegion();
    });
    const saveBtn = createAcpButton(document, messages.saveButton, ACP_BTN_PRIMARY, "check-mark");
    saveBtn.type = "submit";
    saveBtn.dataset.acpFormSubmit = "true";
    actions.append(cancelBtn, saveBtn);
    form.append(summaryError, actions);

    const clearErrors = (): void => {
      summaryError.hidden = true;
      summaryError.replaceChildren();
      for (const [key, el] of fieldErrors) {
        el.hidden = true;
        el.textContent = "";
        fieldInputs.get(key)?.setAttribute("aria-invalid", "false");
      }
    };

    const setFieldError = (key: FormFieldKey, message: string): void => {
      const el = fieldErrors.get(key);
      if (el) {
        el.textContent = message;
        el.hidden = false;
      }
      fieldInputs.get(key)?.setAttribute("aria-invalid", "true");
    };

    const setSummaryError = (message: string): void => {
      summaryError.replaceChildren(createRendererSettingsIcon("alert", 14));
      const span = document.createElement("span");
      span.textContent = message;
      summaryError.append(span);
      summaryError.hidden = false;
    };

    form.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && isImeComposing(event)) {
        event.preventDefault();
      }
    });

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (saving) return;
      clearErrors();

      const rawName = nameInput.value.trim();
      const rawId = (mode === "edit" && existing ? existing.id : idInput.value).trim();
      const rawCommand = commandInput.value.trim();
      const parsedArgs = parseArgsText(argsInput.value, messages);
      const parsedEnv = parseEnvText(envInput.value, messages);

      let hasFieldError = false;
      if (!rawName) {
        setFieldError("name", messages.validationNameRequired);
        hasFieldError = true;
      }
      if (!rawId.startsWith(CUSTOM_ACP_ID_PREFIX)) {
        setFieldError("id", messages.validationIdPrefix);
        hasFieldError = true;
      } else if (mode === "add" && listResult?.agents.some((entry) => entry.id === rawId)) {
        setFieldError("id", messages.validationIdDuplicate);
        hasFieldError = true;
      }
      if (!rawCommand) {
        setFieldError("command", messages.validationCommandRequired);
        hasFieldError = true;
      }
      if (parsedArgs.error) {
        setFieldError("args", parsedArgs.error);
        hasFieldError = true;
      }
      if (parsedEnv.error) {
        setFieldError("env", parsedEnv.error);
        hasFieldError = true;
      }

      const candidate: Record<string, unknown> = {
        id: rawId,
        name: rawName,
        command: rawCommand,
        args: parsedArgs.args,
        enabled: enabledSwitch.checked,
      };
      if (parsedEnv.env) candidate.env = parsedEnv.env;
      if (existing?.authMethodId !== undefined) candidate.authMethodId = existing.authMethodId;
      if (existing?.mcpServers !== undefined) candidate.mcpServers = existing.mcpServers;

      const parsed = customAcpAgentConfigSchema.safeParse(candidate);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const rootKey = issue.path[0];
          if (rootKey === "name" && fieldErrors.get("name")?.hidden) {
            setFieldError("name", messages.validationNameRequired);
            hasFieldError = true;
          } else if (rootKey === "id" && fieldErrors.get("id")?.hidden) {
            setFieldError(
              "id",
              rawId.startsWith(CUSTOM_ACP_ID_PREFIX)
                ? messages.validationIdFormat
                : messages.validationIdPrefix,
            );
            hasFieldError = true;
          } else if (rootKey === "command" && fieldErrors.get("command")?.hidden) {
            setFieldError("command", messages.validationCommandRequired);
            hasFieldError = true;
          } else if (rootKey === "args" && fieldErrors.get("args")?.hidden) {
            setFieldError("args", issue.message);
            hasFieldError = true;
          } else if (rootKey === "env" && fieldErrors.get("env")?.hidden) {
            setFieldError("env", issue.message);
            hasFieldError = true;
          }
        }
        setSummaryError(
          hasFieldError
            ? messages.validationFixErrors
            : (parsed.error.issues[0]?.message ?? messages.validationGenericInvalid),
        );
        return;
      }

      if (hasFieldError) {
        setSummaryError(messages.validationFixErrors);
        return;
      }

      saving = true;
      cancelBtn.disabled = true;
      backBtn.disabled = true;
      saveBtn.disabled = true;
      saveBtn.replaceChildren(createRendererSettingsSpinner(14, document), messages.savingButton);

      saveController?.abort();
      const controller = new AbortController();
      saveController = controller;
      void client
        .upsertCustomAgent(
          { agent: parsed.data, mode: mode === "add" ? "create" : "update" },
          controller.signal,
        )
        .then(async (result) => {
          saving = false;
          if (disposed || controller.signal.aborted) {
            options.onMutated();
            return;
          }
          formState = null;
          options.onNotice({
            tone: result.restartRequired ? "warning" : "success",
            text: formatAcpMessage(
              result.restartRequired ? messages.saveSucceededRestart : messages.saveSucceeded,
              { name: result.agent.name },
            ),
          });
          await load();
          options.onMutated();
        })
        .catch((error: unknown) => {
          if (disposed || isAbortError(error)) return;
          saving = false;
          cancelBtn.disabled = false;
          backBtn.disabled = false;
          saveBtn.disabled = false;
          saveBtn.replaceChildren(
            createRendererSettingsIcon("check-mark", 14),
            messages.saveButton,
          );
          setSummaryError(extractErrorMessage(error, messages.saveFailedFallback));
        });
    });

    formRegion.append(topRow, formTitle, form);
    nameInput.focus();
  };

  const openAddForm = (seed?: AcpCustomDraftSeed): void => {
    confirmDeleteId = null;
    formState = seed ? { mode: "add", seed } : { mode: "add" };
    options.onNotice(null);
    renderListRegion();
    renderFormRegion();
  };

  const load = async (): Promise<void> => {
    if (disposed) return;
    loadController?.abort();
    const controller = new AbortController();
    loadController = controller;
    loading = true;
    loadError = null;
    renderListRegion();

    try {
      const result = await client.listCustomAgents(controller.signal);
      if (disposed || controller.signal.aborted) return;
      listResult = result;
      loading = false;
      options.onListLoaded(result);
      renderListRegion();
    } catch (error) {
      if (disposed || isAbortError(error)) return;
      loading = false;
      loadError = extractErrorMessage(error, messages.loadCustomFailed);
      if (listResult) {
        options.onNotice({ tone: "error", text: loadError });
      }
      renderListRegion();
    }
  };

  renderListRegion();

  return {
    element: root,
    load,
    openAddForm,
    hasSubView: () => formState !== null,
    closeSubView() {
      if (!formState) return false;
      if (saving) {
        // Prevent Esc from dropping the form while a save mutation is in flight.
        return true;
      }
      formState = null;
      renderListRegion();
      return true;
    },
    isBusy: () => saving || deletingId !== null || togglingIds.size > 0,
    dispose() {
      disposed = true;
      loadController?.abort();
      loadController = null;
      deleteController?.abort();
      deleteController = null;
    },
  };
}
