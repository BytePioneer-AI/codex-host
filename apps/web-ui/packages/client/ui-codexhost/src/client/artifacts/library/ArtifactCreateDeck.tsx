/** Monochrome Artifacts creation workbench: single-row composer input plus 6 unified artifact entry chips. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  ArrowUp02Icon,
  BrowserIcon,
  File02Icon,
  Image01Icon,
  Layers01Icon,
  PencilEdit02Icon,
  SparklesIcon,
  Table01Icon,
  WorkflowSquare01Icon,
} from "@hugeicons/core-free-icons";
import clsx from "clsx";
import {
  Tooltip,
  UiIcon,
  observeComposition,
  type UiIconData,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactCreateDeck.module.css";

export type ArtifactCreateEntryKind =
  "document" | "whiteboard" | "diagram" | "web" | "data" | "image";

export interface ArtifactCreateDeckProps {
  readonly variant?: "compact" | "empty" | undefined;
  readonly creatingManual?: boolean | undefined;
  readonly onCreateBlank: (kind: "document" | "diagram", customTitle?: string) => void;
  readonly onCreateDraft: (prompt: string) => void;
  readonly t: ArtifactsTranslate;
}

interface CreateEntryDef {
  readonly kind: ArtifactCreateEntryKind;
  readonly icon: UiIconData;
  readonly label: string;
  readonly tooltip: string;
  readonly mode: "blank" | "draft";
  readonly blankKind?: "document" | "diagram" | undefined;
  readonly draftPrompt?: string | undefined;
}

export function buildKindDraftPrompt(basePrompt: string, userInput: string): string {
  const trimmed = userInput.trim();
  if (trimmed.length === 0) return basePrompt;
  return `${basePrompt}${trimmed}`;
}

export function ArtifactCreateDeck({
  variant = "compact",
  creatingManual = false,
  onCreateBlank,
  onCreateDraft,
  t,
}: ArtifactCreateDeckProps): ReactNode {
  const isEmpty = variant === "empty";
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (input === null) return;
    const guard = observeComposition(input.ownerDocument);
    compositionRef.current = guard;
    return () => {
      guard.dispose();
      if (compositionRef.current === guard) compositionRef.current = null;
    };
  }, []);

  const trimmedDraft = draft.trim();
  const canSubmit = trimmedDraft.length > 0;

  const handleSubmit = useCallback(() => {
    const text = draft.trim();
    if (text.length === 0) return;
    setDraft("");
    onCreateDraft(text);
  }, [draft, onCreateDraft]);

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

  const entries = useMemo<readonly CreateEntryDef[]>(
    () => [
      {
        kind: "document",
        icon: File02Icon,
        label: t("library.createDocTitle"),
        tooltip: t("library.createDocTip"),
        mode: "blank",
        blankKind: "document",
      },
      {
        kind: "whiteboard",
        icon: PencilEdit02Icon,
        label: t("library.createWhiteboardTitle"),
        tooltip: t("library.createWhiteboardTip"),
        mode: "blank",
        blankKind: "diagram",
      },
      {
        kind: "diagram",
        icon: WorkflowSquare01Icon,
        label: t("library.createDiagramTitle"),
        tooltip: t("library.createDiagramTip"),
        mode: "draft",
        draftPrompt: t("library.createDiagramPrompt"),
      },
      {
        kind: "web",
        icon: BrowserIcon,
        label: t("library.createWebTitle"),
        tooltip: t("library.createWebTip"),
        mode: "draft",
        draftPrompt: t("library.createWebPrompt"),
      },
      {
        kind: "data",
        icon: Table01Icon,
        label: t("library.createDataTitle"),
        tooltip: t("library.createDataTip"),
        mode: "draft",
        draftPrompt: t("library.createDataPrompt"),
      },
      {
        kind: "image",
        icon: Image01Icon,
        label: t("library.createImageTitle"),
        tooltip: t("library.createImageTip"),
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
        onCreateBlank(entry.blankKind, currentInput.length > 0 ? currentInput : undefined);
        return;
      }
      if (entry.draftPrompt !== undefined) {
        if (currentInput.length > 0) setDraft("");
        onCreateDraft(buildKindDraftPrompt(entry.draftPrompt, currentInput));
      }
    },
    [creatingManual, draft, onCreateBlank, onCreateDraft],
  );

  return (
    <section
      className={clsx(css.deck, isEmpty && css.deckEmpty)}
      aria-label={t("library.composerAria")}
      data-artifacts-create-deck={isEmpty ? "empty" : "composer"}
      data-artifacts-empty-library={isEmpty ? "" : undefined}
    >
      {isEmpty && (
        <div className={css.emptyHero}>
          <span className={css.emptyEmblem} aria-hidden="true">
            <UiIcon icon={Layers01Icon} size={20} />
          </span>
          <h2 className={css.emptyTitle}>{t("library.emptyStudioTitle")}</h2>
          <p className={css.emptySubtitle}>{t("library.emptyStudioSubtitle")}</p>
        </div>
      )}

      <div className={clsx(css.inputBar, isEmpty && css.inputBarEmpty)}>
        <span className={css.leadingIcon} aria-hidden="true">
          <UiIcon icon={SparklesIcon} size={16} />
        </span>

        <input
          ref={inputRef}
          type="text"
          className={css.input}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t("library.composerPlaceholder")}
          aria-label={t("library.composerPlaceholder")}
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
          <UiIcon icon={ArrowUp02Icon} size={15} />
        </button>
      </div>

      <div
        className={clsx(css.entryRow, isEmpty && css.entryRowEmpty)}
        role="group"
        aria-label={t("library.composerAria")}
      >
        {entries.map((entry) => {
          const disabled = entry.mode === "blank" && creatingManual;
          const button = (
            <button
              key={entry.kind}
              type="button"
              className={clsx(css.entry, isEmpty && css.entryEmpty)}
              data-create-kind={entry.kind}
              disabled={disabled}
              onClick={() => handleEntryClick(entry)}
            >
              <span
                className={clsx(css.entryIcon, isEmpty && css.entryIconEmpty)}
                data-kind={entry.kind}
                aria-hidden="true"
              >
                <UiIcon icon={entry.icon} size={isEmpty ? 16 : 15} />
              </span>
              <span className={css.entryCopy}>
                <span className={css.entryLabel}>{entry.label}</span>
                {isEmpty && <span className={css.entryDesc}>{entry.tooltip}</span>}
              </span>
            </button>
          );

          if (isEmpty) return button;
          return (
            <Tooltip key={entry.kind} label={entry.tooltip} side="bottom" delayMs={280} portal>
              {button}
            </Tooltip>
          );
        })}
      </div>

      {isEmpty && <p className={css.emptyFootnote}>{t("library.emptyHint")}</p>}
    </section>
  );
}
