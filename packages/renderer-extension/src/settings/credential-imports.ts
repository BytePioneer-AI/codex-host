import {
  credentialImportNameSchema,
  type CredentialImportRecord,
  type CredentialImportsRequest,
  type CredentialImportsResult,
  type CredentialOtherLogin,
  type CredentialSource,
  type HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";
import { type RendererAgent } from "../agent-selection-state.js";
import { createRendererAgentIcon, rendererAgentLabel } from "../renderer-agent-icon.js";
import type { CredentialImportMessages } from "./credential-import-messages.js";
import { accountDisplayText } from "./account-privacy.js";
import { createRendererSettingsIcon } from "./icons.js";

export interface RendererCredentialImportClient {
  credentialImports?(
    request: CredentialImportsRequest,
    targetHarnessId?: string,
  ): Promise<CredentialImportsResult>;
}

type DialogMode = "add" | "reimport" | "remove" | "done";

interface DialogState {
  readonly source?: CredentialSource | undefined;
  readonly record?: CredentialImportRecord | undefined;
  /** Opened from the section header: let the user pick among every compatible login. */
  readonly choose?: boolean | undefined;
}

const TARGET_HARNESS_ID = "pi";
const SECTION_IMPORT_KEY = "section:import";

/** Vendors codexhost recognizes in a Pi OAuth credential, mapped to the mark shown for them. */
const VENDOR_AGENTS = {
  "openai-codex": "codex",
  xai: "grok",
} as const satisfies Record<NonNullable<CredentialOtherLogin["vendor"]>, RendererAgent>;

function formatImportedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

/**
 * Default entry name for a new import. The first login of a provider gets the plain name
 * (`codex`, `grok`); further accounts get `<name>-<email prefix>` so the model entry in Pi
 * (`codex-alice/…`) tells which account it belongs to, then `<name>2`, `<name>3`… as a last resort.
 * Only known imports are checked here; the backend still rejects names Pi already uses.
 */
export function defaultImportName(
  source: CredentialSource,
  existing: readonly CredentialImportRecord[],
): string {
  const base = source.provider === "openai-codex" ? "codex" : "grok";
  const used = new Set(existing.map((record) => record.name));
  const valid = (name: string) => credentialImportNameSchema.safeParse(name).success;
  if (!used.has(base)) return base;
  const local = source.label.includes("@") ? (source.label.split("@")[0] ?? "") : "";
  const slug = local
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const named = `${base}-${slug}`.slice(0, 48).replace(/-+$/, "");
  if (slug && valid(named) && !used.has(named)) return named;
  for (let index = 2; ; index += 1) {
    const numbered = `${base}${index}`;
    if (!used.has(numbered)) return numbered;
  }
}

/**
 * Controls for copying a native login into another Harness. Two surfaces: a small Pi chip in the
 * identity of each compatible account row ("Import into Pi", or the copied entry name), and a
 * dedicated "Accounts in Pi" section below the account table that imports, lists, re-imports and
 * removes the copies. `section` is the second one.
 */
export function mountCredentialImports(
  root: HTMLElement,
  signal: AbortSignal,
  getClient: () => RendererCredentialImportClient | null,
  messages: CredentialImportMessages,
  changed: () => void,
  pluginFor: (id: string) => HarnessPluginDescriptor | undefined = () => undefined,
  options: { readonly defaultExpanded?: boolean } = {},
) {
  const document = root.ownerDocument;
  let snapshot: CredentialImportsResult = { sources: [], targets: [] };
  let busy = false;
  let dialog: HTMLDialogElement | undefined;
  // Pi's own logins are context, not something to act on, so they start collapsed.
  let othersExpanded = false;
  let sectionExpanded = options.defaultExpanded ?? true;
  let hideEmails = false;
  const shown = (text: string): string => accountDisplayText(text, hideEmails);
  const targetButtons = new Map<string, HTMLElement>();

  const importedRecords = (): readonly CredentialImportRecord[] =>
    snapshot.targets.find((target) => target.harnessId === TARGET_HARNESS_ID)?.imports ?? [];
  const piTarget = () =>
    snapshot.targets.find((candidate) => candidate.harnessId === TARGET_HARNESS_ID);
  /** Current native logins Pi can take, in the order the Host reports them. */
  const compatibleSources = (): readonly CredentialSource[] => {
    const target = piTarget();
    return target
      ? snapshot.sources.filter((source) => target.providers.includes(source.provider))
      : [];
  };
  const section = document.createElement("section");
  section.className = "settings-pi-accounts";
  section.hidden = true;
  section.tabIndex = -1;
  section.setAttribute("aria-label", messages.sectionTitle);
  const sectionHeader = document.createElement("div");
  sectionHeader.className = "settings-pi-accounts__header";
  const sectionToggle = document.createElement("button");
  sectionToggle.type = "button";
  sectionToggle.className = "settings-pi-accounts__fold";
  sectionToggle.setAttribute("aria-expanded", String(sectionExpanded));
  const sectionTitle = document.createElement("strong");
  sectionTitle.textContent = messages.sectionTitle;
  const sectionCount = document.createElement("span");
  sectionCount.className = "settings-pi-accounts__count";
  sectionToggle.append(
    createRendererSettingsIcon("chevron-right", 14),
    createRendererAgentIcon("pi", 16, document, pluginFor("pi")),
    sectionTitle,
    sectionCount,
  );
  const sectionHint = document.createElement("span");
  sectionHint.className = "settings-pi-accounts__hint";
  sectionHint.textContent = messages.sectionHint;
  const sectionImport = document.createElement("button");
  sectionImport.type = "button";
  sectionImport.className = "settings-pi-accounts__import";
  sectionImport.setAttribute("aria-haspopup", "dialog");
  sectionImport.append(createRendererSettingsIcon("add", 14), messages.sectionImport);
  sectionImport.addEventListener("click", () => {
    const sources = compatibleSources();
    // Prefer a login that has no copy yet; every compatible login stays selectable in the dialog.
    const free = sources.find(
      (source) => !importedRecords().some((record) => record.source.id === source.id),
    );
    const source = free ?? sources[0];
    if (source) openDialog("add", { source, choose: true }, SECTION_IMPORT_KEY);
  });
  sectionHeader.append(sectionToggle, sectionHint, sectionImport);
  const card = document.createElement("div");
  card.className = "settings-pi-accounts__card";
  card.id = "settings-pi-accounts-card";
  sectionToggle.setAttribute("aria-controls", card.id);
  sectionToggle.addEventListener("click", () => {
    sectionExpanded = !sectionExpanded;
    section.dataset.expanded = String(sectionExpanded);
    card.hidden = !sectionExpanded;
    sectionToggle.setAttribute("aria-expanded", String(sectionExpanded));
  });
  section.dataset.expanded = String(sectionExpanded);
  const othersToggle = document.createElement("button");
  othersToggle.type = "button";
  othersToggle.className = "settings-pi-accounts__toggle";
  othersToggle.setAttribute("aria-expanded", "false");
  const othersLabel = document.createElement("span");
  othersLabel.textContent = messages.othersTitle;
  const othersCount = document.createElement("span");
  othersCount.className = "settings-pi-accounts__toggle-count";
  othersToggle.append(createRendererSettingsIcon("chevron-right", 14), othersLabel, othersCount);
  const othersList = document.createElement("div");
  othersList.className = "settings-pi-accounts__others";
  othersList.hidden = true;
  othersList.id = "settings-pi-accounts-others";
  othersToggle.setAttribute("aria-controls", othersList.id);
  othersToggle.addEventListener("click", () => {
    othersExpanded = !othersExpanded;
    othersList.hidden = !othersExpanded;
    othersToggle.setAttribute("aria-expanded", String(othersExpanded));
  });
  section.append(sectionHeader, card);
  const rows = new Map<string, HTMLElement>();

  const metaPart = (text: string, className?: string, code = false): HTMLElement => {
    const part = document.createElement(code ? "code" : "span");
    part.textContent = text;
    if (className) part.className = className;
    return part;
  };
  /** Vendor mark, matching the account table above so the same credential always looks the same. */
  const createMark = (agent: RendererAgent | undefined): HTMLElement => {
    const mark = document.createElement("div");
    mark.setAttribute("aria-hidden", "true");
    mark.className = agent
      ? "settings-harness-account__logo"
      : "settings-harness-account__logo settings-pi-accounts__other-mark";
    if (agent) mark.dataset.agent = agent;
    mark.append(createRendererAgentIcon(agent ?? "pi", 26, document, pluginFor(agent ?? "pi")));
    return mark;
  };
  const renderRow = (record: CredentialImportRecord): HTMLElement => {
    const row = document.createElement("div");
    row.className = "settings-pi-accounts__row";
    row.tabIndex = -1;
    row.dataset.importName = record.name;
    row.setAttribute("aria-label", shown(record.source.label));
    const agent = record.source.harnessId;
    const mark = createMark(agent);
    const identity = document.createElement("div");
    identity.className = "settings-pi-accounts__identity";
    const label = document.createElement("strong");
    label.className = "settings-account-email";
    label.textContent = shown(record.source.label);
    label.title = label.textContent;
    label.translate = false;
    const meta = document.createElement("div");
    meta.className = "settings-account-metadata";
    const source = compatibleSources().find(
      (source) => source.id === record.source.id && source.provider === record.source.provider,
    );
    const parts: HTMLElement[] = [
      metaPart(rendererAgentLabel(agent, pluginFor(agent)), "settings-pi-accounts__agent"),
      metaPart(`${record.name}/…`, undefined, true),
      metaPart(messages.copied),
    ];
    const time = formatImportedAt(record.importedAt);
    if (time) parts.push(metaPart(time));
    parts.forEach((part, index) => {
      if (index > 0) {
        const separator = metaPart("·");
        separator.setAttribute("aria-hidden", "true");
        meta.append(separator);
      }
      meta.append(part);
    });
    identity.append(label, meta);
    const actions = document.createElement("div");
    actions.className = "settings-pi-accounts__actions";
    const reimport = document.createElement("button");
    reimport.type = "button";
    reimport.className = "settings-account-action";
    reimport.textContent = messages.rowReimport;
    reimport.setAttribute("aria-label", `${messages.reimport}: ${shown(record.source.label)}`);
    reimport.disabled = busy || !source;
    reimport.title = messages.reimport;
    reimport.addEventListener("click", () => {
      if (source) openDialog("reimport", { source, record }, `row:${record.name}`);
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "settings-account-action settings-pi-accounts__remove";
    remove.textContent = messages.rowRemove;
    remove.setAttribute("aria-label", `${messages.remove}: ${shown(record.source.label)}`);
    remove.disabled = busy;
    remove.addEventListener("click", () => openDialog("remove", { record }, `row:${record.name}`));
    // Reimport needs both the original login and a compatible target.
    if (source) actions.append(reimport);
    actions.append(remove);
    row.append(mark, identity, actions);
    rows.set(record.name, row);
    return row;
  };
  const loginTypeLabel = (type: "oauth" | "api_key" | "unknown"): string =>
    type === "oauth"
      ? messages.typeOauth
      : type === "api_key"
        ? messages.typeApiKey
        : messages.typeOther;
  /** A login Pi already had: listed for completeness, read-only, no actions. */
  const renderOtherRow = (login: CredentialOtherLogin): HTMLElement => {
    const row = document.createElement("div");
    row.className = "settings-pi-accounts__row settings-pi-accounts__row--other";
    // A recognized OAuth vendor gets its own mark; anything else keeps the neutral Pi mark.
    const agent = login.vendor ? VENDOR_AGENTS[login.vendor] : undefined;
    row.setAttribute(
      "aria-label",
      [shown(login.label ?? login.provider), agent && rendererAgentLabel(agent, pluginFor(agent))]
        .filter(Boolean)
        .join(" · "),
    );
    const mark = createMark(agent);
    const identity = document.createElement("div");
    identity.className = "settings-pi-accounts__identity";
    const title = document.createElement("strong");
    title.className = "settings-account-email";
    title.textContent = shown(login.label ?? login.provider);
    title.title = title.textContent;
    title.translate = false;
    const meta = document.createElement("div");
    meta.className = "settings-account-metadata";
    const parts: HTMLElement[] = [];
    if (login.label) parts.push(metaPart(login.provider, undefined, true));
    parts.push(metaPart(loginTypeLabel(login.type)));
    parts.forEach((part, index) => {
      if (index > 0) {
        const separator = metaPart("·");
        separator.setAttribute("aria-hidden", "true");
        meta.append(separator);
      }
      meta.append(part);
    });
    identity.append(title, meta);
    row.append(mark, identity);
    return row;
  };
  const renderSection = (): void => {
    // Stay hidden until Pi is known as a target, so a failed or unsupported host shows nothing.
    const target = piTarget();
    section.hidden = !target;
    const records = importedRecords();
    const others = target?.others ?? [];
    sectionCount.textContent = String(records.length + others.length);
    section.dataset.expanded = String(sectionExpanded);
    card.hidden = !sectionExpanded;
    sectionToggle.setAttribute("aria-expanded", String(sectionExpanded));
    sectionImport.hidden = compatibleSources().length === 0;
    sectionImport.disabled = busy;
    rows.clear();
    if (records.length + others.length === 0) {
      const empty = document.createElement("p");
      empty.className = "settings-pi-accounts__empty";
      empty.textContent = messages.sectionEmpty;
      card.replaceChildren(empty);
      return;
    }
    const content: HTMLElement[] = records.map(renderRow);
    if (others.length > 0) {
      othersCount.textContent = String(others.length);
      othersList.hidden = !othersExpanded;
      othersToggle.setAttribute("aria-expanded", String(othersExpanded));
      othersList.replaceChildren(...others.map(renderOtherRow));
      content.push(othersToggle, othersList);
    }
    card.replaceChildren(...content);
  };

  const run = async (request: CredentialImportsRequest): Promise<boolean> => {
    if (busy || signal.aborted) return false;
    busy = true;
    renderSection();
    changed();
    let ok = false;
    try {
      const client = getClient();
      if (!client?.credentialImports) throw new Error("Unavailable");
      const result = await client.credentialImports(
        request,
        request.action === "list" ? undefined : TARGET_HARNESS_ID,
      );
      if (signal.aborted) return false;
      snapshot = result;
      ok = true;
    } catch {
      ok = false;
    } finally {
      busy = false;
      if (!signal.aborted) {
        renderSection();
        changed();
      }
    }
    return ok;
  };

  const openDialog = (initialMode: DialogMode, initial: DialogState, returnKey?: string): void => {
    if (busy || dialog || signal.aborted) return;
    const modal = document.createElement("dialog");
    dialog = modal;
    modal.className = "settings-account-dialog settings-credential-dialog";
    const title = document.createElement("h2");
    const body = document.createElement("div");
    body.className = "settings-credential-dialog__body";
    const error = document.createElement("p");
    error.className = "settings-credential-dialog__error";
    error.setAttribute("role", "alert");
    const controls = document.createElement("div");
    controls.className = "settings-credential-dialog__actions";
    modal.append(title, body, error, controls);

    let state = initial;
    let mode: DialogMode = initialMode;
    let nameInput: HTMLInputElement | undefined;
    let nameEdited = false;
    let sourceRadios: HTMLInputElement[] = [];
    let refreshPreview = (): void => undefined;

    const command = (
      text: string,
      onClick: () => void | Promise<void>,
      variant: "primary" | "secondary" | "danger" = "secondary",
    ): HTMLButtonElement => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = text;
      button.className =
        variant === "primary"
          ? "settings-command-button"
          : variant === "danger"
            ? "settings-command-button settings-command-button--secondary settings-command-button--danger"
            : "settings-command-button settings-command-button--secondary";
      button.addEventListener("click", () => void onClick());
      return button;
    };
    const line = (label: string, value: string, code = false): HTMLElement => {
      const row = document.createElement("div");
      row.className = "settings-credential-dialog__line";
      const key = document.createElement("span");
      key.textContent = label;
      const content = document.createElement(code ? "code" : "span");
      content.textContent = value;
      row.append(key, content);
      return row;
    };
    const note = (text: string): HTMLElement => {
      const paragraph = document.createElement("p");
      paragraph.textContent = text;
      return paragraph;
    };
    /** Radio list of compatible logins, shown when the dialog starts from the section header. */
    const sourcePicker = (choices: readonly CredentialSource[]): HTMLElement => {
      const group = document.createElement("fieldset");
      group.className = "settings-credential-dialog__sources";
      const legend = document.createElement("legend");
      legend.textContent = messages.source;
      group.append(legend);
      for (const choice of choices) {
        const option = document.createElement("label");
        option.className = "settings-credential-dialog__source";
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "settings-credential-source";
        radio.value = choice.id;
        radio.checked = choice.id === state.source?.id;
        sourceRadios.push(radio);
        const copy = document.createElement("span");
        const label = document.createElement("strong");
        label.textContent = shown(choice.label);
        label.translate = false;
        const existing = importedRecords().find((record) => record.source.id === choice.id);
        const agent = choice.harnessId;
        const detail = document.createElement("span");
        detail.textContent = [
          rendererAgentLabel(agent, pluginFor(agent)),
          existing
            ? messages.sourceImported.replace("{name}", existing.name)
            : messages.sourceCurrent,
        ].join(" · ");
        copy.append(label, detail);
        radio.addEventListener("change", () => {
          if (!radio.checked) return;
          state = { ...state, source: choice };
          if (nameInput && !nameEdited) {
            nameInput.value = defaultImportName(choice, importedRecords());
          }
          refreshPreview();
        });
        option.append(radio, copy);
        group.append(option);
      }
      return group;
    };
    const setBusy = (value: boolean): void => {
      for (const child of controls.children) (child as HTMLButtonElement).disabled = value;
      if (nameInput) nameInput.disabled = value;
      for (const radio of sourceRadios) radio.disabled = value;
    };
    const submit = async (request: CredentialImportsRequest, next: DialogMode | null) => {
      error.textContent = "";
      setBusy(true);
      const ok = await run(request);
      if (signal.aborted) return;
      if (!ok) {
        error.textContent = messages.failed;
        setBusy(false);
        nameInput?.focus();
        return;
      }
      if (next) {
        // Re-resolve the record from the fresh snapshot so the done view stays truthful.
        const name = request.action === "list" ? undefined : request.name;
        state = {
          source: state.source,
          record: importedRecords().find((record) => record.name === name) ?? state.record,
        };
        show(next);
      } else {
        modal.close();
      }
    };

    const show = (next: DialogMode): void => {
      mode = next;
      error.textContent = "";
      nameInput = undefined;
      sourceRadios = [];
      body.replaceChildren();
      controls.replaceChildren();
      const { source, record } = state;
      const close = () => modal.close();
      if (mode === "add" || mode === "reimport") {
        title.textContent = mode === "add" ? messages.add : messages.reimport;
        modal.setAttribute("aria-label", title.textContent);
        const active = source ?? record?.source;
        const choices = mode === "add" && state.choose ? compatibleSources() : [];
        if (choices.length > 1) body.append(sourcePicker(choices));
        else if (active) body.append(line(messages.source, shown(active.label)));
        const input = document.createElement("input");
        input.type = "text";
        input.maxLength = 48;
        input.autocomplete = "off";
        input.spellcheck = false;
        input.value =
          record?.name ?? (source ? defaultImportName(source, importedRecords()) : "codex");
        input.readOnly = Boolean(record);
        input.addEventListener("input", () => {
          nameEdited = true;
        });
        nameInput = input;
        const label = document.createElement("label");
        label.className = "settings-credential-dialog__field";
        const caption = document.createElement("span");
        caption.textContent = messages.name;
        label.append(caption, input);
        const preview = note("");
        const update = () => {
          preview.textContent = (
            mode === "reimport" ? messages.reimportPreview : messages.preview
          ).replace("{name}", input.value);
        };
        input.addEventListener("input", update);
        refreshPreview = update;
        update();
        body.append(label, preview, note(messages.warning));
        controls.append(
          command(messages.cancel, close),
          command(
            messages.confirm,
            async () => {
              const source = state.source;
              if (!source) return;
              if (!credentialImportNameSchema.safeParse(input.value).success) {
                error.textContent = messages.invalidName;
                input.focus();
                return;
              }
              await submit(
                {
                  action: mode === "reimport" ? "reimport" : "import",
                  sourceId: source.id,
                  name: record?.name ?? input.value,
                  confirmed: true,
                },
                "done",
              );
            },
            "primary",
          ),
        );
        (mode === "add" ? input : (controls.children[0] as HTMLElement)).focus();
      } else if (mode === "remove" && record) {
        title.textContent = messages.remove;
        modal.setAttribute("aria-label", title.textContent);
        body.append(note(messages.removeWarning.replace("{name}", record.name)));
        const cancel = command(messages.cancel, close);
        controls.append(
          cancel,
          command(
            messages.remove,
            () =>
              submit(
                {
                  action: "remove",
                  name: record.name,
                  expected: { sourceId: record.source.id, importedAt: record.importedAt },
                  confirmed: true,
                },
                null,
              ),
            "danger",
          ),
        );
        cancel.focus();
      } else {
        title.textContent = messages.doneTitle;
        modal.setAttribute("aria-label", title.textContent);
        const name = record?.name;
        if (name) body.append(line(messages.entry, `${name}/…`, true));
        body.append(note(messages.done));
        const done = command(messages.close, close, "primary");
        controls.append(done);
        done.focus();
      }
    };

    modal.addEventListener("cancel", (event) => {
      if (busy) event.preventDefault();
    });
    modal.addEventListener("close", () => {
      modal.remove();
      dialog = undefined;
      const target = returnKey
        ? returnKey === SECTION_IMPORT_KEY
          ? sectionImport
          : (targetButtons.get(returnKey) ?? rows.get(returnKey.replace(/^row:/, "")))
        : undefined;
      (target?.isConnected ? target : section).focus();
    });
    show(initialMode);
    root.append(modal);
    modal.showModal();
  };

  signal.addEventListener("abort", () => dialog?.remove(), { once: true });
  renderSection();

  return {
    /** Mask the middle of email addresses in the section and dialogs (screen sharing). */
    setHideEmails(value: boolean): void {
      if (hideEmails === value) return;
      hideEmails = value;
      renderSection();
    },
    /** Dedicated "imported into Pi" section, rendered below the account table. */
    section: section as HTMLElement,
    refresh: async (): Promise<void> => {
      await run({ action: "list" });
    },
    /**
     * Small target icon for a source account, or null when this login has no verified-compatible
     * target. Incompatible rows intentionally render nothing.
     */
    button(harnessId: string, accountLabel: string): HTMLElement | null {
      const source = snapshot.sources.find(
        (candidate) => candidate.harnessId === harnessId && candidate.label === accountLabel,
      );
      const target = snapshot.targets.find(
        (candidate) =>
          candidate.harnessId === TARGET_HARNESS_ID &&
          source &&
          candidate.providers.includes(source.provider),
      );
      if (!source || !target) return null;
      const record = target.imports.find((candidate) => candidate.source.id === source.id);
      const key = `${harnessId}:${accountLabel}:import`;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "settings-account-pi-import";
      button.dataset.accountFocus = key;
      button.disabled = busy;
      const hint = record ? messages.importedHint.replace("{name}", record.name) : messages.add;
      button.title = hint;
      button.setAttribute("aria-label", hint);
      button.append(createRendererAgentIcon("pi", 12, document, pluginFor("pi")));
      if (record) {
        // Copied: show the entry the login became in Pi; clicking reveals it in the Pi section.
        button.dataset.state = "imported";
        const name = document.createElement("code");
        name.textContent = `${record.name}/…`;
        name.translate = false;
        button.append(name, createRendererSettingsIcon("check", 12));
      } else {
        button.setAttribute("aria-haspopup", "dialog");
        button.append(messages.add);
      }
      button.addEventListener("click", () => {
        if (!record) {
          openDialog("add", { source }, key);
          return;
        }
        if (!sectionExpanded) {
          sectionExpanded = true;
          renderSection();
          sectionToggle.setAttribute("aria-expanded", "true");
        }
        const row = rows.get(record.name);
        row?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        row?.focus();
      });
      targetButtons.set(key, button);
      return button;
    },
  };
}
