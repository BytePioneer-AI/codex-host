/** Restrained monochrome in-page AI drafting composer for blank Markdown documents and Excalidraw whiteboards. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowUpIcon, CloseIcon } from "@solar-icons/react/linear";
import { UiIcon, observeComposition } from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactsStore } from "../artifacts-store.ts";
import css from "./ArtifactBlankAiBar.module.css";

export type BlankArtifactKind = "document" | "whiteboard";

export interface BlankArtifactDraftPromptParams {
  readonly kind: BlankArtifactKind;
  readonly artifactId: string;
  readonly title?: string | undefined;
  readonly entryPath: string;
  readonly userRequest: string;
  readonly locale?: "zh" | "en" | undefined;
}

export interface ArtifactBlankAiBarProps {
  readonly kind: BlankArtifactKind;
  readonly artifactId: string;
  readonly title?: string | undefined;
  readonly entryPath: string;
  readonly projectPath?: string | null | undefined;
  readonly onDismiss: () => void;
  readonly onNotify?: ((message: string, tone?: "success") => void) | undefined;
}

function isZhLocale(): boolean {
  if (typeof document !== "undefined") {
    const lang = document.documentElement.lang.toLowerCase();
    if (lang.startsWith("zh")) return true;
    if (lang.startsWith("en")) return false;
  }
  if (typeof navigator !== "undefined") {
    return navigator.language.toLowerCase().startsWith("zh");
  }
  return true;
}

/**
 * Returns true when a Markdown draft is empty or contains only a single H1 title line
 * with no body content below it.
 */
export function isBlankMarkdownDraft(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  const nonEmptyLines = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length === 0) return true;
  if (nonEmptyLines.length > 1) return false;
  const onlyLine = nonEmptyLines[0]!;
  return onlyLine === "#" || /^#\s+\S/u.test(onlyLine);
}

/**
 * Returns true when raw Excalidraw content is empty or contains zero non-deleted elements.
 */
export function isBlankExcalidrawContent(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }

  let elements: readonly unknown[];
  if (Array.isArray(parsed)) {
    elements = parsed;
  } else if (
    typeof parsed === "object" &&
    parsed !== null &&
    Array.isArray((parsed as { elements?: unknown }).elements)
  ) {
    elements = (parsed as { elements: readonly unknown[] }).elements;
  } else {
    return false;
  }

  return elements.every(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      (item as { isDeleted?: unknown }).isDeleted === true,
  );
}

/**
 * Builds a concise prompt instructing the agent to draft directly into the existing artifact
 * via `codexhost artifact` rather than creating an unrelated file.
 */
export function buildBlankArtifactDraftPrompt(params: BlankArtifactDraftPromptParams): string {
  const request = params.userRequest.trim();
  if (request.length === 0) return "";
  const rawTitle = (params.title?.trim() || params.entryPath || params.artifactId).replace(
    /[\r\n]+/gu,
    " ",
  );
  const safeTitle = rawTitle.replaceAll("[", "(").replaceAll("]", ")");
  const link = `[${safeTitle}](codexhost://artifact/${params.artifactId})`;
  const useZh = params.locale ? params.locale === "zh" : isZhLocale();

  if (params.kind === "whiteboard") {
    if (useZh) {
      return [
        link,
        `请基于以下需求直接绘制这份白板初稿，输出有效的 .excalidraw 场景 JSON。先运行 \`codexhost artifact read ${params.artifactId} --json\` 获取当前版本与内容，再运行 \`codexhost artifact update ${params.artifactId} --base-version <当前版本> ...\` 更新入口文件 \`${params.entryPath}\` 的新版本，不要另建无关文件。`,
        "",
        `需求：${request}`,
      ].join("\n");
    }
    return [
      link,
      `Sketch an initial whiteboard for the request below as valid .excalidraw scene JSON. First run \`codexhost artifact read ${params.artifactId} --json\` to inspect the current version and content, then publish a new version of entry \`${params.entryPath}\` via \`codexhost artifact update ${params.artifactId} --base-version <current-version> ...\` instead of creating an unrelated file.`,
      "",
      `Request: ${request}`,
    ].join("\n");
  }

  if (useZh) {
    return [
      link,
      `请基于以下需求直接起草这份 Markdown 文档。先运行 \`codexhost artifact read ${params.artifactId} --json\` 获取当前版本与内容，再运行 \`codexhost artifact update ${params.artifactId} --base-version <当前版本> ...\` 更新入口文件 \`${params.entryPath}\` 的新版本，不要另建无关文件。`,
      "",
      `需求：${request}`,
    ].join("\n");
  }
  return [
    link,
    `Draft this Markdown document for the request below. First run \`codexhost artifact read ${params.artifactId} --json\` to inspect the current version and content, then publish a new version of entry \`${params.entryPath}\` via \`codexhost artifact update ${params.artifactId} --base-version <current-version> ...\` instead of creating an unrelated file.`,
    "",
    `Request: ${request}`,
  ].join("\n");
}

export function ArtifactBlankAiBar({
  kind,
  artifactId,
  title,
  entryPath,
  projectPath,
  onDismiss,
  onNotify,
}: ArtifactBlankAiBarProps): ReactNode {
  const zh = useMemo(isZhLocale, []);
  const copy = useMemo(() => {
    if (kind === "whiteboard") {
      return {
        placeholder: zh
          ? "直接开始画，或输入主题让智能体画出初稿..."
          : "Start drawing, or describe what the agent should sketch here...",
        chips: zh
          ? (["系统架构图", "业务流程图", "状态机"] as const)
          : (["System architecture", "Business flow", "State machine"] as const),
        submitAria: zh ? "发送给智能体起草白板" : "Ask agent to sketch whiteboard",
        dismissAria: zh ? "隐藏起草助手" : "Hide drafting bar",
        sentToast: zh
          ? "已发给新会话起草，生成后会自动更新当前页面"
          : "Sent to a new session; this canvas will update automatically.",
        failedToast: zh ? "当前无法发送给智能体" : "Unable to reach the agent right now",
      };
    }
    return {
      placeholder: zh
        ? "直接开始写，或输入主题让智能体起草这篇文档..."
        : "Start writing, or describe what the agent should draft here...",
      chips: zh
        ? (["技术方案", "需求评审", "周报总结"] as const)
        : (["Tech spec", "Requirements review", "Weekly summary"] as const),
      submitAria: zh ? "发送给智能体起草文档" : "Ask agent to draft document",
      dismissAria: zh ? "隐藏起草助手" : "Hide drafting bar",
      sentToast: zh
        ? "已发给新会话起草，生成后会自动更新当前页面"
        : "Sent to a new session; this document will update automatically.",
      failedToast: zh ? "当前无法发送给智能体" : "Unable to reach the agent right now",
    };
  }, [kind, zh]);

  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setValue("");
  }, [artifactId]);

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

  const canSubmit = !submitting && value.trim().length > 0;

  const handleSubmit = useCallback(async () => {
    if (submittingRef.current) return;
    const prompt = buildBlankArtifactDraftPrompt({
      kind,
      artifactId,
      title,
      entryPath,
      userRequest: value,
      locale: zh ? "zh" : "en",
    });
    if (prompt.length === 0) return;

    submittingRef.current = true;
    setSubmitting(true);
    try {
      const outcome = await artifactsStore.dispatchAskAgent({
        target: "new",
        prompt,
        projectPath: projectPath?.trim() || null,
      });

      if (
        outcome === "started_new" ||
        outcome === "sent_current" ||
        outcome === "sent_origin" ||
        outcome === "inserted_draft"
      ) {
        if (mountedRef.current) setValue("");
        onNotify?.(copy.sentToast, "success");
        return;
      }

      if (artifactsStore.insertTextIntoActiveComposer(prompt)) {
        if (mountedRef.current) setValue("");
        onNotify?.(copy.sentToast, "success");
        return;
      }

      onNotify?.(copy.failedToast);
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  }, [
    artifactId,
    copy.failedToast,
    copy.sentToast,
    entryPath,
    kind,
    onNotify,
    projectPath,
    title,
    value,
    zh,
  ]);

  const handlePickChip = useCallback((chip: string) => {
    setValue(chip);
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (input === null) return;
      input.focus();
      input.setSelectionRange(chip.length, chip.length);
    });
  }, []);

  const bar = (
    <div
      className={clsx(css.bar, kind === "whiteboard" ? css.barWhiteboard : css.barDocument)}
      role="group"
      data-artifact-blank-ai-bar={kind}
    >
      <div className={css.inputWrap}>
        <input
          ref={inputRef}
          type="text"
          className={css.input}
          value={value}
          disabled={submitting}
          placeholder={copy.placeholder}
          aria-label={copy.placeholder}
          onChange={(event) => setValue(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (
              compositionRef.current?.guards(event.nativeEvent) ||
              event.nativeEvent.isComposing
            ) {
              return;
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void handleSubmit();
            }
          }}
        />
      </div>

      <div className={css.toolbar}>
        <div className={css.chipRow}>
          {copy.chips.map((chip) => (
            <button
              key={chip}
              type="button"
              className={css.chip}
              disabled={submitting}
              onClick={() => handlePickChip(chip)}
            >
              {chip}
            </button>
          ))}
        </div>

        <div className={css.actions}>
          <button
            type="button"
            className={css.dismissBtn}
            disabled={submitting}
            aria-label={copy.dismissAria}
            title={copy.dismissAria}
            onClick={onDismiss}
          >
            <UiIcon icon={CloseIcon} size={13} />
          </button>
          <span className={css.divider} aria-hidden="true" />
          <button
            type="button"
            className={css.submitBtn}
            disabled={!canSubmit}
            aria-busy={submitting || undefined}
            aria-label={copy.submitAria}
            title={copy.submitAria}
            onClick={() => void handleSubmit()}
          >
            <UiIcon icon={ArrowUpIcon} size={15} />
          </button>
        </div>
      </div>
    </div>
  );

  if (kind === "document") {
    return (
      <div className={css.documentSlot} data-artifact-blank-ai-slot="document">
        {bar}
      </div>
    );
  }

  return bar;
}
