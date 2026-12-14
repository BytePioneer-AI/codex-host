/** Inline HTML is separate from the conversation DOM and never owns a Host callback. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  IconRefreshOutlineRegular,
  IconRightUpOutlineMedium,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { VisualizationSource } from "./visualization-source.ts";
import css from "./Visualization.module.css";

/** Bound to the Session that owns this message. */
export interface VisualizationInjected {
  readonly read: (path: string, signal: AbortSignal) => Promise<VisualizationSource>;
}
type Props = PropsRuntime<"conversation.message.visualization"> &
  PropsLocale<"documentHtml"> &
  InjectFace<VisualizationInjected>;
type PreviewState = Extract<VisualizationSource, string> | "failed" | { html: string };

/** Changing target discards the previous bytes synchronously. */
export function Visualization(props: Props): ReactNode {
  return <Preview key={JSON.stringify([props.sessionId, props.path])} {...props} />;
}

function Preview({ t, read, path, wide, title, openSource }: Props): ReactNode {
  const [show, setShow] = useState(true);
  const [large, setLarge] = useState(wide);
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<PreviewState>();
  const root = useRef<HTMLElement>(null);
  const label = title || t("visualization");
  useEffect(() => {
    if (!show) return;
    setPreview(undefined);
    const controller = new AbortController();
    const { signal } = controller;
    const load = async () => {
      if (signal.aborted) return;
      const data = await read(path, signal).catch(() => "unavailable" as const);
      if (signal.aborted) return;
      if (typeof data === "string") {
        setPreview(data);
        return;
      }
      try {
        // Keep DOMPurify off the chat startup path, as in the sidebar HTML renderer.
        const { createBasicHtmlDocument } = await import("./basic-document.ts");
        if (!signal.aborted) setPreview({ html: createBasicHtmlDocument(data) });
      } catch {
        if (!signal.aborted) setPreview("failed");
      }
    };
    let observer: IntersectionObserver | undefined;
    if (root.current && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            observer?.disconnect();
            void load();
          }
        },
        { rootMargin: "300px" },
      );
      observer.observe(root.current);
    } else void load();
    return () => {
      observer?.disconnect();
      controller.abort();
    };
  }, [path, read, revision, show]);
  const frame = typeof preview === "object" ? preview.html : undefined;
  const toggle = show ? t("collapse") : t("show");
  return (
    <section ref={root} data-visualization="" aria-label={label} className={css.card}>
      <div className={css.header}>
        <strong className={css.title} title={label}>
          {label}
        </strong>
        <Tooltip label={t("source")}>
          <Button size="sm" aria-label={t("source")} onClick={openSource}>
            <IconRightUpOutlineMedium size={16} />
          </Button>
        </Tooltip>
        {show && (
          <>
            <Tooltip label={t("reload")}>
              <Button
                size="sm"
                aria-label={t("reload")}
                onClick={() => {
                  setPreview(undefined);
                  setRevision((n) => n + 1);
                }}
              >
                <IconRefreshOutlineRegular size={16} />
              </Button>
            </Tooltip>
            {frame && (
              <Button size="sm" aria-pressed={large} onClick={() => setLarge(!large)}>
                {large ? t("restore") : t("expand")}
              </Button>
            )}
          </>
        )}
        <Button
          size="sm"
          aria-label={toggle}
          aria-expanded={show}
          onClick={() => {
            setPreview(undefined);
            setShow(!show);
          }}
        >
          {show ? (
            <IconChevronUpOutlineRegular size={16} />
          ) : (
            <IconChevronDownOutlineRegular size={16} />
          )}
        </Button>
      </div>
      {show &&
        (frame ? (
          <iframe
            className={css.frame}
            title={label}
            data-enlarged={large || undefined}
            sandbox=""
            referrerPolicy="no-referrer"
            srcDoc={frame}
          />
        ) : (
          <div className={css.status} role="status">
            {t(typeof preview === "string" ? preview : "loading")}
          </div>
        ))}
    </section>
  );
}
