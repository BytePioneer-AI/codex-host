import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type { RelatedSideChatImage, RelatedSideChatQuote } from "@codexhost/shared-contracts";
import { relatedSideChatImageMediaTypes } from "@codexhost/shared-contracts";
import {
  IconChevronDownOutlineRegular,
  IconCloseFillRegular,
  Menu,
  bindCapsLockTextarea,
  observeComposition,
  ResponseAnnotationPopover,
  type MenuEntry,
  type ResponseAnnotationLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  loadSideChatModelCatalog,
  type SideChatModelCatalog,
  type SideChatModelGroup,
} from "./related-threads-api.ts";
import type { RELATED_THREADS_LOCALE_NS } from "./related-threads-locales.ts";
import {
  clipboardImageFiles,
  createSideChatImageDraft,
  encodeSideChatImage,
  isSideChatImage,
  releaseSideChatImageDraft,
  type SideChatImageDraft,
} from "./side-chat-composer-images.ts";
import type { VoiceComposerActions, VoiceInsertionSpan } from "../voice-input.ts";
import { IDLE_VOICE_STATE, type VoiceInputLike } from "../voice-status-store.ts";
import {
  fallbackVoiceTranslate,
  resolveVoicePrimaryAction,
  VoiceComposerStrip,
  VoiceComposerTrigger,
  VoiceNoticePanel,
} from "../VoiceInput.tsx";
import css from "./SideChatComposer.module.css";

export const INHERIT_MODEL_ID = "__inherit__";
export const SIDE_CHAT_MAX_TEXT_CHARS = 64_000;
export const SIDE_CHAT_MAX_QUOTE_CHARS = 16_000;
export const SIDE_CHAT_MAX_QUOTE_ANNOTATION_CHARS = 4_000;
export const SIDE_CHAT_MAX_QUOTES = 12;

export interface SideChatPendingQuote {
  readonly id: string;
  readonly quote: RelatedSideChatQuote;
}

/** Compare two Side Chat quotes by normalized text, source, and optional annotation. */
export function isSameSideChatQuote(a: RelatedSideChatQuote, b: RelatedSideChatQuote): boolean {
  return (
    a.text === b.text &&
    (a.source ?? "") === (b.source ?? "") &&
    (a.annotation ?? "") === (b.annotation ?? "")
  );
}
const MODEL_ID_SEPARATOR = "\0";
const PASTE_QUOTE_MIN_CHARS = 160;
const PASTE_QUOTE_MIN_LINES = 2;
const noopVoiceSubscribe = (): (() => void) => () => {};

export interface SideChatModelChoice {
  readonly harnessId: string;
  readonly model: string;
  readonly label: string;
}

export interface SideChatComposerSubmitPayload {
  readonly text: string;
  readonly quotes: readonly RelatedSideChatQuote[];
  /** Inline images of the message, encoded for the send request. */
  readonly images: readonly RelatedSideChatImage[];
  readonly selection: SideChatModelChoice | null;
}

export interface SideChatComposerProps {
  readonly mode: "create" | "reply";
  readonly running: boolean;
  readonly submitting: boolean;
  readonly disabled?: boolean;
  readonly parentHarnessId?: string;
  readonly lockedHarnessId?: string;
  readonly currentModelLabel?: string | null;
  readonly errorMessage?: string | null;
  readonly onDismissError?: () => void;
  readonly onSubmit: (payload: SideChatComposerSubmitPayload) => Promise<boolean> | boolean;
  readonly onInterrupt?: () => Promise<void> | void;
  readonly incomingQuote?: SideChatPendingQuote | null;
  readonly onClaimIncomingQuote?: (id: string) => boolean;
  readonly onIncomingQuoteHandled?: (id: string) => void;
  readonly onQuotesChange?: (quotes: readonly RelatedSideChatQuote[]) => void;
  readonly loadCatalog?: (signal?: AbortSignal) => Promise<SideChatModelCatalog>;
  readonly voice?: VoiceInputLike | undefined;
  readonly voiceKey?: string | undefined;
  readonly voiceT?: TranslateNS<"codexhostImport"> | undefined;
  readonly t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>;
}

/** Determine whether Enter should submit the Side Chat composer while respecting CJK IME composition. */
export function shouldSubmitOnEnter(
  event: {
    readonly key: string;
    readonly shiftKey: boolean;
    readonly ctrlKey?: boolean;
    readonly metaKey?: boolean;
    readonly altKey?: boolean;
    readonly isComposing?: boolean;
    readonly keyCode?: number;
    readonly nativeEvent?: { readonly isComposing?: boolean; readonly keyCode?: number };
  },
  compositionGuarded: boolean,
): boolean {
  if (event.key !== "Enter" || event.shiftKey || event.altKey) return false;
  if (compositionGuarded) return false;
  const native = event.nativeEvent;
  if (event.isComposing || native?.isComposing) return false;
  if (event.keyCode === 229 || native?.keyCode === 229) return false;
  return true;
}

/** Offer attaching pasted text as a structured quote when it looks like a multi-line or long snippet. */
export function shouldOfferPasteAsQuote(pasted: string): boolean {
  const trimmed = pasted.trim();
  if (!trimmed) return false;
  if (trimmed.length >= PASTE_QUOTE_MIN_CHARS) return true;
  return (
    trimmed.split(/\r?\n/u).filter((line) => line.trim().length > 0).length >= PASTE_QUOTE_MIN_LINES
  );
}

export function encodeModelOptionId(harnessId: string, modelId: string): string {
  return `${harnessId}${MODEL_ID_SEPARATOR}${modelId}`;
}

export function decodeModelOptionId(
  encoded: string,
): { readonly harnessId: string; readonly model: string } | null {
  if (encoded === INHERIT_MODEL_ID) return null;
  const sep = encoded.indexOf(MODEL_ID_SEPARATOR);
  if (sep <= 0 || sep >= encoded.length - 1) return null;
  return {
    harnessId: encoded.slice(0, sep),
    model: encoded.slice(sep + 1),
  };
}

export function filterSelectableModelGroups(input: {
  readonly groups: readonly SideChatModelGroup[];
  readonly mode: "create" | "reply";
  readonly parentHarnessId?: string;
  readonly lockedHarnessId?: string;
}): readonly SideChatModelGroup[] {
  if (input.mode === "reply" && input.lockedHarnessId) {
    return input.groups.filter((group) => group.id === input.lockedHarnessId);
  }
  if (input.mode === "create" && input.parentHarnessId && input.parentHarnessId !== "codex") {
    return input.groups.filter((group) => group.id !== "codex");
  }
  return input.groups;
}

export function buildModelMenuEntries(input: {
  readonly groups: readonly SideChatModelGroup[];
  readonly mode: "create" | "reply";
  readonly parentHarnessId?: string;
  readonly lockedHarnessId?: string;
  readonly search: string;
  readonly inheritLabel: string;
  readonly sameHarnessHint: string;
}): MenuEntry[] {
  const query = input.search.trim().toLowerCase();
  const entries: MenuEntry[] = [];
  if (input.mode === "create" && !query) {
    entries.push({
      id: INHERIT_MODEL_ID,
      label: input.inheritLabel,
      role: "menuitemradio",
    });
  }

  const visibleGroups = filterSelectableModelGroups({
    groups: input.groups,
    mode: input.mode,
    ...(input.parentHarnessId ? { parentHarnessId: input.parentHarnessId } : {}),
    ...(input.lockedHarnessId ? { lockedHarnessId: input.lockedHarnessId } : {}),
  });

  for (const group of visibleGroups) {
    const matched = group.models.filter((model) => {
      if (!query) return true;
      return (
        model.name.toLowerCase().includes(query) ||
        model.id.toLowerCase().includes(query) ||
        group.name.toLowerCase().includes(query) ||
        (model.description?.toLowerCase().includes(query) ?? false)
      );
    });
    if (matched.length === 0) continue;
    if (entries.length > 0) {
      entries.push({ type: "separator", id: `sep:${group.id}` });
    }
    entries.push({
      type: "label",
      id: `label:${group.id}`,
      text: input.mode === "reply" ? `${group.name} · ${input.sameHarnessHint}` : group.name,
    });
    for (const model of matched) {
      entries.push({
        id: encodeModelOptionId(group.id, model.id),
        role: "menuitemradio",
        label: model.description ? (
          <span className={css.modelItemRow}>
            <span className={css.modelItemName}>{model.name}</span>
            <span className={css.modelItemDesc}>{model.description}</span>
          </span>
        ) : (
          model.name
        ),
      });
    }
  }
  return entries;
}

function SendIcon(): ReactNode {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 12.75V3.5M8 3.5L4.25 7.25M8 3.5L11.75 7.25"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function StopIcon(): ReactNode {
  return (
    <svg width={12} height={12} viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <rect x="2.25" y="2.25" width="7.5" height="7.5" rx="1.5" fill="currentColor" />
    </svg>
  );
}

function QuoteIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6.75 4.25H4.25a1.5 1.5 0 0 0-1.5 1.5v2a1.5 1.5 0 0 0 1.5 1.5H6v.5c0 1.1-.6 1.85-1.75 2.25M13.25 4.25h-2.5a1.5 1.5 0 0 0-1.5 1.5v2a1.5 1.5 0 0 0 1.5 1.5h1.75v.5c0 1.1-.6 1.85-1.75 2.25"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ImageIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.5 10.5l3-3a1.25 1.25 0 0 1 1.77 0L13 13.25M11 5.5h.01M4.75 2h6.5A2.75 2.75 0 0 1 14 4.75v6.5A2.75 2.75 0 0 1 11.25 14h-6.5A2.75 2.75 0 0 1 2 11.25v-6.5A2.75 2.75 0 0 1 4.75 2z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CloseIcon(): ReactNode {
  return (
    <svg width={12} height={12} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4.5 4.5l7 7M11.5 4.5l-7 7"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function SideChatComposer({
  mode,
  running,
  submitting,
  disabled = false,
  parentHarnessId,
  lockedHarnessId,
  currentModelLabel,
  errorMessage,
  onDismissError,
  onSubmit,
  onInterrupt,
  incomingQuote,
  onClaimIncomingQuote,
  onIncomingQuoteHandled,
  onQuotesChange,
  loadCatalog = loadSideChatModelCatalog,
  voice,
  voiceKey,
  voiceT,
  t,
}: SideChatComposerProps): ReactNode {
  const [text, setText] = useState("");
  const [quotes, setQuotes] = useState<RelatedSideChatQuote[]>([]);
  const quotesRef = useRef(quotes);
  quotesRef.current = quotes;
  const handledIncomingQuoteRef = useRef<string | null>(null);
  const [images, setImages] = useState<SideChatImageDraft[]>([]);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const [dragActive, setDragActive] = useState(false);
  const [quoteEditorOpen, setQuoteEditorOpen] = useState(false);
  const [quoteDraft, setQuoteDraft] = useState("");
  const [pastedSnippet, setPastedSnippet] = useState<string | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [catalog, setCatalog] = useState<SideChatModelCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [selectedModel, setSelectedModel] = useState<SideChatModelChoice | null>(null);
  const [interrupting, setInterrupting] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [localSubmitting, setLocalSubmitting] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const submittingRef = useRef(false);
  const shownImagesRef = useRef<readonly SideChatImageDraft[]>([]);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const textRef = useRef("");
  const draftRevRef = useRef(0);
  const mountedRef = useRef(false);
  const selectedModelRef = useRef(selectedModel);
  selectedModelRef.current = selectedModel;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  /** What "transcribe and send" was asked to send; null when the transcript is only inserted. */
  const voiceSendRef = useRef<{
    readonly mode: SideChatComposerProps["mode"];
    readonly quotes: readonly RelatedSideChatQuote[];
    readonly images: readonly SideChatImageDraft[];
    readonly model: SideChatModelChoice | null;
  } | null>(null);
  const setDraftText = useCallback((next: string) => {
    textRef.current = next;
    draftRevRef.current += 1;
    setText(next);
  }, []);
  const resolvedVoiceT = voiceT ?? fallbackVoiceTranslate;
  const activeVoiceKey = voiceKey ?? "";
  const subscribeVoice = useCallback(
    (listener: () => void) =>
      voice ? voice.subscribe(activeVoiceKey, listener) : noopVoiceSubscribe(),
    [activeVoiceKey, voice],
  );
  const getVoiceSnapshot = useCallback(
    () => (voice ? voice.getSnapshot(activeVoiceKey) : IDLE_VOICE_STATE),
    [activeVoiceKey, voice],
  );
  const voiceState = useSyncExternalStore(subscribeVoice, getVoiceSnapshot, getVoiceSnapshot);
  const voicePrimaryAction = useMemo(
    () => resolveVoicePrimaryAction(voice, activeVoiceKey, voiceState.phase),
    [activeVoiceKey, voice, voiceState.phase],
  );
  const voiceLive = voicePrimaryAction !== undefined;

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const observer = observeComposition(document);
    const unbind = textareaRef.current ? bindCapsLockTextarea(textareaRef.current) : undefined;
    compositionRef.current = observer;
    return () => {
      unbind?.();
      observer.dispose();
      compositionRef.current = null;
    };
  }, []);

  // Release the thumbnail object URL of every image that left the draft, and of the rest on unmount.
  useEffect(() => {
    const shown = new Set(images);
    for (const draft of shownImagesRef.current) {
      if (!shown.has(draft)) releaseSideChatImageDraft(draft);
    }
    shownImagesRef.current = images;
  });
  useEffect(
    () => () => {
      for (const draft of shownImagesRef.current) releaseSideChatImageDraft(draft);
    },
    [],
  );

  // Reset explicit model override when switching to a different locked harness or parent engine.
  useEffect(() => {
    setSelectedModel(null);
  }, [lockedHarnessId, mode, parentHarnessId]);

  useEffect(() => {
    onQuotesChange?.(quotes);
  }, [onQuotesChange, quotes]);

  const locked = disabled || submitting || localSubmitting;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const submitRef = useRef<() => void>(() => {});
  const voiceSendDisabled = locked || voicePrimaryAction?.disabled !== false;

  useEffect(() => {
    if (!incomingQuote || incomingQuote.id === handledIncomingQuoteRef.current || locked) return;
    if (onClaimIncomingQuote && !onClaimIncomingQuote(incomingQuote.id)) return;
    handledIncomingQuoteRef.current = incomingQuote.id;
    const trimmedText = incomingQuote.quote.text.trim();
    const trimmedSource = incomingQuote.quote.source?.trim();
    const trimmedAnnotation = incomingQuote.quote.annotation?.trim();
    if (!trimmedText) {
      onIncomingQuoteHandled?.(incomingQuote.id);
      return;
    }
    if (trimmedText.length > SIDE_CHAT_MAX_QUOTE_CHARS) {
      setValidationError(
        t("sidechat.composer.quoteTooLong", { max: SIDE_CHAT_MAX_QUOTE_CHARS.toLocaleString() }),
      );
      onIncomingQuoteHandled?.(incomingQuote.id);
      return;
    }
    if (trimmedAnnotation && trimmedAnnotation.length > SIDE_CHAT_MAX_QUOTE_ANNOTATION_CHARS) {
      setValidationError(
        t("sidechat.composer.quoteNoteTooLong", {
          max: SIDE_CHAT_MAX_QUOTE_ANNOTATION_CHARS.toLocaleString(),
        }),
      );
      onIncomingQuoteHandled?.(incomingQuote.id);
      return;
    }
    const nextQuote: RelatedSideChatQuote = {
      text: trimmedText,
      ...(trimmedSource ? { source: trimmedSource } : {}),
      ...(trimmedAnnotation ? { annotation: trimmedAnnotation } : {}),
    };
    const current = quotesRef.current;
    const duplicate = current.some((entry) => isSameSideChatQuote(entry, nextQuote));
    if (!duplicate) {
      if (current.length >= SIDE_CHAT_MAX_QUOTES) {
        setValidationError(
          t("sidechat.composer.quoteTooMany", { max: SIDE_CHAT_MAX_QUOTES.toLocaleString() }),
        );
        onIncomingQuoteHandled?.(incomingQuote.id);
        return;
      }
      const next = [...current, nextQuote];
      quotesRef.current = next;
      setQuotes(next);
    }
    setValidationError(null);
    textareaRef.current?.focus({ preventScroll: true });
    onIncomingQuoteHandled?.(incomingQuote.id);
  }, [incomingQuote, locked, onClaimIncomingQuote, onIncomingQuoteHandled, t]);

  const quoteCardLabels = useMemo<ResponseAnnotationLabels>(
    () => ({
      label: (index) => `#${String(index)}`,
      railLabel: (index) => `${String(index)}.`,
      selectedText: t("sidechat.composer.quoteQuotedText"),
      userComment: t("sidechat.composer.quoteComment"),
      railTitle: (_index, excerpt) => excerpt,
      remove: () => t("sidechat.composer.quoteRemove"),
      editPlaceholder: t("sidechat.composer.quoteEditPlaceholder"),
      save: t("sidechat.composer.quoteSave"),
      cancel: t("sidechat.composer.quoteCancel"),
      removeAction: t("sidechat.composer.quoteActionRemove"),
    }),
    [t],
  );

  // Auto-grow the textarea smoothly within bounded height.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 148)}px`;
  }, [text]);

  const ensureCatalogLoaded = useCallback(() => {
    if (catalog !== null || catalogLoading) return;
    setCatalogLoading(true);
    void loadCatalog()
      .then((loaded) => {
        setCatalog(loaded);
      })
      .catch(() => {
        setCatalog({ groups: [] });
      })
      .finally(() => {
        setCatalogLoading(false);
      });
  }, [catalog, catalogLoading, loadCatalog]);

  useEffect(() => {
    if (mode === "reply" && !currentModelLabel?.trim()) {
      ensureCatalogLoaded();
    }
  }, [currentModelLabel, ensureCatalogLoaded, mode]);

  const visibleGroups = useMemo(
    () =>
      filterSelectableModelGroups({
        groups: catalog?.groups ?? [],
        mode,
        ...(parentHarnessId ? { parentHarnessId } : {}),
        ...(lockedHarnessId ? { lockedHarnessId } : {}),
      }),
    [catalog, lockedHarnessId, mode, parentHarnessId],
  );

  const totalModels = useMemo(
    () => visibleGroups.reduce((sum, group) => sum + group.models.length, 0),
    [visibleGroups],
  );

  const menuEntries = useMemo(
    () =>
      buildModelMenuEntries({
        groups: catalog?.groups ?? [],
        mode,
        ...(parentHarnessId ? { parentHarnessId } : {}),
        ...(lockedHarnessId ? { lockedHarnessId } : {}),
        search: modelSearch,
        inheritLabel: t("sidechat.composer.modelInherit"),
        sameHarnessHint: t("sidechat.composer.modelSameHarnessOnly"),
      }),
    [catalog, lockedHarnessId, mode, modelSearch, parentHarnessId, t],
  );

  const modelOptionLookup = useMemo(() => {
    const map = new Map<string, SideChatModelChoice>();
    for (const group of visibleGroups) {
      for (const model of group.models) {
        map.set(encodeModelOptionId(group.id, model.id), {
          harnessId: group.id,
          model: model.id,
          label: model.name,
        });
      }
    }
    return map;
  }, [visibleGroups]);

  const selectedMenuId = selectedModel
    ? encodeModelOptionId(selectedModel.harnessId, selectedModel.model)
    : mode === "create"
      ? INHERIT_MODEL_ID
      : undefined;

  const lockedGroupName = visibleGroups.find((group) => group.id === lockedHarnessId)?.name;
  const triggerLabel =
    selectedModel?.label ??
    (mode === "reply"
      ? currentModelLabel?.trim() ||
        lockedGroupName ||
        (catalogLoading ? t("sidechat.composer.modelLoading") : lockedHarnessId || "")
      : t("sidechat.composer.modelInherit"));

  const canSend =
    !locked && !running && (text.trim().length > 0 || quotes.length > 0 || images.length > 0);

  /** Add picked, pasted, or dropped images; a batch with an unsupported format is refused whole. */
  const enqueueImages = (files: readonly File[]) => {
    if (files.length === 0 || locked) return;
    if (!files.every(isSideChatImage)) {
      setValidationError(t("sidechat.composer.imageUnsupportedType"));
      return;
    }
    setValidationError(null);
    setImages((prev) => [...prev, ...files.map(createSideChatImageDraft)]);
  };

  const removeImage = (id: string) => {
    if (locked) return;
    setValidationError(null);
    setImages((prev) => prev.filter((image) => image.id !== id));
  };

  const handleSubmit = useCallback(async () => {
    const currentText = textRef.current;
    const canSubmitNow =
      !locked &&
      !running &&
      (currentText.trim().length > 0 || quotes.length > 0 || images.length > 0);
    if (!canSubmitNow || submittingRef.current) return;
    const trimmedText = currentText.trim();
    if (trimmedText.length > SIDE_CHAT_MAX_TEXT_CHARS) {
      setValidationError(
        t("sidechat.composer.textTooLong", { max: SIDE_CHAT_MAX_TEXT_CHARS.toLocaleString() }),
      );
      return;
    }
    if (quotes.some((quote) => quote.text.trim().length > SIDE_CHAT_MAX_QUOTE_CHARS)) {
      setValidationError(
        t("sidechat.composer.quoteTooLong", { max: SIDE_CHAT_MAX_QUOTE_CHARS.toLocaleString() }),
      );
      return;
    }
    if (
      quotes.some(
        (quote) => (quote.annotation?.trim().length ?? 0) > SIDE_CHAT_MAX_QUOTE_ANNOTATION_CHARS,
      )
    ) {
      setValidationError(
        t("sidechat.composer.quoteNoteTooLong", {
          max: SIDE_CHAT_MAX_QUOTE_ANNOTATION_CHARS.toLocaleString(),
        }),
      );
      return;
    }
    setValidationError(null);
    submittingRef.current = true;
    setLocalSubmitting(true);
    let ok: boolean;
    try {
      const encodedImages = await Promise.all(
        images.map((image) => encodeSideChatImage(image.file)),
      );
      ok = await onSubmit({
        text: trimmedText,
        quotes,
        images: encodedImages,
        selection: selectedModel,
      });
    } catch {
      ok = false;
      setValidationError(t("sidechat.composer.sendError"));
    } finally {
      submittingRef.current = false;
      setLocalSubmitting(false);
    }
    // A refused send leaves the whole draft, images included, for the user to retry.
    if (ok) {
      setDraftText("");
      setQuotes([]);
      setImages([]);
      setPastedSnippet(null);
      setQuoteEditorOpen(false);
      setQuoteDraft("");
      setValidationError(null);
    }
  }, [images, locked, onSubmit, quotes, running, selectedModel, setDraftText, t]);

  submitRef.current = () => {
    void handleSubmit();
  };

  const voiceActions = useMemo<VoiceComposerActions>(
    () => ({
      captureInsertion: (placement) => {
        const value = textRef.current;
        const len = value.length;
        voiceSendRef.current =
          placement === "end"
            ? {
                mode: modeRef.current,
                quotes: quotesRef.current,
                images: imagesRef.current,
                model: selectedModelRef.current,
              }
            : null;
        if (placement === "end") {
          return { start: len, end: len, draftRev: draftRevRef.current };
        }
        const el = textareaRef.current;
        const rawStart = el?.selectionStart ?? len;
        const rawEnd = el?.selectionEnd ?? len;
        const start = Math.max(0, Math.min(rawStart, len));
        const end = Math.max(start, Math.min(rawEnd, len));
        return { start, end, draftRev: draftRevRef.current };
      },
      insertText: (insertedText, span: VoiceInsertionSpan) => {
        // Returning false keeps the transcript as a recoverable card in this Side Chat.
        if (!mountedRef.current || lockedRef.current) return false;
        if (span.draftRev !== draftRevRef.current) return false;
        const pendingSend = voiceSendRef.current;
        if (
          pendingSend !== null &&
          (pendingSend.mode !== modeRef.current ||
            pendingSend.quotes !== quotesRef.current ||
            pendingSend.images !== imagesRef.current ||
            pendingSend.model !== selectedModelRef.current)
        ) {
          return false;
        }
        const value = textRef.current;
        const start = Math.max(0, Math.min(span.start, value.length));
        const end = Math.max(start, Math.min(span.end, value.length));
        const nextText = `${value.slice(0, start)}${insertedText}${value.slice(end)}`;
        setDraftText(nextText);
        setPastedSnippet((current) => (current && !nextText.includes(current) ? null : current));
        setValidationError(null);
        const nextCursor = start + insertedText.length;
        const el = textareaRef.current;
        if (el && typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => {
            if (document.activeElement === el) el.setSelectionRange(nextCursor, nextCursor);
          });
        }
        return true;
      },
      persistDraft: () => {},
      submit: () => {
        submitRef.current();
      },
    }),
    [setDraftText],
  );

  const handleInterruptClick = useCallback(async () => {
    if (!onInterrupt || interrupting) return;
    setInterrupting(true);
    try {
      await onInterrupt();
    } finally {
      setInterrupting(false);
    }
  }, [interrupting, onInterrupt]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const guarded = compositionRef.current?.guards(event.nativeEvent) ?? false;
    if (shouldSubmitOnEnter(event, guarded)) {
      event.preventDefault();
      const liveVoiceAction = resolveVoicePrimaryAction(voice, activeVoiceKey, voiceState.phase);
      if (liveVoiceAction !== undefined) {
        if (!running && !event.repeat && !liveVoiceAction.disabled) liveVoiceAction.run();
        return;
      }
      void handleSubmit();
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (locked) return;
    const pastedImages = clipboardImageFiles(event.clipboardData?.items ?? []);
    if (pastedImages.length > 0) {
      event.preventDefault();
      enqueueImages(pastedImages);
      return;
    }
    const pasted = event.clipboardData?.getData("text/plain") ?? "";
    if (shouldOfferPasteAsQuote(pasted)) {
      setPastedSnippet(pasted.trim());
    }
  };

  const convertPastedToQuote = () => {
    if (!pastedSnippet || locked) return;
    if (pastedSnippet.length > SIDE_CHAT_MAX_QUOTE_CHARS) {
      setValidationError(
        t("sidechat.composer.quoteTooLong", { max: SIDE_CHAT_MAX_QUOTE_CHARS.toLocaleString() }),
      );
      return;
    }
    setValidationError(null);
    setQuotes((prev) => [...prev.slice(-11), { text: pastedSnippet }]);
    const prevText = textRef.current;
    const idx = prevText.lastIndexOf(pastedSnippet);
    if (idx >= 0) {
      setDraftText(`${prevText.slice(0, idx)}${prevText.slice(idx + pastedSnippet.length)}`.trim());
    }
    setPastedSnippet(null);
    textareaRef.current?.focus();
  };

  const attachQuoteDraft = () => {
    if (locked) return;
    const trimmed = quoteDraft.trim();
    if (!trimmed) return;
    if (trimmed.length > SIDE_CHAT_MAX_QUOTE_CHARS) {
      setValidationError(
        t("sidechat.composer.quoteTooLong", { max: SIDE_CHAT_MAX_QUOTE_CHARS.toLocaleString() }),
      );
      return;
    }
    setValidationError(null);
    setQuotes((prev) => [...prev.slice(-11), { text: trimmed }]);
    setQuoteDraft("");
    setQuoteEditorOpen(false);
    textareaRef.current?.focus();
  };

  const displayedError = errorMessage ?? validationError;

  return (
    <div
      className={clsx(css.composerRoot, dragActive && css.composerRootDragActive)}
      data-side-chat-composer={mode}
      data-voice-key={voice ? activeVoiceKey : undefined}
      onDragEnter={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.stopPropagation();
        setDragActive(true);
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDragActive(false);
      }}
      onDrop={(event) => {
        setDragActive(false);
        const files = Array.from(event.dataTransfer.files);
        // Only a file drop is taken over; text dropped into the input keeps the browser's insertion.
        if (files.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        enqueueImages(files);
      }}
    >
      {displayedError ? (
        <div className={css.errorBanner} role="alert" data-side-chat-error="">
          <span className={css.errorText}>{displayedError}</span>
          {errorMessage && onDismissError ? (
            <button
              type="button"
              className={css.errorDismiss}
              aria-label={t("sidechat.composer.dismissError")}
              onClick={() => {
                setValidationError(null);
                onDismissError();
              }}
            >
              <CloseIcon />
            </button>
          ) : (
            <button
              type="button"
              className={css.errorDismiss}
              aria-label={t("sidechat.composer.dismissError")}
              onClick={() => setValidationError(null)}
            >
              <CloseIcon />
            </button>
          )}
        </div>
      ) : null}

      {voice !== undefined ? (
        <div className={css.voiceNotice} data-side-chat-voice-notice="">
          <VoiceNoticePanel voice={voice} sessionId={activeVoiceKey} t={resolvedVoiceT} />
        </div>
      ) : null}

      {images.length > 0 ? (
        <div className={css.imageList} data-side-chat-images="">
          {images.map((image) => (
            <span key={image.id} className={css.imageItem}>
              <img
                className={css.imageThumb}
                src={image.previewUrl}
                alt={image.file.name || t("sidechat.composer.imagePending")}
              />
              <button
                type="button"
                className={css.imageRemove}
                aria-label={t("sidechat.composer.imageRemove")}
                disabled={locked}
                onClick={() => removeImage(image.id)}
              >
                <IconCloseFillRegular size={12} />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {quotes.length > 0 ? (
        <div className={css.quoteList} data-side-chat-quotes="">
          {quotes.map((quote, index) => {
            const hasNote = Boolean(quote.annotation?.trim());
            const preview = quote.text.replace(/\s+/gu, " ").trim();
            const labelText = quote.source ? `${quote.source}: ${preview}` : preview;
            const titleText = hasNote ? `${labelText}\n${quote.annotation}` : labelText;
            return (
              <div
                key={`${String(index)}:${quote.text.slice(0, 24)}`}
                className={clsx(css.quoteChip, hasNote && css.quoteChipWithNote)}
                data-side-chat-quote-chip=""
              >
                <ResponseAnnotationPopover
                  annotation={{
                    text: quote.text,
                    ...(quote.annotation ? { annotation: quote.annotation } : {}),
                    ...(quote.source ? { from: quote.source } : {}),
                  }}
                  index={index + 1}
                  labels={quoteCardLabels}
                  title={titleText}
                  className={css.quoteChipTrigger}
                  editDisabled={locked}
                  onUpdate={(next) => {
                    if (locked) return false;
                    const trimmed = next?.trim();
                    if (trimmed && trimmed.length > SIDE_CHAT_MAX_QUOTE_ANNOTATION_CHARS) {
                      setValidationError(
                        t("sidechat.composer.quoteNoteTooLong", {
                          max: SIDE_CHAT_MAX_QUOTE_ANNOTATION_CHARS.toLocaleString(),
                        }),
                      );
                      return false;
                    }
                    setValidationError(null);
                    setQuotes((prev) =>
                      prev.map((entry, idx) =>
                        idx === index
                          ? {
                              text: entry.text,
                              ...(entry.source ? { source: entry.source } : {}),
                              ...(trimmed ? { annotation: trimmed } : {}),
                            }
                          : entry,
                      ),
                    );
                    return true;
                  }}
                  onRemove={() => {
                    if (locked) return;
                    setQuotes((prev) => prev.filter((_, idx) => idx !== index));
                  }}
                  anchor={
                    <>
                      <span className={css.quoteChipIcon}>
                        <QuoteIcon />
                      </span>
                      <span className={css.quoteChipText}>{labelText}</span>
                      {hasNote && <span className={css.quoteChipNoteDot} aria-hidden="true" />}
                    </>
                  }
                />
                <button
                  type="button"
                  className={css.quoteChipRemove}
                  aria-label={t("sidechat.composer.quoteRemove")}
                  disabled={locked}
                  onClick={() => {
                    if (locked) return;
                    setQuotes((prev) => prev.filter((_, idx) => idx !== index));
                  }}
                >
                  <CloseIcon />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      {pastedSnippet && text.includes(pastedSnippet) ? (
        <div className={css.pasteSuggestionRow}>
          <button
            type="button"
            className={css.pasteSuggestionButton}
            data-side-chat-convert-paste=""
            disabled={locked}
            onClick={convertPastedToQuote}
          >
            <QuoteIcon />
            <span>{t("sidechat.composer.convertPastedQuote")}</span>
          </button>
        </div>
      ) : null}

      {quoteEditorOpen ? (
        <div className={css.quoteEditor} data-side-chat-quote-editor="">
          <textarea
            className={css.quoteTextarea}
            value={quoteDraft}
            onChange={(event) => {
              setQuoteDraft(event.target.value);
              if (validationError) setValidationError(null);
            }}
            placeholder={t("sidechat.composer.quotePlaceholder")}
            aria-label={t("sidechat.composer.quoteLabel")}
            rows={3}
            disabled={locked}
            onKeyDown={(event) => {
              const guarded = compositionRef.current?.guards(event.nativeEvent) ?? false;
              const native = event.nativeEvent;
              if (
                guarded ||
                native.isComposing ||
                event.keyCode === 229 ||
                native.keyCode === 229
              ) {
                return;
              }
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                attachQuoteDraft();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setQuoteEditorOpen(false);
              }
            }}
          />
          <div className={css.quoteEditorActions}>
            <button
              type="button"
              className={css.quoteActionBtn}
              disabled={locked}
              onClick={() => {
                setQuoteEditorOpen(false);
                setQuoteDraft("");
              }}
            >
              {t("sidechat.composer.quoteCancel")}
            </button>
            <button
              type="button"
              className={clsx(css.quoteActionBtn, css.quoteActionPrimary)}
              disabled={locked || quoteDraft.trim().length === 0}
              onClick={attachQuoteDraft}
            >
              {t("sidechat.composer.quoteConfirm")}
            </button>
          </div>
        </div>
      ) : null}

      <div className={css.inputShell}>
        <textarea
          ref={textareaRef}
          className={css.textarea}
          data-side-chat-input=""
          value={text}
          onChange={(event) => {
            if (locked) return;
            const next = event.target.value;
            setDraftText(next);
            if (validationError) setValidationError(null);
            if (pastedSnippet && !next.includes(pastedSnippet)) {
              setPastedSnippet(null);
            }
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={t("sidechat.composer.placeholder")}
          disabled={locked}
          rows={1}
        />

        {voice !== undefined && voiceLive ? (
          <div className={css.voiceStrip} data-side-chat-voice-strip="">
            <VoiceComposerStrip
              voice={voice}
              targetId={activeVoiceKey}
              locked={locked}
              t={resolvedVoiceT}
            />
          </div>
        ) : null}

        <div className={css.toolbar}>
          <div className={css.toolbarLeft}>
            <Menu
              open={modelMenuOpen}
              onClose={() => {
                setModelMenuOpen(false);
                setModelSearch("");
              }}
              items={
                catalogLoading
                  ? [
                      {
                        id: "__loading__",
                        label: t("sidechat.composer.modelLoading"),
                        disabled: true,
                      },
                    ]
                  : menuEntries.length > 0
                    ? menuEntries
                    : [
                        {
                          id: "__empty__",
                          label: t("sidechat.composer.modelEmpty"),
                          disabled: true,
                        },
                      ]
              }
              selectedId={selectedMenuId}
              onSelect={(id) => {
                if (id === INHERIT_MODEL_ID) {
                  setSelectedModel(null);
                } else {
                  const found = modelOptionLookup.get(id);
                  if (found) setSelectedModel(found);
                }
                setModelMenuOpen(false);
                setModelSearch("");
              }}
              side="top"
              align="start"
              portal
              compact
              listClassName={css.modelMenuList}
              {...(totalModels > 8
                ? {
                    search: {
                      label: t("sidechat.composer.modelSearchPlaceholder"),
                      value: modelSearch,
                      onChange: setModelSearch,
                      emptyMessage: t("sidechat.composer.modelEmpty"),
                    },
                  }
                : {})}
              anchor={
                <button
                  type="button"
                  className={css.modelTrigger}
                  data-side-chat-model-trigger=""
                  aria-label={t("sidechat.composer.modelPickerLabel")}
                  aria-haspopup="menu"
                  aria-expanded={modelMenuOpen}
                  disabled={locked}
                  title={triggerLabel}
                  onClick={() => {
                    ensureCatalogLoaded();
                    setModelMenuOpen((open) => !open);
                  }}
                >
                  <span className={css.modelTriggerText}>{triggerLabel}</span>
                  <IconChevronDownOutlineRegular size={12} className={css.modelTriggerChevron} />
                </button>
              }
            />

            <button
              type="button"
              className={clsx(css.toolButton, quoteEditorOpen && css.toolButtonActive)}
              data-side-chat-quote-toggle=""
              aria-label={t("sidechat.composer.quoteAdd")}
              aria-pressed={quoteEditorOpen}
              disabled={locked}
              onClick={() => setQuoteEditorOpen((open) => !open)}
            >
              <QuoteIcon />
              <span>{t("sidechat.composer.quoteAdd")}</span>
            </button>

            <input
              ref={imageInputRef}
              type="file"
              accept={relatedSideChatImageMediaTypes.join(",")}
              multiple
              hidden
              data-side-chat-image-input=""
              disabled={locked}
              onChange={(event) => {
                enqueueImages(Array.from(event.target.files ?? []));
                event.target.value = "";
              }}
            />
            <button
              type="button"
              className={css.toolButton}
              data-side-chat-image-add=""
              aria-label={t("sidechat.composer.imageAdd")}
              title={t("sidechat.composer.imageAdd")}
              disabled={locked}
              onClick={() => imageInputRef.current?.click()}
            >
              <ImageIcon />
            </button>

            {voice !== undefined ? (
              <VoiceComposerTrigger
                voice={voice}
                targetId={activeVoiceKey}
                actions={voiceActions}
                locked={locked}
                stacked
                t={resolvedVoiceT}
              />
            ) : null}
          </div>

          <div className={css.toolbarRight}>
            {running ? (
              <button
                type="button"
                className={css.stopButton}
                data-side-chat-stop=""
                aria-label={t("sidechat.composer.stop")}
                title={t("sidechat.composer.stop")}
                disabled={interrupting}
                onClick={() => void handleInterruptClick()}
              >
                <StopIcon />
              </button>
            ) : voiceLive ? (
              <button
                type="button"
                className={css.sendButton}
                data-side-chat-voice-send=""
                aria-label={resolvedVoiceT("voice.send")}
                title={resolvedVoiceT("voice.send")}
                disabled={voiceSendDisabled}
                onClick={() => {
                  const liveVoiceAction = resolveVoicePrimaryAction(
                    voice,
                    activeVoiceKey,
                    voiceState.phase,
                  );
                  if (liveVoiceAction !== undefined && !liveVoiceAction.disabled && !locked) {
                    liveVoiceAction.run();
                  }
                }}
              >
                <SendIcon />
              </button>
            ) : (
              <button
                type="button"
                className={css.sendButton}
                data-side-chat-send=""
                aria-label={t("sidechat.composer.send")}
                title={t("sidechat.composer.send")}
                disabled={!canSend}
                onClick={() => void handleSubmit()}
              >
                <SendIcon />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
