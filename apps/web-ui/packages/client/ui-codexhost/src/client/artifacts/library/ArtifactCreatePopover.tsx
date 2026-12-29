/** Compact anchored creation popover triggered by the top-bar "+ Create" pill button. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Add01Icon,
  ArrowUp02Icon,
  BrowserIcon,
  File02Icon,
  Image01Icon,
  LayoutTemplateIcon,
  PencilEdit02Icon,
  SparklesIcon,
  Table01Icon,
  WorkflowSquare01Icon,
} from "@hugeicons/core-free-icons";
import {
  MenuSurface,
  UiIcon,
  observeComposition,
  useAnchoredPosition,
  useDismissOnOutsidePointer,
  usePortalContainer,
  usePresenceExit,
  type UiIconData,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactCreatePopover.module.css";

const POPOVER_EXIT_MS = 140;

export type ArtifactCreateEntryKind =
  "document" | "whiteboard" | "diagram" | "web" | "data" | "image";

export interface ArtifactCreatePopoverProps {
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly creatingManual?: boolean | undefined;
  readonly templatesDismissed?: boolean | undefined;
  readonly onShowTemplates?: (() => void) | undefined;
  readonly onCreateBlank: (kind: "document" | "diagram", customTitle?: string) => void;
  readonly onCreateDraft: (prompt: string) => void;
  readonly t: ArtifactsTranslate;
}

interface CreateEntryDef {
  readonly kind: ArtifactCreateEntryKind;
  readonly icon: UiIconData;
  readonly label: string;
  readonly hint: string;
  readonly mode: "blank" | "draft";
  readonly blankKind?: "document" | "diagram" | undefined;
  readonly draftPrompt?: string | undefined;
}

export function buildKindDraftPrompt(basePrompt: string, userInput: string): string {
  const trimmed = userInput.trim();
  if (trimmed.length === 0) return basePrompt;
  return `${basePrompt}${trimmed}`;
}

export function ArtifactCreatePopover({
  open: controlledOpen,
  onOpenChange,
  creatingManual = false,
  templatesDismissed = false,
  onShowTemplates,
  onCreateBlank,
  onCreateDraft,
  t,
}: ArtifactCreatePopoverProps): ReactNode {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isOpen = controlledOpen ?? uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === "function" ? next(isOpen) : next;
      if (controlledOpen === undefined) setUncontrolledOpen(resolved);
      onOpenChange?.(resolved);
    },
    [controlledOpen, isOpen, onOpenChange],
  );

  const [draft, setDraft] = useState("");
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const portalContainer = usePortalContainer();
  const presence = usePresenceExit(isOpen, POPOVER_EXIT_MS);

  const position = useAnchoredPosition({
    open: presence.mounted,
    anchorRef,
    panelRef,
    side: "bottom",
    align: "end",
    gap: 8,
    margin: 12,
  });

  useDismissOnOutsidePointer(anchorRef, isOpen, setOpen, panelRef);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent | globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        anchorRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isOpen, setOpen]);

  useEffect(() => {
    if (!presence.mounted) return;
    const input = inputRef.current;
    if (input === null) return;
    const guard = observeComposition(input.ownerDocument);
    compositionRef.current = guard;
    if (isOpen) {
      input.focus();
    }
    return () => {
      guard.dispose();
      if (compositionRef.current === guard) compositionRef.current = null;
    };
  }, [isOpen, presence.mounted]);

  const trimmedDraft = draft.trim();
  const canSubmit = trimmedDraft.length > 0;

  const handleSubmit = useCallback(() => {
    const text = draft.trim();
    if (text.length === 0) return;
    setDraft("");
    setOpen(false);
    onCreateDraft(text);
  }, [draft, onCreateDraft, setOpen]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (
        event.key !== "Enter" ||
        event.shiftKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      // oxlint-disable-next-line typescript/no-deprecated -- IME 229 covers engines without isComposing.
      const fallbackComposing = event.nativeEvent.isComposing || event.keyCode === 229;
      const guarded =
        compositionRef.current !== null
          ? compositionRef.current.guards(event.nativeEvent) || fallbackComposing
          : fallbackComposing;
      if (guarded) return;
      event.preventDefault();
      handleSubmit();
    },
    [handleSubmit],
  );

  const blankEntries = useMemo<readonly CreateEntryDef[]>(
    () => [
      {
        kind: "document",
        icon: File02Icon,
        label: t("library.createDocTitle"),
        hint: t("library.createDocTip"),
        mode: "blank",
        blankKind: "document",
      },
      {
        kind: "whiteboard",
        icon: PencilEdit02Icon,
        label: t("library.createWhiteboardTitle"),
        hint: t("library.createWhiteboardTip"),
        mode: "blank",
        blankKind: "diagram",
      },
    ],
    [t],
  );

  const agentEntries = useMemo<readonly CreateEntryDef[]>(
    () => [
      {
        kind: "diagram",
        icon: WorkflowSquare01Icon,
        label: t("library.createDiagramTitle"),
        hint: t("library.createDiagramTip"),
        mode: "draft",
        draftPrompt: t("library.createDiagramPrompt"),
      },
      {
        kind: "web",
        icon: BrowserIcon,
        label: t("library.createWebTitle"),
        hint: t("library.createWebTip"),
        mode: "draft",
        draftPrompt: t("library.createWebPrompt"),
      },
      {
        kind: "data",
        icon: Table01Icon,
        label: t("library.createDataTitle"),
        hint: t("library.createDataTip"),
        mode: "draft",
        draftPrompt: t("library.createDataPrompt"),
      },
      {
        kind: "image",
        icon: Image01Icon,
        label: t("library.createImageTitle"),
        hint: t("library.createImageTip"),
        mode: "draft",
        draftPrompt: t("library.createImagePrompt"),
      },
    ],
    [t],
  );

  const handleEntryClick = useCallback(
    (entry: CreateEntryDef) => {
      const currentInput = draft.trim();
      if (entry.mode === "blank" && entry.blankKind !== undefined) {
        if (creatingManual) return;
        if (currentInput.length > 0) setDraft("");
        setOpen(false);
        onCreateBlank(entry.blankKind, currentInput.length > 0 ? currentInput : undefined);
        return;
      }
      if (entry.draftPrompt !== undefined) {
        if (currentInput.length > 0) setDraft("");
        setOpen(false);
        onCreateDraft(buildKindDraftPrompt(entry.draftPrompt, currentInput));
      }
    },
    [creatingManual, draft, onCreateBlank, onCreateDraft, setOpen],
  );

  const popoverStyle: CSSProperties =
    position !== null ? position : { visibility: "hidden", left: 0, top: 0 };

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={css.trigger}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        data-artifacts-create-trigger=""
        onClick={() => setOpen((prev) => !prev)}
      >
        <UiIcon icon={Add01Icon} size={15} strokeWidth={2} />
        <span>{t("library.createButton")}</span>
      </button>

      {presence.mounted &&
        createPortal(
          <MenuSurface
            ref={panelRef}
            role="dialog"
            aria-label={t("library.composerAria")}
            material="solid"
            animateSide="bottom"
            animateAlign="end"
            leaving={presence.leaving}
            className={css.popover}
            style={popoverStyle}
            data-artifacts-create-popover=""
          >
            <div className={css.promptWrap}>
              <div className={css.promptBar}>
                <span className={css.leadingIcon} aria-hidden="true">
                  <UiIcon icon={SparklesIcon} size={15} />
                </span>
                <input
                  ref={inputRef}
                  type="text"
                  className={css.promptInput}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder={t("library.createPopoverPlaceholder")}
                  aria-label={t("library.createPopoverPlaceholder")}
                  data-artifacts-composer-input=""
                />
                <button
                  type="button"
                  className={css.submitButton}
                  disabled={!canSubmit}
                  aria-label={t("library.composerSubmit")}
                  data-artifacts-composer-submit=""
                  onClick={handleSubmit}
                >
                  <UiIcon icon={ArrowUp02Icon} size={14} />
                </button>
              </div>
            </div>

            <div className={css.section}>
              <div className={css.sectionLabel}>{t("library.createGroupBlank")}</div>
              <div className={css.actionList}>
                {blankEntries.map((entry) => (
                  <button
                    key={entry.kind}
                    type="button"
                    className={css.actionRow}
                    data-create-kind={entry.kind}
                    disabled={creatingManual}
                    onClick={() => handleEntryClick(entry)}
                  >
                    <span className={css.actionIcon} data-kind={entry.kind} aria-hidden="true">
                      <UiIcon icon={entry.icon} size={15} />
                    </span>
                    <span className={css.actionCopy}>
                      <span className={css.actionTitle}>{entry.label}</span>
                      <span className={css.actionHint}>{entry.hint}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className={css.section}>
              <div className={css.sectionLabel}>{t("library.createGroupAgent")}</div>
              <div className={css.actionList}>
                {agentEntries.map((entry) => (
                  <button
                    key={entry.kind}
                    type="button"
                    className={css.actionRow}
                    data-create-kind={entry.kind}
                    onClick={() => handleEntryClick(entry)}
                  >
                    <span className={css.actionIcon} data-kind={entry.kind} aria-hidden="true">
                      <UiIcon icon={entry.icon} size={15} />
                    </span>
                    <span className={css.actionCopy}>
                      <span className={css.actionTitle}>{entry.label}</span>
                      <span className={css.actionHint}>{entry.hint}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {templatesDismissed && onShowTemplates !== undefined && (
              <div className={css.footer}>
                <button
                  type="button"
                  className={css.restoreTemplatesBtn}
                  onClick={() => {
                    onShowTemplates();
                    setOpen(false);
                  }}
                >
                  <UiIcon icon={LayoutTemplateIcon} size={14} />
                  <span>{t("library.templatesShow")}</span>
                </button>
              </div>
            )}
          </MenuSurface>,
          portalContainer,
        )}
    </>
  );
}
