/**
 * Official popupSelect shell: renders one session's PopupSelectController
 * store into the conversation.input.overlay anchor. Unlike the slash menu
 * (combobox — textarea keeps focus), this shell focuses its search input on
 * desktop; phones and tablets require explicit search focus. Typing filters
 * the loaded options locally, Enter and Tab accept the filtered highlight,
 * ↑↓ walk it (wrapping,
 * scrolled into view), and Escape and Shift+Tab dismiss back to the composer.
 * ←→ keep the search input's native caret. Any pointer interaction outside the
 * box dismisses (the click's own target takes focus). Closed state renders
 * null; the overlay slot stays mounted. The card height clamps to the space
 * above the composer.
 */
import {
  IconCheckOutlineRegular,
  MenuGroup,
  MenuSurface,
  observeStickyMenuGroups,
  RiskConfirmation,
  shouldAutoFocusTextInput,
  useAnchoredMaxHeight,
  usePresenceExit,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { Fragment, useEffect, useMemo, useRef } from "react";
import { useSyncExternalStore } from "react";
import clsx from "clsx";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { filterOptions } from "./popup.ts";
import type { SelectOption } from "./contract.ts";
import { groupOptions } from "./option-groups.ts";
import type { PopupSelectController, PopupState } from "./popup.ts";
import css from "./PopupSelectView.module.css";

/** Design cap on the card height (same MenuDropdown family as the slash menu). */
const MAX_HEIGHT = 320;
const POPUP_EXIT_MS = 140;

/** Injected business face of the popupSelect overlay entry. */
export interface PopupSelectInjected {
  /** The session's shell controller (state store + verbs; the view never touches the open-context type). */
  popup: PopupSelectController;
}

/** Full shell props: injected face + the locale seat. */
export type PopupSelectViewProps = PopupSelectInjected & PropsLocale<"command">;

/**
 * Render the popupSelect shell overlay entry.
 * @param props - injected face: the session's shell controller; `t` rides the standard locale seat.
 * @returns the select card while open; null while closed.
 */
export function PopupSelectView({ popup, t }: PopupSelectViewProps) {
  const state = useSyncExternalStore(
    (fn) => popup.state.subscribe(fn),
    () => popup.state.getSnapshot(),
  );
  const cardOpen = state.open && state.confirming === null;
  // Unmount the list card immediately when handing off to RiskConfirmation so
  // the modal never overlaps an exiting popover.
  const { mounted: cardMounted, leaving: cardLeaving } = usePresenceExit(
    cardOpen,
    state.confirming !== null ? 0 : POPUP_EXIT_MS,
  );
  const lastOpenStateRef = useRef<PopupState | null>(null);
  const lastMaxHeightRef = useRef<number | undefined>(undefined);
  if (cardOpen) lastOpenStateRef.current = state;
  const viewState =
    cardLeaving && lastOpenStateRef.current !== null ? lastOpenStateRef.current : state;

  const cardRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const rows = useMemo(
    () => filterOptions(viewState.options, viewState.search, viewState.searchMode),
    [viewState.options, viewState.search, viewState.searchMode],
  );
  const groups = useMemo(() => groupOptions(rows), [rows]);
  useEffect(() => {
    if (!cardOpen) return;
    const viewport = viewportRef.current;
    if (viewport === null) return;
    return observeStickyMenuGroups(viewport);
  }, [cardOpen, state.status, groups]);
  // The card is bottom-anchored above the composer; clamp the design cap to
  // the space above it, re-measured on every store update.
  const maxHeight = useAnchoredMaxHeight(cardRef, MAX_HEIGHT, state);
  if (cardOpen && maxHeight !== undefined) lastMaxHeightRef.current = maxHeight;
  const effectiveMaxHeight = cardLeaving ? lastMaxHeightRef.current : maxHeight;
  const active = cardOpen ? state.active : null;

  useEffect(() => {
    if (cardMounted) return;
    lastOpenStateRef.current = null;
    lastMaxHeightRef.current = undefined;
  }, [cardMounted]);

  // The search input keeps focus while arrows move a virtual highlight, so
  // the browser never scrolls the active row into view — do it here.
  useEffect(() => {
    if (active === null) return;
    cardRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, rows, state.confirming]);

  // Any outside pointer interaction dismisses —
  // capture phase so a click landing anywhere else (textarea included)
  // closes the shell before its own handlers run; that click's target then
  // takes focus naturally, so no focusComposer here.
  useEffect(() => {
    if (!cardOpen) return;
    const onPointerDown = (ev: PointerEvent): void => {
      if (
        cardRef.current !== null &&
        ev.target instanceof Node &&
        cardRef.current.contains(ev.target)
      )
        return;
      popup.dismiss();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [cardOpen, popup]);

  // Focus the search input after it mounts (separate effect so the ref is populated).
  useEffect(() => {
    if (!cardOpen) return;
    if (!shouldAutoFocusTextInput()) return;
    searchRef.current?.focus();
  }, [cardOpen]);

  const confirmation = state.open ? state.confirming?.confirmation : undefined;
  if (!cardMounted && confirmation === undefined) return null;

  const emptyLabel =
    viewState.searchLabels === null
      ? t("status.empty")
      : viewState.options.length === 0
        ? viewState.searchLabels.empty
        : viewState.searchLabels.noResults;

  const onKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!cardOpen) return;
    // ArrowLeft/ArrowRight fall through on purpose: the search input keeps
    // its native caret movement.
    switch (ev.key) {
      case "ArrowDown":
        ev.preventDefault();
        popup.move(1);
        return;
      case "ArrowUp":
        ev.preventDefault();
        popup.move(-1);
        return;
      case "Enter":
        ev.preventDefault();
        void popup.select(state.active);
        return;
      // Tab settles like Enter and Shift+Tab dismisses like Escape, so the
      // card's keys mean what they mean in the composer. Both must be consumed:
      // the shell HOLDS focus, and native traversal would leave an open card
      // whose search input lost focus.
      case "Tab":
        // With nothing to settle — still loading, failed, or filtered empty —
        // the keystroke stays the browser's, which is how the error strip's
        // retry button remains reachable.
        if (!ev.shiftKey && (state.status !== "ready" || rows.length === 0)) return;
        ev.preventDefault();
        if (ev.shiftKey) popup.dismiss({ focusComposer: true });
        else void popup.select(state.active);
        return;
      case "Escape":
        ev.preventDefault();
        popup.dismiss({ focusComposer: true });
        return;
      default:
    }
  };

  const renderOption = (option: SelectOption, index: number) => (
    <div
      key={option.id}
      role="option"
      aria-selected={index === viewState.active}
      aria-label={option.badge === undefined ? undefined : `${option.label} ${option.badge}`}
      className={clsx(css.row, index === viewState.active && css.rowActive)}
      onClick={() => {
        if (!cardOpen) return;
        void popup.select(index);
      }}
      onMouseEnter={() => {
        if (!cardOpen) return;
        popup.highlight(index);
      }}
    >
      <span className={css.label}>
        <span className={css.labelText}>{option.label}</span>
        {option.badge !== undefined && <sup className={css.badge}>{option.badge}</sup>}
      </span>
      {option.detail !== undefined && <span className={css.detail}>{option.detail}</span>}
      {option.active === true && (
        <span className={css.check}>
          <IconCheckOutlineRegular />
        </span>
      )}
    </div>
  );
  let optionIndex = 0;
  return (
    <>
      {cardMounted && (
        <MenuSurface
          ref={cardRef}
          className={css.card}
          animateSide="top"
          animateAlign="start"
          leaving={cardLeaving}
          style={{ maxHeight: effectiveMaxHeight }}
          aria-label={t("overlay.aria", { command: String(viewState.command) })}
          onKeyDown={onKeyDown}
        >
          <input
            ref={searchRef}
            className={css.search}
            type="text"
            placeholder={viewState.searchLabels?.placeholder ?? t("search.placeholder")}
            aria-label={t("search.aria")}
            value={viewState.search}
            readOnly={viewState.submitting || cardLeaving}
            onChange={(ev) => {
              if (!cardOpen) return;
              popup.setSearch(ev.currentTarget.value);
            }}
          />
          {viewState.error !== null && (
            <div className={css.error} role="alert">
              <span className={css.errorText}>{viewState.error}</span>
              {viewState.status === "failed" && (
                <button
                  type="button"
                  className={css.retry}
                  onClick={() => {
                    if (!cardOpen) return;
                    popup.retry();
                  }}
                >
                  {t("retry")}
                </button>
              )}
            </div>
          )}
          {viewState.status === "pending" && (
            <div className={css.status}>{t("status.loading")}</div>
          )}
          {viewState.submitting && <div className={css.status}>{t("status.applying")}</div>}
          {viewState.status === "ready" && rows.length === 0 && (
            <div className={css.status}>{emptyLabel}</div>
          )}
          {viewState.status === "ready" && (
            <div
              ref={viewportRef}
              role="listbox"
              aria-label={t("listbox.aria", { command: String(viewState.command) })}
              className={css.viewport}
            >
              {groups.map(({ group, rows: groupRows }) =>
                group === undefined ? (
                  <Fragment key="ungrouped">
                    {groupRows.map((option) => renderOption(option, optionIndex++))}
                  </Fragment>
                ) : (
                  <MenuGroup key={`group:${group.name}`} label={group.label}>
                    {groupRows.map((option) => renderOption(option, optionIndex++))}
                  </MenuGroup>
                ),
              )}
            </div>
          )}
        </MenuSurface>
      )}
      {confirmation !== undefined && (
        <RiskConfirmation
          open
          title={confirmation.title}
          description={confirmation.description}
          acknowledgeLabel={confirmation.acknowledgeLabel}
          cancelLabel={confirmation.cancelLabel}
          closeLabel={t("close")}
          confirmLabel={confirmation.confirmLabel}
          acknowledged={state.acknowledged}
          onAcknowledgedChange={(value) => {
            popup.acknowledge(value);
          }}
          onCancel={() => {
            popup.cancelConfirmation();
          }}
          onConfirm={() => {
            void popup.confirm();
          }}
        />
      )}
    </>
  );
}
