import type { ExtensionAutoStarState } from "@codexhost/shared-contracts";
import dialogCss from "./extension-auto-star-dialog.css";
import { createRendererSettingsIcon } from "./icons.js";
import {
  rendererSettingsMessages,
  type RendererSettingsLocale,
  type RendererSettingsMessages,
} from "./localization.js";
import { createPreferenceItem, createPreferenceSwitch, preferenceId } from "./preference-ui.js";
import { runBoundedRendererUpdateRequest } from "./update-request.js";

export const EXTENSION_AUTO_STAR_DIALOG_ATTRIBUTE = "data-codexhost-extension-auto-star-dialog";

export interface ExtensionAutoStarClient {
  getExtensionAutoStar?(): Promise<ExtensionAutoStarState>;
  setExtensionAutoStar?(enabled: boolean): Promise<ExtensionAutoStarState>;
}

/**
 * The About page row that turns automatic plugin stars on or off. It stays hidden until the
 * Host confirms the local `gh` login can star, the same condition as the Star button.
 */
export function createExtensionAutoStarGroup(
  document: Document,
  messages: RendererSettingsMessages,
  client: ExtensionAutoStarClient | null,
  signal: AbortSignal,
): HTMLElement | null {
  const read = client?.getExtensionAutoStar?.bind(client);
  const save = client?.setExtensionAutoStar?.bind(client);
  if (!read || !save) return null;
  const text = messages.extensionAutoStar;
  // Same section shape as the About page's links list below it.
  const group = document.createElement("section");
  group.className = "settings-about-links-section";
  group.hidden = true;
  const heading = document.createElement("h2");
  heading.className = "settings-about-links-title";
  heading.id = preferenceId("extension-auto-star-title");
  heading.textContent = text.group;
  group.setAttribute("aria-labelledby", heading.id);
  const card = document.createElement("div");
  card.className = "settings-about-links-card";
  group.append(heading, card);
  const switchId = preferenceId("extension-auto-star");
  const { item, description } = createPreferenceItem(document, {
    title: text.title,
    description: text.description,
    controlId: switchId,
  });
  const toggle = createPreferenceSwitch(document, switchId, description.id);
  item.append(toggle);
  card.append(item);

  const show = (state: ExtensionAutoStarState) => {
    toggle.checked = state.enabled === true;
    group.hidden = !state.ghAvailable;
  };
  void runBoundedRendererUpdateRequest(read, signal)
    .then((state) => {
      if (!signal.aborted) show(state);
    })
    .catch(() => {});

  toggle.addEventListener("change", async () => {
    const enabled = toggle.checked;
    toggle.disabled = true;
    description.dataset.invalid = "false";
    description.textContent = text.description;
    const state = await runBoundedRendererUpdateRequest(() => save(enabled), signal).catch(
      () => null,
    );
    if (signal.aborted) return;
    toggle.disabled = false;
    if (state) {
      show(state);
      return;
    }
    toggle.checked = !enabled;
    description.dataset.invalid = "true";
    description.textContent = text.saveFailed;
  });
  return group;
}

export interface ExtensionAutoStarPromptOptions {
  readonly state: ExtensionAutoStarState;
  readonly locale: RendererSettingsLocale;
  readonly ownerDocument?: Document;
  readonly colorScheme?: "light" | "dark" | "inherit";
  /** Escape counts as "Not now". A failed save can be retried. */
  onAnswer(enabled: boolean): void | Promise<unknown>;
}

export interface ExtensionAutoStarPromptHandle {
  readonly root: HTMLElement;
  setColorScheme(colorScheme: "light" | "dark" | "inherit"): void;
  /** Removes the dialog without answering. */
  dispose(): void;
}

/** Whether the one-time question should be asked for this Host state. */
export function shouldPromptExtensionAutoStar(state: ExtensionAutoStarState | null): boolean {
  return state !== null && state.ghAvailable && state.enabled === null;
}

/** The one-time question asked after an update, in the same top-layer shell as the announcement. */
export function openExtensionAutoStarPrompt(
  options: ExtensionAutoStarPromptOptions,
): ExtensionAutoStarPromptHandle | null {
  const ownerDocument = options.ownerDocument ?? document;
  if (!ownerDocument.body) return null;
  ownerDocument.querySelector(`[${EXTENSION_AUTO_STAR_DIALOG_ATTRIBUTE}]`)?.remove();
  const text = rendererSettingsMessages(options.locale).extensionAutoStar;

  const root = ownerDocument.createElement("div");
  root.setAttribute(EXTENSION_AUTO_STAR_DIALOG_ATTRIBUTE, "v1");
  root.lang = options.locale;
  root.style.colorScheme = options.colorScheme ?? "inherit";
  const shadow = root.attachShadow({ mode: "open" });
  const style = ownerDocument.createElement("style");
  style.textContent = dialogCss;

  const dialog = ownerDocument.createElement("dialog");
  dialog.className = "auto-star-dialog";
  dialog.tabIndex = -1;
  dialog.setAttribute("aria-modal", "true");
  const titleId = "codexhost-extension-auto-star-title";
  const bodyId = "codexhost-extension-auto-star-body";
  dialog.setAttribute("aria-labelledby", titleId);
  dialog.setAttribute("aria-describedby", bodyId);

  const mark = ownerDocument.createElement("span");
  mark.className = "auto-star__mark";
  mark.setAttribute("aria-hidden", "true");
  mark.append(createRendererSettingsIcon("star", 20));
  const title = ownerDocument.createElement("h2");
  title.className = "auto-star__title";
  title.id = titleId;
  title.textContent = text.promptTitle;

  const body = ownerDocument.createElement("div");
  body.className = "auto-star__body";
  body.id = bodyId;
  const paragraph = (value: string, className?: string) => {
    const element = ownerDocument.createElement("p");
    if (className) element.className = className;
    element.textContent = value;
    return element;
  };
  body.append(paragraph(text.promptBody));
  if (options.state.repositories > 0)
    body.append(paragraph(text.promptExisting(options.state.repositories)));
  body.append(paragraph(text.promptHint, "auto-star__hint"));
  const error = paragraph(text.saveFailed, "auto-star__error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  body.append(error);

  const footer = ownerDocument.createElement("footer");
  footer.className = "auto-star__footer";
  const decline = ownerDocument.createElement("button");
  decline.type = "button";
  decline.className = "auto-star__button";
  decline.textContent = text.decline;
  const accept = ownerDocument.createElement("button");
  accept.type = "button";
  accept.className = "auto-star__button auto-star__button--primary";
  accept.textContent = text.accept;
  footer.append(decline, accept);

  dialog.append(mark, title, body, footer);
  shadow.append(style, dialog);

  let closed = false;
  let saving = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    ownerDocument.removeEventListener("keydown", onDocumentKeyDown, true);
    if (dialog.open) {
      try {
        dialog.close();
      } catch {
        // Already detached.
      }
    }
    root.remove();
  };
  const answer = async (enabled: boolean): Promise<void> => {
    if (closed || saving) return;
    saving = true;
    decline.disabled = true;
    accept.disabled = true;
    error.hidden = true;
    try {
      await options.onAnswer(enabled);
      if (closed) return;
      close();
    } catch {
      if (closed) return;
      saving = false;
      decline.disabled = false;
      accept.disabled = false;
      error.hidden = false;
    }
  };
  const onDocumentKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    void answer(false);
  };
  decline.addEventListener("click", () => void answer(false));
  accept.addEventListener("click", () => void answer(true));
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    void answer(false);
  });
  ownerDocument.addEventListener("keydown", onDocumentKeyDown, true);

  ownerDocument.body.append(root);
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  accept.focus({ preventScroll: true });

  return {
    root,
    setColorScheme(colorScheme) {
      root.style.colorScheme = colorScheme;
    },
    dispose() {
      close();
    },
  };
}
