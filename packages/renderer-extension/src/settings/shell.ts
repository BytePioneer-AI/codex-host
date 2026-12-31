import settingsCss from "./shell.css";
import accountsCss from "./accounts.css";
import delegationCss from "./delegation.css";
import sponsorEffectsCss from "./sponsor-effects.css";
import aboutPageCss from "./about-page.css";
import updatesPageCss from "./updates-page.css";
import consoleComponentsCss from "../console/components.css";
import receiptCss from "../console/receipt.css";
import annualReportCss from "../console/annual-report/annual-report.css";
import usageCss from "../console/usage/usage.css";
import tailwindCss from "./tailwind.css";
import coloredBrandCss from "../renderer-brand-mark.css";
import { createRendererColoredBrandMark } from "../renderer-brand-mark.js";
import {
  RendererSettingsNavigationState,
  RendererSettingsPageScope,
  createRendererSettingsPageRegistry,
  type RendererSettingsPageDefinition,
  type RendererSettingsPageRegistry,
} from "./core.js";
import type {
  RendererSettingsDynamicPageEntry,
  RendererSettingsPluginPagesSource,
} from "./desktop-extension-settings-pages.js";
import { parseSafeExtensionIconUrl } from "./desktop-extensions-shared.js";
import { createRendererSettingsIcon } from "./icons.js";
import {
  DEFAULT_RENDERER_SETTINGS_MESSAGES,
  type RendererSettingsMessages,
} from "./localization.js";
import {
  CODEXHOST_GITHUB_REPOSITORY_URL,
  createDefaultRendererSettingsRegistry,
  resolveLegacyRendererSettingsPageId,
} from "./pages.js";
import { RELEASE_ANNOUNCEMENT_DIALOG_ATTRIBUTE } from "./release-announcement-dialog.js";
import { configureSettingsNavStrip, trapSettingsModalFocus } from "./shell-navigation.js";

export const SETTINGS_SHELL_ATTRIBUTE = "data-codexhost-settings-shell";
export const RENDERER_SETTINGS_COLOR_SCHEME = "inherit";
const NESTED_OVERLAY_SELECTOR = [
  "dialog[open]",
  '[role="dialog"][aria-modal="true"]',
  '[role="menu"]',
  "[data-menu-popup]",
  ".console-usage-combo__popup:not([hidden])",
].join(", ");

function hasNestedShadowOverlay(container: ParentNode): boolean {
  for (const element of container.querySelectorAll("*")) {
    const nested = element.shadowRoot;
    if (!nested) continue;
    if (nested.querySelector(NESTED_OVERLAY_SELECTOR) || hasNestedShadowOverlay(nested)) {
      return true;
    }
  }
  return false;
}

export interface RendererSettingsShell {
  readonly root: HTMLElement;
  readonly surface: HTMLElement;
  readonly registry: RendererSettingsPageRegistry;
  readonly supported: boolean;
  readonly activePageId: string;
  readonly open: boolean;
  openSettings(opener?: HTMLElement, pageId?: string): boolean;
  navigateToPage(pageId: string): boolean;
  close(): void;
  dispose(): void;
}

declare global {
  interface Window {
    __codexhostSettingsShellV1?: RendererSettingsShell;
  }
}

function setActiveNavigation(
  buttons: ReadonlyMap<string, HTMLButtonElement>,
  activePageId: string,
): void {
  for (const [pageId, button] of buttons) {
    if (pageId === activePageId) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
}

export interface RendererSettingsShellOptions {
  /** Reports page visibility so the rail trigger can mirror native selection. */
  onOpenChange?(open: boolean): void;
  /** Optional dynamic settings pages contributed by enabled Desktop extensions. */
  pluginPages?: RendererSettingsPluginPagesSource;
}

export function mountRendererSettingsShell(
  registry?: RendererSettingsPageRegistry,
  ownerDocument: Document = document,
  messages: RendererSettingsMessages = DEFAULT_RENDERER_SETTINGS_MESSAGES,
  { onOpenChange, pluginPages }: RendererSettingsShellOptions = {},
): RendererSettingsShell {
  const resolvedRegistry = registry ?? createDefaultRendererSettingsRegistry(messages);
  if (!ownerDocument.body) throw new Error("Renderer document body is unavailable");
  if (ownerDocument.querySelector(`[${SETTINGS_SHELL_ATTRIBUTE}]`)) {
    throw new Error("A codexhost settings shell is already mounted");
  }

  const root = ownerDocument.createElement("div");
  root.setAttribute(SETTINGS_SHELL_ATTRIBUTE, "v1");
  root.lang = messages.locale;
  root.style.colorScheme = RENDERER_SETTINGS_COLOR_SCHEME;
  const shadow = root.attachShadow({ mode: "open" });
  const style = ownerDocument.createElement("style");
  // Tailwind declares the cascade layer order, so it must precede the unlayered settings CSS.
  style.textContent = `${tailwindCss}\n${settingsCss}\n${accountsCss}\n${delegationCss}\n${sponsorEffectsCss}\n${aboutPageCss}\n${updatesPageCss}\n${consoleComponentsCss}\n${usageCss}\n${receiptCss}\n${annualReportCss}\n${coloredBrandCss}`;

  const surface = ownerDocument.createElement("div");
  surface.className = "codexhost-settings-page";
  surface.hidden = true;
  const frame = ownerDocument.createElement("section");
  frame.className = "settings-frame";
  frame.setAttribute("role", "dialog");
  frame.setAttribute("aria-modal", "true");
  frame.tabIndex = -1;

  const header = ownerDocument.createElement("header");
  header.className = "settings-header";
  const brand = ownerDocument.createElement("div");
  brand.className = "settings-brand";
  const brandMark = ownerDocument.createElement("span");
  brandMark.className = "settings-brand__mark";
  brandMark.append(createRendererColoredBrandMark(ownerDocument, 24));
  const brandCopy = ownerDocument.createElement("span");
  brandCopy.className = "settings-brand__copy";
  brandCopy.id = "codexhost-settings-page-title";
  const brandName = ownerDocument.createElement("span");
  brandName.className = "settings-brand__name";
  brandName.textContent = "CodexHost";
  const brandSeparator = ownerDocument.createElement("span");
  brandSeparator.className = "settings-brand__separator";
  brandSeparator.setAttribute("aria-hidden", "true");
  brandSeparator.textContent = "·";
  const brandTitle = ownerDocument.createElement("span");
  brandTitle.className = "settings-brand__title";
  brandTitle.textContent = messages.title;
  brandCopy.append(brandName, brandSeparator, brandTitle);
  brand.append(brandMark, brandCopy);

  const headerActions = ownerDocument.createElement("div");
  headerActions.className = "settings-header-actions";
  const closeButton = ownerDocument.createElement("button");
  closeButton.type = "button";
  closeButton.className = "settings-icon-button";
  closeButton.setAttribute("aria-label", messages.close);
  closeButton.title = messages.close;
  closeButton.append(createRendererSettingsIcon("close", 18));
  headerActions.append(closeButton);
  header.append(brand, headerActions);

  const layout = ownerDocument.createElement("div");
  layout.className = "settings-layout";
  const sidebar = ownerDocument.createElement("aside");
  sidebar.className = "settings-sidebar";

  const navStrip = ownerDocument.createElement("div");
  navStrip.className = "settings-nav-strip";
  const createNavScrollButton = (direction: "prev" | "next"): HTMLButtonElement => {
    const button = ownerDocument.createElement("button");
    button.type = "button";
    button.tabIndex = -1;
    button.className = `settings-nav-scroll settings-nav-scroll--${direction}`;
    const label = direction === "prev" ? messages.scrollSectionsLeft : messages.scrollSectionsRight;
    button.setAttribute("aria-label", label);
    button.title = label;
    button.append(
      createRendererSettingsIcon(direction === "prev" ? "chevron-left" : "chevron-right", 15),
    );
    return button;
  };
  const navScrollPrev = createNavScrollButton("prev");
  const navScrollNext = createNavScrollButton("next");

  const navigation = ownerDocument.createElement("nav");
  navigation.className = "settings-nav";
  navigation.setAttribute("aria-label", messages.sectionsLabel);
  const page = ownerDocument.createElement("main");
  page.className = "settings-page";
  const pageContent = ownerDocument.createElement("div");
  pageContent.className = "settings-page__content";
  page.append(pageContent);
  navStrip.append(navScrollPrev, navigation, navScrollNext);
  sidebar.append(navStrip);
  layout.append(sidebar, page);
  frame.append(header, layout);
  frame.setAttribute("aria-labelledby", brandCopy.id);
  surface.append(frame);
  shadow.append(style, surface);
  ownerDocument.body.append(root);

  const ownerWindow = ownerDocument.defaultView;
  const navigationState = new RendererSettingsNavigationState(resolvedRegistry);
  const navigationButtons = new Map<string, HTMLButtonElement>();
  const dynamicPagesById = new Map<string, RendererSettingsDynamicPageEntry>();
  const navStripControl = configureSettingsNavStrip(
    ownerDocument,
    navStrip,
    navigation,
    navScrollPrev,
    navScrollNext,
  );
  let activePageId = navigationState.activePageId;
  let activePageDefinition: RendererSettingsPageDefinition | null = null;
  let activePageRevision: string | undefined;
  let activeScope: RendererSettingsPageScope | null = null;
  let activeCleanup: (() => void) | null = null;
  let activeOverlayDetector: (() => boolean) | null = null;
  let opener: HTMLElement | null = null;
  let sawPointerDown = false;
  let suppressBackdropClick = false;
  let lifecycleGeneration = 0;
  let disposed = false;

  const resolveTargetPageId = (pageId: string): string | undefined => {
    if (resolvedRegistry.getPage(pageId) || dynamicPagesById.has(pageId)) return pageId;
    const mapped = resolveLegacyRendererSettingsPageId(pageId);
    if (mapped !== pageId && (resolvedRegistry.getPage(mapped) || dynamicPagesById.has(mapped))) {
      return mapped;
    }
    return undefined;
  };

  const resolvePage = (pageId: string): RendererSettingsPageDefinition | undefined =>
    resolvedRegistry.getPage(pageId) ?? dynamicPagesById.get(pageId)?.definition;

  const disposeActivePage = (): void => {
    activeScope?.dispose();
    activeScope = null;
    activePageDefinition = null;
    activePageRevision = undefined;
    activeOverlayDetector = null;
    const cleanup = activeCleanup;
    activeCleanup = null;
    try {
      cleanup?.();
    } catch {
      // A contributed page cannot block shell navigation or disposal.
    }
  };

  const renderMountFailure = (): void => {
    pageContent.replaceChildren();
    const error = ownerDocument.createElement("div");
    error.className = "settings-page-error";
    error.textContent = messages.pageUnavailable;
    pageContent.append(error);
  };

  const navigateToPage = (pageId: string): boolean => {
    if (disposed) return false;
    const targetPageId = resolveTargetPageId(pageId);
    if (!targetPageId) return false;
    activatePage(targetPageId);
    if (pageId === "sponsor" && targetPageId === "about") {
      pageContent
        .querySelector<HTMLElement>("[data-about-sponsor-section]")
        ?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    }
    if (!surface.hidden) focusActiveNavigation();
    return true;
  };

  const activatePage = (pageId: string): void => {
    const definition = resolvePage(pageId);
    if (!definition) throw new Error(`Unknown settings page: ${pageId}`);
    if (resolvedRegistry.getPage(pageId)) {
      navigationState.select(pageId);
    }
    activePageId = pageId;
    disposeActivePage();
    activePageDefinition = definition;
    activePageRevision = dynamicPagesById.get(pageId)?.revision;
    setActiveNavigation(navigationButtons, pageId);
    navStripControl.ensureElementVisible(navigationButtons.get(pageId) ?? null);
    pageContent.dataset.page = pageId;
    pageContent.replaceChildren();
    const scope = new RendererSettingsPageScope();
    activeScope = scope;
    try {
      activeCleanup =
        definition.mount({
          content: pageContent,
          signal: scope.signal,
          runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
          navigateToPage,
          registerOverlayDetector: (detector) => {
            if (activeScope === scope) activeOverlayDetector = detector;
          },
        }) ?? null;
    } catch {
      scope.dispose();
      activeScope = null;
      activeOverlayDetector = null;
      renderMountFailure();
    }
  };

  const createNavigationSection = (label: string, sectionId: string): HTMLElement => {
    const section = ownerDocument.createElement("div");
    section.className = "settings-nav-section-label";
    section.dataset.navSection = sectionId;
    section.textContent = label;
    return section;
  };

  const createNavigationButton = (
    definition: RendererSettingsPageDefinition,
    entry?: RendererSettingsDynamicPageEntry,
  ): HTMLButtonElement => {
    const button = ownerDocument.createElement("button");
    button.type = "button";
    button.className = "settings-nav-button";
    button.dataset.pageId = definition.id;
    if (entry) button.dataset.extensionId = entry.extensionId;
    const iconUrl = parseSafeExtensionIconUrl(entry?.iconDataUrl);
    if (iconUrl) {
      const image = ownerDocument.createElement("img");
      image.className = "settings-nav-button__plugin-icon";
      image.alt = "";
      image.width = 16;
      image.height = 16;
      image.decoding = "async";
      image.addEventListener(
        "error",
        () => {
          image.replaceWith(createRendererSettingsIcon(definition.icon, 17));
        },
        { once: true },
      );
      image.src = iconUrl;
      button.append(image);
    } else {
      button.append(createRendererSettingsIcon(definition.icon, 17));
    }
    const label = ownerDocument.createElement("span");
    label.textContent = definition.label;
    button.append(label);
    return button;
  };

  const starLink = ownerDocument.createElement("a");
  starLink.className = "settings-nav-button settings-nav-star-link";
  starLink.href = CODEXHOST_GITHUB_REPOSITORY_URL;
  starLink.target = "_blank";
  starLink.rel = "noopener noreferrer";
  starLink.setAttribute("aria-label", messages.starOnGitHub);
  starLink.title = messages.starOnGitHub;
  starLink.append(createRendererSettingsIcon("github", 17));
  const starLabel = ownerDocument.createElement("span");
  starLabel.textContent = messages.starOnGitHub;
  starLink.append(starLabel);

  const renderNavigation = (): void => {
    dynamicPagesById.clear();
    navigationButtons.clear();
    const pluginEntries = pluginPages?.getPages() ?? [];
    for (const entry of pluginEntries) {
      if (!resolvedRegistry.getPage(entry.definition.id)) {
        dynamicPagesById.set(entry.definition.id, entry);
      }
    }

    const nodes: HTMLElement[] = [createNavigationSection(messages.generalSection, "general")];
    let pluginsAndOtherRendered = false;

    const appendPluginsSection = (): void => {
      if (pluginEntries.length === 0) return;
      nodes.push(createNavigationSection(messages.pluginsSection, "plugins"));
      for (const entry of pluginEntries) {
        if (!dynamicPagesById.has(entry.definition.id)) continue;
        const button = createNavigationButton(entry.definition, entry);
        navigationButtons.set(entry.definition.id, button);
        nodes.push(button);
      }
    };

    for (const definition of resolvedRegistry.pages) {
      if (definition.id === "about" && !pluginsAndOtherRendered) {
        appendPluginsSection();
        nodes.push(createNavigationSection(messages.otherSection, "other"));
        pluginsAndOtherRendered = true;
      }
      const button = createNavigationButton(definition);
      navigationButtons.set(definition.id, button);
      nodes.push(button);
    }

    if (!pluginsAndOtherRendered) {
      appendPluginsSection();
    }

    nodes.push(starLink);
    navigation.replaceChildren(...nodes);
    setActiveNavigation(navigationButtons, activePageId);
    navStripControl.update();
    navStripControl.ensureElementVisible(navigationButtons.get(activePageId) ?? null);
  };

  renderNavigation();

  const unsubscribePluginPages =
    pluginPages?.subscribe(() => {
      if (disposed) return;
      renderNavigation();
      if (!surface.hidden) {
        const resolved = resolvePage(activePageId);
        if (!resolved) {
          const fallbackPageId = resolvedRegistry.getPage("desktop-extensions")
            ? "desktop-extensions"
            : resolvedRegistry.defaultPageId;
          activatePage(fallbackPageId);
        } else {
          const nextDynamic = dynamicPagesById.get(activePageId);
          const changed =
            resolved !== activePageDefinition ||
            (nextDynamic !== undefined && nextDynamic.revision !== activePageRevision);
          if (changed) {
            activatePage(activePageId);
          }
        }
      }
    }) ?? null;

  const supported = true;
  const focusActiveNavigation = (): void => {
    const button = navigationButtons.get(activePageId);
    if (button) {
      button.focus({ preventScroll: true, focusVisible: false });
      return;
    }
    frame.focus({ preventScroll: true });
  };
  const hasOpenNestedOverlay = (): boolean => {
    let pageOverlayOpen = false;
    try {
      pageOverlayOpen = Boolean(activeOverlayDetector?.());
    } catch {
      pageOverlayOpen = false;
    }
    return Boolean(
      pageOverlayOpen ||
      shadow.querySelector("dialog[open], .settings-select__popover, [data-menu-popup]") ||
      pageContent.querySelector(NESTED_OVERLAY_SELECTOR) ||
      ownerDocument.querySelector(`[${RELEASE_ANNOUNCEMENT_DIALOG_ATTRIBUTE}], dialog[open]`) ||
      hasNestedShadowOverlay(pageContent),
    );
  };
  const isBackdropTarget = (event: Event): boolean => {
    const pathTarget = typeof event.composedPath === "function" ? event.composedPath()[0] : null;
    return (pathTarget ?? event.target) === surface;
  };
  const detachModalListeners = (): void => {
    ownerDocument.removeEventListener("keydown", onKeyDown, true);
    ownerDocument.removeEventListener("pointerdown", onDocumentPointerDown, true);
    ownerDocument.removeEventListener("mousedown", onDocumentMouseDown, true);
    ownerWindow?.removeEventListener("popstate", onWindowNavigate);
    ownerWindow?.removeEventListener("hashchange", onWindowNavigate);
  };
  const finishClose = (focusOpener: boolean): void => {
    disposeActivePage();
    navigationState.reset();
    activePageId = navigationState.activePageId;
    const focusTarget = focusOpener ? opener : null;
    opener = null;
    const closeGeneration = ++lifecycleGeneration;
    const restoreFocus = (): void => {
      if (
        !disposed &&
        closeGeneration === lifecycleGeneration &&
        surface.hidden &&
        focusTarget?.isConnected
      ) {
        focusTarget.focus();
      }
    };
    ownerDocument.defaultView?.setTimeout(restoreFocus, 0);
  };
  const onNavigationClick = (event: MouseEvent): void => {
    const target =
      event.target instanceof Element
        ? event.target.closest<HTMLButtonElement>("button[data-page-id]")
        : null;
    const pageId = target?.dataset.pageId;
    if (!pageId || pageId === activePageId || !resolvePage(pageId)) return;
    activatePage(pageId);
    target.focus();
  };
  const hide = (restoreFocus: boolean): void => {
    if (disposed || surface.hidden) return;
    surface.hidden = true;
    sawPointerDown = false;
    suppressBackdropClick = false;
    detachModalListeners();
    finishClose(restoreFocus);
    onOpenChange?.(false);
  };
  const onWindowNavigate = (): void => {
    hide(false);
  };
  const onDocumentPointerDown = (event: Event): void => {
    sawPointerDown = true;
    suppressBackdropClick = !isBackdropTarget(event) || hasOpenNestedOverlay();
  };
  const onDocumentMouseDown = (event: MouseEvent): void => {
    if (sawPointerDown) {
      sawPointerDown = false;
      return;
    }
    suppressBackdropClick = !isBackdropTarget(event) || hasOpenNestedOverlay();
  };
  const onSurfaceClick = (event: MouseEvent): void => {
    const suppressed = suppressBackdropClick;
    sawPointerDown = false;
    suppressBackdropClick = false;
    if (suppressed || event.target !== surface || hasOpenNestedOverlay()) return;
    hide(true);
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.key === "Tab") {
      if (hasOpenNestedOverlay()) return;
      trapSettingsModalFocus(frame, shadow, event);
      return;
    }
    if (event.key !== "Escape") return;
    // A page-owned modal/menu (including React overlays inside nested ShadowRoots) closes first.
    if (hasOpenNestedOverlay()) return;
    event.preventDefault();
    hide(true);
  };
  const onCloseClick = (): void => api.close();
  navigation.addEventListener("click", onNavigationClick);
  closeButton.addEventListener("click", onCloseClick);
  surface.addEventListener("click", onSurfaceClick);

  const api: RendererSettingsShell = {
    root,
    surface,
    registry: resolvedRegistry,
    supported,
    get activePageId() {
      return activePageId;
    },
    get open() {
      return !surface.hidden;
    },
    openSettings(nextOpener, pageId = resolvedRegistry.defaultPageId) {
      if (disposed || !supported) return false;
      renderNavigation();
      const targetPageId = resolveTargetPageId(pageId);
      if (!targetPageId) return false;
      lifecycleGeneration += 1;
      const wasHidden = surface.hidden;
      if (wasHidden) {
        const activeElement =
          ownerDocument.activeElement instanceof HTMLElement ? ownerDocument.activeElement : null;
        opener = nextOpener?.isConnected
          ? nextOpener
          : activeElement && !root.contains(activeElement)
            ? activeElement
            : null;
        sawPointerDown = false;
        suppressBackdropClick = false;
        ownerDocument.addEventListener("keydown", onKeyDown, true);
        ownerDocument.addEventListener("pointerdown", onDocumentPointerDown, true);
        ownerDocument.addEventListener("mousedown", onDocumentMouseDown, true);
        ownerWindow?.addEventListener("popstate", onWindowNavigate);
        ownerWindow?.addEventListener("hashchange", onWindowNavigate);
      } else if (nextOpener?.isConnected) {
        opener = nextOpener;
      }
      activatePage(targetPageId);
      if (wasHidden) {
        surface.hidden = false;
        onOpenChange?.(true);
      }
      if (pageId === "sponsor" && targetPageId === "about") {
        pageContent
          .querySelector<HTMLElement>("[data-about-sponsor-section]")
          ?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      }
      navStripControl.update();
      queueMicrotask(() => {
        navStripControl.update();
        navStripControl.ensureElementVisible(navigationButtons.get(activePageId) ?? null);
        focusActiveNavigation();
      });
      return true;
    },
    navigateToPage,
    close() {
      hide(true);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      opener = null;
      sawPointerDown = false;
      suppressBackdropClick = false;
      unsubscribePluginPages?.();
      navStripControl.dispose();
      navigation.removeEventListener("click", onNavigationClick);
      closeButton.removeEventListener("click", onCloseClick);
      surface.removeEventListener("click", onSurfaceClick);
      detachModalListeners();
      disposeActivePage();
      root.remove();
    },
  };
  return api;
}

export function installRendererSettingsShell(
  definitions?: readonly RendererSettingsPageDefinition[],
  messages: RendererSettingsMessages = DEFAULT_RENDERER_SETTINGS_MESSAGES,
  ownerDocument: Document = document,
  options: RendererSettingsShellOptions = {},
): RendererSettingsShell {
  const registry = definitions
    ? createRendererSettingsPageRegistry(definitions)
    : createDefaultRendererSettingsRegistry(messages);
  const ownerWindow = ownerDocument.defaultView ?? window;
  ownerWindow.__codexhostSettingsShellV1?.dispose();
  const shell = mountRendererSettingsShell(registry, ownerDocument, messages, options);
  ownerWindow.__codexhostSettingsShellV1 = shell;
  const dispose = shell.dispose.bind(shell);
  shell.dispose = () => {
    dispose();
    if (ownerWindow.__codexhostSettingsShellV1 === shell) {
      delete ownerWindow.__codexhostSettingsShellV1;
    }
  };
  return shell;
}
