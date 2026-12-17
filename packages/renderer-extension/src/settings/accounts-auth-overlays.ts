import type {
  HarnessAuthAccount,
  HarnessAuthStatus,
  HarnessId,
  HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";

import { createRendererAgentIcon } from "../renderer-agent-icon.js";
import { accountDisplayText } from "./account-privacy.js";
import {
  isHarnessAuthLoginPending,
  mountHarnessAuthPanel,
  resolveCachedQuotaSummary,
  type HarnessAuthPanelHandle,
  type RendererHarnessAuthClient,
} from "./harness-auth.js";
import type { HarnessAuthMessages } from "./harness-auth-messages.js";
import { createRendererSettingsIcon } from "./icons.js";

export interface AccountsPopoverHandle {
  close(): void;
  readonly element: HTMLElement;
}

export interface AccountsAuthPickerCandidate {
  readonly id: HarnessId;
  readonly name: string;
  readonly plugin?: HarnessPluginDescriptor;
  readonly status: HarnessAuthStatus;
}

function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function showTopLayer(el: HTMLElement): void {
  const popoverEl = el as HTMLElement & { showPopover?: () => void };
  if (typeof popoverEl.showPopover === "function") {
    try {
      if (typeof el.matches !== "function" || !el.matches(":popover-open")) {
        popoverEl.showPopover();
      }
    } catch {
      // Fallback to fixed positioning when top-layer popover API is unavailable.
    }
  }
}

function hideTopLayer(el: HTMLElement): void {
  const popoverEl = el as HTMLElement & { hidePopover?: () => void };
  if (typeof popoverEl.hidePopover === "function") {
    try {
      if (el.isConnected && (typeof el.matches !== "function" || el.matches(":popover-open"))) {
        popoverEl.hidePopover();
      }
    } catch {
      // Ignore already-closed popover.
    }
  }
}

function positionPopover(
  panel: HTMLElement,
  anchor: HTMLElement,
  align: "start" | "end",
  gap = 6,
): void {
  if (typeof anchor.getBoundingClientRect !== "function") return;
  const rect = anchor.getBoundingClientRect();
  const win = panel.ownerDocument.defaultView;
  const vw = win?.innerWidth ?? 1024;
  const vh = win?.innerHeight ?? 768;
  const pad = 10;
  const w = panel.offsetWidth || 240;
  const h = panel.offsetHeight || 160;

  const roomBelow = vh - rect.bottom - gap - pad;
  const roomAbove = rect.top - gap - pad;
  const side: "bottom" | "top" = roomBelow < h && roomAbove > roomBelow ? "top" : "bottom";
  const availableHeight = Math.max(140, side === "bottom" ? roomBelow : roomAbove);
  const clampedHeight = Math.min(h, availableHeight);

  const top =
    side === "bottom"
      ? Math.min(rect.bottom + gap, vh - pad - clampedHeight)
      : Math.max(pad, rect.top - gap - clampedHeight);

  let left = align === "end" ? rect.right - w : rect.left;
  if (left + w > vw - pad) left = vw - pad - w;
  if (left < pad) left = pad;

  panel.style.top = `${Math.round(top)}px`;
  panel.style.left = `${Math.round(left)}px`;
  panel.style.maxHeight = `${Math.round(availableHeight)}px`;
  panel.dataset.side = side;
}

/**
 * Floating top-layer popover modeled on affectUI Dropdown Menu:
 * hairline elevation, viewport flip, outside-click & Escape dismiss, and focus restoration.
 */
export function openAccountsPopover(options: {
  readonly root: HTMLElement;
  readonly anchor: HTMLElement;
  readonly signal: AbortSignal;
  readonly align?: "start" | "end";
  readonly ariaLabel: string;
  readonly minWidth?: number;
  readonly maxWidth?: number;
  readonly onClose?: () => void;
  readonly render: (body: HTMLElement, close: () => void) => void;
}): AccountsPopoverHandle {
  const { root, anchor, signal, align = "end" } = options;
  const document = root.ownerDocument;
  const panel = document.createElement("div");
  panel.className = "accounts-popover";
  panel.setAttribute("role", "menu");
  panel.setAttribute("aria-label", options.ariaLabel);
  panel.setAttribute("popover", "manual");
  panel.tabIndex = -1;
  if (options.minWidth) panel.style.minWidth = `${options.minWidth}px`;
  if (options.maxWidth) panel.style.maxWidth = `${options.maxWidth}px`;

  let closed = false;
  const close = (restoreFocus = false): void => {
    if (closed) return;
    closed = true;
    anchor.setAttribute("aria-expanded", "false");
    delete anchor.dataset.open;
    hideTopLayer(panel);
    panel.remove();
    cleanupListeners();
    options.onClose?.();
    if (restoreFocus && anchor.isConnected) {
      anchor.focus?.({ preventScroll: true });
    }
  };

  const onPointerDown = (event: Event): void => {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    const target = event.target as Node | null;
    if (
      (target && (panel.contains(target) || anchor.contains(target))) ||
      path.includes(panel) ||
      path.includes(anchor)
    ) {
      return;
    }
    close(false);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      const items = [
        ...panel.querySelectorAll<HTMLElement>('[data-popover-item="true"]:not(:disabled)'),
      ];
      if (items.length === 0) return;
      event.preventDefault();
      const rootNode = panel.getRootNode() as Document | ShadowRoot;
      const currentIndex = items.indexOf(rootNode.activeElement as HTMLElement);
      let nextIndex = 0;
      if (event.key === "ArrowDown")
        nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
      else if (event.key === "ArrowUp")
        nextIndex = currentIndex <= 0 ? items.length - 1 : currentIndex - 1;
      else if (event.key === "End") nextIndex = items.length - 1;
      items[nextIndex]?.focus({ preventScroll: true });
    }
  };

  const onResizeOrScroll = (): void => {
    if (!closed) positionPopover(panel, anchor, align);
  };

  const win = document.defaultView;
  const cleanupListeners = (): void => {
    if (typeof document.removeEventListener === "function") {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    }
    win?.removeEventListener("resize", onResizeOrScroll);
    win?.removeEventListener("scroll", onResizeOrScroll, true);
    signal.removeEventListener("abort", onAbort);
  };
  const onAbort = (): void => close(false);

  options.render(panel, () => close(true));
  root.append(panel);
  anchor.setAttribute("aria-expanded", "true");
  anchor.dataset.open = "true";
  showTopLayer(panel);
  positionPopover(panel, anchor, align);

  if (typeof document.addEventListener === "function") {
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
  }
  win?.addEventListener("resize", onResizeOrScroll);
  win?.addEventListener("scroll", onResizeOrScroll, true);
  signal.addEventListener("abort", onAbort, { once: true });

  return {
    element: panel,
    close: () => close(false),
  };
}

/**
 * In-place account switcher popover (kansho-model-selector + affectui-dropdown-menu):
 * lists slots/accounts with active checkmark, one-click switch, 2-step remove, and "+ Add new account".
 */
export function openAccountSwitcherPopover(options: {
  readonly root: HTMLElement;
  readonly anchor: HTMLElement;
  readonly signal: AbortSignal;
  readonly harnessId: HarnessId;
  readonly harnessName: string;
  readonly status: HarnessAuthStatus;
  readonly hideEmails: boolean;
  readonly busy: boolean;
  readonly messages: HarnessAuthMessages;
  readonly onSwitchAccount: (accountId: string) => void;
  readonly onRemoveAccount: (accountId: string) => void;
  readonly onAddAccount: () => void;
  readonly onClose?: () => void;
}): AccountsPopoverHandle {
  const { messages, status, harnessName, hideEmails } = options;
  let confirmRemoveId: string | null = null;

  return openAccountsPopover({
    root: options.root,
    anchor: options.anchor,
    signal: options.signal,
    align: "end",
    ariaLabel: messages.switcherHeading.replace("{harness}", harnessName),
    minWidth: 264,
    maxWidth: 320,
    ...(options.onClose ? { onClose: options.onClose } : {}),
    render(panel, close) {
      const document = panel.ownerDocument;
      panel.dataset.accountsSwitcher = options.harnessId;

      const draw = (): void => {
        panel.replaceChildren();
        const heading = document.createElement("div");
        heading.className = "accounts-popover__title";
        heading.textContent = messages.switcherHeading.replace("{harness}", harnessName);
        panel.append(heading);

        for (const account of status.accounts) {
          panel.append(renderSlotRow(document, account, close, draw));
        }

        const hasRunnableMethod = status.methods.length > 0;
        if (hasRunnableMethod) {
          const sep = document.createElement("div");
          sep.className = "accounts-popover__sep";
          sep.setAttribute("role", "separator");

          const addBtn = document.createElement("button");
          addBtn.type = "button";
          addBtn.className = "accounts-popover__item accounts-popover__item--action";
          addBtn.setAttribute("role", "menuitem");
          addBtn.dataset.popoverItem = "true";
          addBtn.dataset.accountsSwitcherAction = "add-account";
          addBtn.disabled = options.busy;
          const icon = document.createElement("span");
          icon.className = "accounts-popover__icon";
          icon.append(createRendererSettingsIcon("add", 14));
          const label = document.createElement("span");
          label.className = "accounts-popover__label";
          label.textContent = messages.addNewAccount;
          addBtn.append(icon, label);
          addBtn.addEventListener("click", () => {
            close();
            options.onAddAccount();
          });
          panel.append(sep, addBtn);
        }
      };

      const renderSlotRow = (
        doc: Document,
        account: HarnessAuthAccount,
        closeMenu: () => void,
        redraw: () => void,
      ): HTMLElement => {
        const isActive = account.active || account.id === status.activeAccountId;
        const canSwitch =
          status.mode === "single-slot" && !isActive && account.switchable !== false;
        const canRemove =
          (status.mode === "coexistence" || (status.mode === "single-slot" && !isActive)) &&
          account.removable !== false;

        if (confirmRemoveId === account.id) {
          const confirmBar = doc.createElement("div");
          confirmBar.className = "accounts-popover__confirm";
          confirmBar.dataset.accountsSwitcherConfirm = account.id;
          const name = doc.createElement("span");
          name.className = "accounts-popover__confirm-name";
          name.textContent = accountDisplayText(account.email ?? account.label, hideEmails);

          const confirmBtn = doc.createElement("button");
          confirmBtn.type = "button";
          confirmBtn.className = "accounts-popover__confirm-danger";
          confirmBtn.dataset.accountsSwitcherAction = "confirm-remove";
          confirmBtn.textContent = messages.confirmRemove;
          confirmBtn.disabled = options.busy;
          confirmBtn.addEventListener("click", () => {
            closeMenu();
            options.onRemoveAccount(account.id);
          });

          const cancelBtn = doc.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "accounts-popover__confirm-cancel";
          cancelBtn.textContent = messages.cancel;
          cancelBtn.addEventListener("click", () => {
            confirmRemoveId = null;
            redraw();
          });

          confirmBar.append(name, confirmBtn, cancelBtn);
          return confirmBar;
        }

        const wrap = doc.createElement("div");
        wrap.className = "accounts-popover__slot";
        wrap.dataset.accountsSwitcherSlot = account.id;

        const mainBtn = doc.createElement("button");
        mainBtn.type = "button";
        mainBtn.className = "accounts-popover__item accounts-popover__slot-btn";
        mainBtn.setAttribute("role", status.mode === "single-slot" ? "menuitemradio" : "menuitem");
        if (status.mode === "single-slot") mainBtn.setAttribute("aria-checked", String(isActive));
        mainBtn.dataset.popoverItem = "true";
        mainBtn.disabled =
          options.busy || (!canSwitch && !isActive && status.mode === "single-slot");

        const checkSlot = doc.createElement("span");
        checkSlot.className = "accounts-popover__check";
        if (isActive) {
          checkSlot.append(createRendererSettingsIcon("check-mark", 14));
        }

        const copy = doc.createElement("span");
        copy.className = "accounts-popover__copy";
        const primary = doc.createElement("span");
        primary.className = "accounts-popover__primary";
        const shownPrimary = accountDisplayText(account.email ?? account.label, hideEmails);
        primary.textContent = shownPrimary;
        primary.title = shownPrimary;
        copy.append(primary);

        const metaParts: string[] = [];
        if (account.email && account.label && account.label !== account.email) {
          metaParts.push(accountDisplayText(account.label, hideEmails));
        }
        if (account.plan) metaParts.push(account.plan);
        if (account.provider) metaParts.push(account.provider);
        const resolvedQuotaSummary = resolveCachedQuotaSummary(
          account.cachedQuotaSummary,
          messages,
        );
        if (resolvedQuotaSummary) metaParts.push(resolvedQuotaSummary.text);
        if (metaParts.length > 0) {
          const desc = doc.createElement("span");
          desc.className = "accounts-popover__desc";
          desc.textContent = metaParts.join(" · ");
          copy.append(desc);
        }

        mainBtn.append(checkSlot, copy);

        if (isActive && status.mode === "single-slot") {
          const tag = doc.createElement("span");
          tag.className = "accounts-popover__current-tag";
          tag.textContent = messages.currentBadge;
          mainBtn.append(tag);
        }

        mainBtn.addEventListener("click", () => {
          if (canSwitch) {
            closeMenu();
            options.onSwitchAccount(account.id);
          } else {
            closeMenu();
          }
        });

        wrap.append(mainBtn);

        if (canRemove) {
          const removeBtn = doc.createElement("button");
          removeBtn.type = "button";
          removeBtn.className = "accounts-popover__slot-remove";
          removeBtn.dataset.accountsSwitcherAction = "remove";
          removeBtn.title = messages.removeAccount;
          removeBtn.setAttribute("aria-label", `${messages.removeAccount}: ${shownPrimary}`);
          removeBtn.disabled = options.busy;
          removeBtn.append(createRendererSettingsIcon("trash", 13));
          removeBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            confirmRemoveId = account.id;
            redraw();
          });
          wrap.append(removeBtn);
        }

        return wrap;
      };

      draw();
    },
  });
}

/**
 * Quiet "..." overflow menu for an external Harness row (affectui-dropdown-menu):
 * Add new account, Refresh, Sign in again, divider, and red Sign out.
 */
export function openAccountOverflowMenu(options: {
  readonly root: HTMLElement;
  readonly anchor: HTMLElement;
  readonly signal: AbortSignal;
  readonly harnessId: HarnessId;
  readonly harnessName: string;
  readonly status: HarnessAuthStatus;
  readonly busy: boolean;
  readonly messages: HarnessAuthMessages;
  readonly quotaProbePaused?: boolean;
  readonly onToggleQuotaProbe?: () => void;
  readonly onAddAccount: () => void;
  readonly onRefresh: () => void;
  readonly onRelogin: () => void;
  readonly onSignOut: () => void;
  readonly onClose?: () => void;
}): AccountsPopoverHandle {
  const { messages, status } = options;
  return openAccountsPopover({
    root: options.root,
    anchor: options.anchor,
    signal: options.signal,
    align: "end",
    ariaLabel: `${options.harnessName} · ${messages.moreActions}`,
    minWidth: 184,
    maxWidth: 240,
    ...(options.onClose ? { onClose: options.onClose } : {}),
    render(panel, close) {
      const document = panel.ownerDocument;
      panel.dataset.accountsOverflow = options.harnessId;

      const addMenuItem = (item: {
        action: string;
        icon: "add" | "refresh" | "pause" | "play" | "undo" | "trash";
        label: string;
        danger?: boolean;
        onClick: () => void;
      }): void => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "accounts-popover__item";
        btn.setAttribute("role", "menuitem");
        btn.dataset.popoverItem = "true";
        btn.dataset.accountsOverflowAction = item.action;
        if (item.danger) btn.dataset.danger = "true";
        btn.disabled = options.busy;
        const icon = document.createElement("span");
        icon.className = "accounts-popover__icon";
        icon.append(createRendererSettingsIcon(item.icon, 14));
        const text = document.createElement("span");
        text.className = "accounts-popover__label";
        text.textContent = item.label;
        btn.append(icon, text);
        btn.addEventListener("click", () => {
          close();
          item.onClick();
        });
        panel.append(btn);
      };

      const hasMethods = status.methods.length > 0;
      if (hasMethods) {
        addMenuItem({
          action: "add-account",
          icon: "add",
          label: messages.addNewAccount,
          onClick: options.onAddAccount,
        });
      }
      addMenuItem({
        action: "refresh",
        icon: "refresh",
        label: messages.refresh,
        onClick: options.onRefresh,
      });
      if (options.onToggleQuotaProbe) {
        addMenuItem({
          action: "toggle-quota-probe",
          icon: options.quotaProbePaused ? "play" : "pause",
          label: options.quotaProbePaused ? messages.resumeQuotaProbe : messages.pauseQuotaProbe,
          onClick: options.onToggleQuotaProbe,
        });
      }
      if (hasMethods && status.mode === "single-slot") {
        addMenuItem({
          action: "relogin",
          icon: "undo",
          label: messages.reloginAction,
          onClick: options.onRelogin,
        });
      }

      const activeAccount = status.accounts.find(
        (account) => account.active || account.id === status.activeAccountId,
      );
      const canSignOutSingleSlot =
        status.mode === "single-slot" &&
        (!activeAccount || activeAccount.removable !== false) &&
        (options.harnessId !== "codex" || Boolean(status.activeAccountId));
      const canSignOut =
        status.authenticated &&
        (canSignOutSingleSlot ||
          (status.mode === "coexistence" &&
            status.accounts.length === 1 &&
            status.accounts[0]?.removable !== false));

      if (canSignOut) {
        const sep = document.createElement("div");
        sep.className = "accounts-popover__sep";
        sep.setAttribute("role", "separator");
        panel.append(sep);

        addMenuItem({
          action: "sign-out",
          icon: "trash",
          label: messages.signOut,
          danger: true,
          onClick: options.onSignOut,
        });
      }
    },
  });
}

function methodHintLabel(status: HarnessAuthStatus, messages: HarnessAuthMessages): string | null {
  const first = status.methods[0];
  if (!first) return null;
  if (first.primitive === "browser-oauth") return messages.methodHintOAuth;
  if (first.primitive === "device-code") return messages.methodHintDeviceCode;
  if (first.primitive === "qr-image") return messages.methodHintQr;
  if (first.primitive === "secret-form") return messages.methodHintSecret;
  return null;
}

export interface AddAccountDialogHandle {
  close(): void;
  updateCandidates(candidates: readonly AccountsAuthPickerCandidate[]): void;
}

/**
 * Single-column Command-palette style Add Account & Sign-in dialog (coss-ui-command):
 * Step 1: search + grouped single-column list of installed auth-capable Agents (zero 2-col orphan cells).
 * Step 2: embedded 5-primitive sign-in flow sharing Document-owned auth cache.
 */
export function openAddAccountDialog(options: {
  readonly root: HTMLElement;
  readonly signal: AbortSignal;
  readonly getClient: () => RendererHarnessAuthClient | null;
  readonly candidates: readonly AccountsAuthPickerCandidate[];
  readonly hideEmails: boolean;
  readonly messages: HarnessAuthMessages;
  readonly initialTarget?: {
    readonly candidate: AccountsAuthPickerCandidate;
    readonly mode: "add" | "relogin" | "continue";
  };
  readonly onAuthChanged: (
    harnessId: HarnessId,
    status: HarnessAuthStatus,
    context?: { readonly authMode: "add" | "relogin" | "continue"; readonly addAsNewSlot: boolean },
  ) => void;
  readonly onClose?: () => void;
}): AddAccountDialogHandle {
  const { root, signal, messages } = options;
  const document = root.ownerDocument;

  const dialog = document.createElement("dialog");
  dialog.className = "accounts-cmd-dialog";
  dialog.dataset.accountsAddDialog = "true";
  dialog.setAttribute("aria-label", messages.pickerTitle);

  let currentCandidates: readonly AccountsAuthPickerCandidate[] = options.candidates;
  let rerenderPickerList: (() => void) | null = null;
  let activePanel: HarnessAuthPanelHandle | null = null;
  let activePanelController: AbortController | null = null;
  let selectedCandidate: AccountsAuthPickerCandidate | null =
    options.initialTarget?.candidate ?? null;
  let authMode: "add" | "relogin" | "continue" = options.initialTarget?.mode ?? "add";
  const allowBackToPicker = !options.initialTarget;
  let query = "";
  let highlightedIndex = 0;
  let closed = false;

  const disposePanel = (): void => {
    activePanel?.dispose();
    activePanel = null;
    activePanelController?.abort();
    activePanelController = null;
  };

  const onEscapeKeyDown = (event: KeyboardEvent): void => {
    if (closed || event.key !== "Escape" || isImeComposing(event) || event.defaultPrevented) {
      return;
    }
    event.preventDefault();
    event.stopPropagation?.();
    close();
  };

  const onAbort = (): void => close();

  const cleanupListeners = (): void => {
    if (typeof document.removeEventListener === "function") {
      document.removeEventListener("keydown", onEscapeKeyDown, true);
    }
    signal.removeEventListener("abort", onAbort);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    rerenderPickerList = null;
    cleanupListeners();
    disposePanel();
    if (dialog.open) dialog.close();
    dialog.remove();
    options.onClose?.();
  };

  const filteredCandidates = (): {
    pinned: AccountsAuthPickerCandidate[];
    available: AccountsAuthPickerCandidate[];
    signedIn: AccountsAuthPickerCandidate[];
    flat: AccountsAuthPickerCandidate[];
  } => {
    const q = query.trim().toLocaleLowerCase();
    const matched = currentCandidates.filter((c) => {
      if (!q) return true;
      const hint = methodHintLabel(c.status, messages) ?? "";
      return `${c.name} ${c.id} ${hint}`.toLocaleLowerCase().includes(q);
    });
    const codexCandidate = matched.find((c) => c.id === "codex");
    const externalMatched = matched.filter((c) => c.id !== "codex");
    const externalAvailable = externalMatched.filter(
      (c) => !c.status.authenticated || c.status.accounts.length === 0,
    );
    const externalSignedIn = externalMatched.filter(
      (c) => c.status.authenticated && c.status.accounts.length > 0,
    );

    if (!codexCandidate) {
      return {
        pinned: [],
        available: externalAvailable,
        signedIn: externalSignedIn,
        flat: [...externalAvailable, ...externalSignedIn],
      };
    }

    const codexSignedIn =
      codexCandidate.status.authenticated && codexCandidate.status.accounts.length > 0;
    if (codexSignedIn && externalAvailable.length > 0) {
      return {
        pinned: [codexCandidate],
        available: externalAvailable,
        signedIn: externalSignedIn,
        flat: [codexCandidate, ...externalAvailable, ...externalSignedIn],
      };
    }

    const available = codexSignedIn ? externalAvailable : [codexCandidate, ...externalAvailable];
    const signedIn = codexSignedIn ? [codexCandidate, ...externalSignedIn] : externalSignedIn;
    return {
      pinned: [],
      available,
      signedIn,
      flat: [...available, ...signedIn],
    };
  };

  const enterAuthStep = (
    candidate: AccountsAuthPickerCandidate,
    mode: "add" | "relogin" | "continue",
  ): void => {
    selectedCandidate = candidate;
    authMode = mode;
    render();
  };

  const renderPicker = (): void => {
    disposePanel();
    dialog.replaceChildren();
    dialog.dataset.accountsDialogStep = "picker";

    const searchRow = document.createElement("div");
    searchRow.className = "accounts-cmd__search";

    const searchIcon = createRendererSettingsIcon("search", 15);
    searchIcon.classList.add("accounts-cmd__search-icon");

    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "accounts-cmd__input";
    searchInput.autocomplete = "off";
    searchInput.spellcheck = false;
    searchInput.value = query;
    searchInput.placeholder = messages.pickerSearchPlaceholder;
    searchInput.setAttribute("aria-label", messages.pickerSearchPlaceholder);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "accounts-cmd__close";
    closeBtn.title = messages.close;
    closeBtn.setAttribute("aria-label", messages.close);
    closeBtn.append(createRendererSettingsIcon("close", 15));
    closeBtn.addEventListener("click", () => close());

    searchRow.append(searchIcon, searchInput, closeBtn);

    const listEl = document.createElement("div");
    listEl.className = "accounts-cmd__list";
    listEl.setAttribute("role", "listbox");
    listEl.setAttribute("aria-label", messages.pickerTitle);

    const footer = document.createElement("div");
    footer.className = "accounts-cmd__footer";
    footer.textContent = messages.pickerFooterHint;

    const renderList = (): void => {
      listEl.replaceChildren();
      const { pinned, available, signedIn, flat } = filteredCandidates();
      if (flat.length === 0) {
        const empty = document.createElement("div");
        empty.className = "accounts-cmd__empty";
        empty.textContent =
          currentCandidates.length === 0 ? messages.pickerNoCandidates : messages.pickerEmpty;
        listEl.append(empty);
        return;
      }
      if (highlightedIndex >= flat.length) highlightedIndex = flat.length - 1;
      if (highlightedIndex < 0) highlightedIndex = 0;

      const showGroups = available.length > 0 && (signedIn.length > 0 || pinned.length > 0);
      let flatCursor = 0;

      const appendGroup = (
        headingText: string | null,
        items: readonly AccountsAuthPickerCandidate[],
      ): void => {
        if (items.length === 0) return;
        if (headingText) {
          const groupLabel = document.createElement("div");
          groupLabel.className = "accounts-cmd__group-label";
          groupLabel.textContent = headingText;
          listEl.append(groupLabel);
        }
        for (const candidate of items) {
          const idx = flatCursor++;
          const row = document.createElement("button");
          row.type = "button";
          row.className = "accounts-cmd__item";
          row.setAttribute("role", "option");
          row.setAttribute("aria-selected", String(idx === highlightedIndex));
          row.dataset.accountsPickerHarness = candidate.id;
          if (idx === highlightedIndex) row.dataset.active = "true";

          const iconWrap = document.createElement("span");
          iconWrap.className = "accounts-cmd__item-icon";
          iconWrap.setAttribute("aria-hidden", "true");
          iconWrap.append(createRendererAgentIcon(candidate.id, 18, document, candidate.plugin));

          const nameWrap = document.createElement("span");
          nameWrap.className = "accounts-cmd__item-copy";
          const name = document.createElement("span");
          name.className = "accounts-cmd__item-name";
          name.textContent = candidate.name;
          nameWrap.append(name);

          const hint = methodHintLabel(candidate.status, messages);
          if (hint) {
            const hintEl = document.createElement("span");
            hintEl.className = "accounts-cmd__item-hint";
            hintEl.textContent = hint;
            nameWrap.append(hintEl);
          }

          const trailing = document.createElement("span");
          trailing.className = "accounts-cmd__item-trailing";
          if (isHarnessAuthLoginPending(candidate.status.activeLogin)) {
            const badge = document.createElement("span");
            badge.className = "accounts-cmd__badge accounts-cmd__badge--active";
            badge.textContent = messages.statusWaiting;
            trailing.append(badge);
          } else if (candidate.status.authenticated && candidate.status.accounts.length > 0) {
            const badge = document.createElement("span");
            badge.className = "accounts-cmd__badge";
            badge.textContent = messages.pickerSignedInBadge.replace(
              "{count}",
              String(candidate.status.accounts.length),
            );
            trailing.append(badge);
          }
          const chevron = createRendererSettingsIcon("chevron-right", 13);
          chevron.classList.add("accounts-cmd__item-chevron");
          trailing.append(chevron);

          row.append(iconWrap, nameWrap, trailing);
          row.addEventListener("pointerenter", () => {
            if (highlightedIndex === idx) return;
            highlightedIndex = idx;
            for (const el of listEl.querySelectorAll<HTMLElement>(".accounts-cmd__item")) {
              const active = el === row;
              el.setAttribute("aria-selected", String(active));
              if (active) el.dataset.active = "true";
              else delete el.dataset.active;
            }
          });
          row.addEventListener("click", () => {
            enterAuthStep(
              candidate,
              isHarnessAuthLoginPending(candidate.status.activeLogin) ? "continue" : "add",
            );
          });
          listEl.append(row);
        }
      };

      if (pinned.length > 0) {
        appendGroup(null, pinned);
        const sep = document.createElement("div");
        sep.className = "accounts-cmd__sep";
        listEl.append(sep);
      }
      appendGroup(showGroups ? messages.pickerGroupAvailable : null, available);
      if (showGroups && signedIn.length > 0) {
        const sep = document.createElement("div");
        sep.className = "accounts-cmd__sep";
        listEl.append(sep);
      }
      appendGroup(showGroups ? messages.pickerGroupSignedIn : null, signedIn);
    };

    searchInput.addEventListener("input", () => {
      query = searchInput.value;
      highlightedIndex = 0;
      renderList();
    });

    searchInput.addEventListener("keydown", (event) => {
      if (isImeComposing(event)) return;
      const { flat } = filteredCandidates();
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (flat.length > 0) {
          highlightedIndex = (highlightedIndex + 1) % flat.length;
          renderList();
        }
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        if (flat.length > 0) {
          highlightedIndex = (highlightedIndex - 1 + flat.length) % flat.length;
          renderList();
        }
      } else if (event.key === "Enter") {
        const chosen = flat[highlightedIndex];
        if (chosen) {
          event.preventDefault();
          enterAuthStep(
            chosen,
            isHarnessAuthLoginPending(chosen.status.activeLogin) ? "continue" : "add",
          );
        }
      }
    });

    rerenderPickerList = renderList;
    renderList();
    dialog.append(searchRow, listEl, footer);
    searchInput.focus?.();
  };

  const renderAuthStep = (candidate: AccountsAuthPickerCandidate): void => {
    rerenderPickerList = null;
    disposePanel();
    dialog.replaceChildren();
    dialog.dataset.accountsDialogStep = "auth";

    const header = document.createElement("div");
    header.className = "accounts-cmd__auth-header";

    const left = document.createElement("div");
    left.className = "accounts-cmd__auth-title";

    if (allowBackToPicker) {
      const backBtn = document.createElement("button");
      backBtn.type = "button";
      backBtn.className = "accounts-cmd__back";
      backBtn.title = messages.back;
      backBtn.setAttribute("aria-label", messages.back);
      backBtn.append(createRendererSettingsIcon("chevron-left", 15));
      backBtn.addEventListener("click", () => {
        selectedCandidate = null;
        render();
      });
      left.append(backBtn);
    }

    const icon = createRendererAgentIcon(candidate.id, 18, document, candidate.plugin);
    const titleGroup = document.createElement("div");
    titleGroup.className = "accounts-cmd__auth-heading";
    const nameEl = document.createElement("strong");
    nameEl.textContent = candidate.name;
    const subEl = document.createElement("span");
    subEl.textContent =
      authMode === "relogin"
        ? messages.reloginAction
        : candidate.status.authenticated && candidate.status.accounts.length > 0
          ? messages.addNewAccount
          : messages.signIn;
    titleGroup.append(nameEl, subEl);
    left.append(icon, titleGroup);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "accounts-cmd__close";
    closeBtn.title = messages.close;
    closeBtn.setAttribute("aria-label", messages.close);
    closeBtn.append(createRendererSettingsIcon("close", 15));
    closeBtn.addEventListener("click", () => close());

    header.append(left, closeBtn);

    const body = document.createElement("div");
    body.className = "accounts-cmd__auth-body";

    const addAsNewSlot =
      authMode === "add" &&
      candidate.status.mode === "single-slot" &&
      (candidate.id === "codex"
        ? candidate.status.authenticated
        : candidate.status.accounts.length > 0);

    activePanelController = new AbortController();
    activePanel = mountHarnessAuthPanel(
      body,
      activePanelController.signal,
      options.getClient,
      messages,
      {
        hostId: "local",
        harnessId: candidate.id,
        harnessName: candidate.name,
        ...(candidate.plugin ? { plugin: candidate.plugin } : {}),
        embedded: true,
        hideAccountsList: true,
        initialAddingAccount: authMode !== "continue",
        initialAddAsNewSlot: addAsNewSlot,
        hideEmails: options.hideEmails,
        onAuthChanged: (next) => {
          options.onAuthChanged(candidate.id, next, { authMode, addAsNewSlot });
        },
        onLoginSuccess: () => {
          close();
        },
        onClose: () => {
          if (allowBackToPicker) {
            selectedCandidate = null;
            render();
          } else {
            close();
          }
        },
      },
    );
    body.append(activePanel.element);
    dialog.append(header, body);
    void activePanel.refresh();
  };

  const render = (): void => {
    if (selectedCandidate) renderAuthStep(selectedCandidate);
    else renderPicker();
  };

  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });
  dialog.addEventListener("keydown", onEscapeKeyDown);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("close", () => {
    if (!closed) close();
  });
  if (typeof document.addEventListener === "function") {
    document.addEventListener("keydown", onEscapeKeyDown, true);
  }
  signal.addEventListener("abort", onAbort, { once: true });

  const updateCandidates = (nextCandidates: readonly AccountsAuthPickerCandidate[]): void => {
    if (closed) return;
    currentCandidates = nextCandidates;
    if (!selectedCandidate) {
      rerenderPickerList?.();
    }
  };

  root.append(dialog);
  render();
  if (typeof dialog.showModal === "function") dialog.showModal();

  return { close, updateCandidates };
}
