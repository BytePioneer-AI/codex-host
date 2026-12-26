/** Static or interactive HTML in an opaque iframe, without parent application access. */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { InjectFace, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { DocumentPreviewProps } from "../document/contract.ts";
import { createHtmlDocument } from "./bootstrap.ts";
import { createBasicHtmlDocument } from "./basic-document.ts";
import { packHtml } from "./pack.ts";
import type { ReadHtmlRelated, createReadHtmlRelative } from "./read-relative.ts";
import type {} from "./locales.ts";
import css from "./HtmlBody.module.css";

/** Standard document inputs plus this renderer's dictionary. */
export type HtmlBodyProps = DocumentPreviewProps &
  PropsLocale<"documentHtml"> &
  InjectFace<HtmlBodyInjected>;

/** Related-file reader and accepted preview mode supplied by the plugin. */
export interface HtmlBodyInjected {
  hooks: { interactivePreview: ObservableSnapshot<boolean> };
  /** Ordinary Remote callback bound by this renderer's Slot inject. */
  readonly readRelated: ReadHtmlRelated;
}

type FrameInput = Pick<
  HtmlBodyProps,
  "resourceAddress" | "readRelated" | "addResource" | "setResources"
> & {
  readonly data: Uint8Array<ArrayBuffer>;
  readonly signal: AbortSignal;
  readonly frameName: string;
  readonly loading: ReactNode;
  readonly createReadRelative: typeof createReadHtmlRelative;
  readonly interactive: boolean;
};

type FrameState = Pick<FrameInput, "data" | "readRelated" | "interactive"> & {
  readonly html: string | undefined;
};

/** One mounted file owns its root Blob; replacing content also replaces the browsing context. */
function HtmlFrame({
  data,
  resourceAddress,
  readRelated,
  addResource,
  setResources,
  signal,
  frameName,
  loading,
  createReadRelative,
  interactive,
  t,
}: FrameInput & { t: HtmlBodyProps["t"] }): ReactNode {
  const [frame, setFrame] = useState<FrameState>();
  useEffect(() => {
    const controller = new AbortController();
    const lifetime = AbortSignal.any([signal, controller.signal]);
    const resources = new Set<string>();
    const readRelative = createReadRelative(readRelated, resourceAddress, signal, (address) => {
      resources.add(address);
      addResource(address);
    });
    let url: string | undefined;
    void (async () => {
      try {
        const bundle = await packHtml(data, readRelative, lifetime, interactive);
        lifetime.throwIfAborted();
        const html = interactive
          ? createHtmlDocument(bundle)
          : createBasicHtmlDocument(data, bundle.assets);
        if (interactive) {
          url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
        }
        setFrame({ data, readRelated, interactive, html: url ?? html });
      } catch {
        if (!controller.signal.aborted && !signal.aborted) {
          setFrame({ data, readRelated, interactive, html: undefined });
        }
      } finally {
        if (!controller.signal.aborted && !signal.aborted) setResources([...resources]);
      }
    })();
    return () => {
      controller.abort();
      if (url !== undefined) {
        URL.revokeObjectURL(url);
        setFrame((current) => (current?.html === url ? undefined : current));
      }
    };
  }, [
    data,
    readRelated,
    resourceAddress,
    addResource,
    setResources,
    signal,
    createReadRelative,
    interactive,
  ]);

  if (
    frame?.data !== data ||
    frame.readRelated !== readRelated ||
    frame.interactive !== interactive
  ) {
    return loading;
  }
  if (frame.html === undefined) {
    return (
      <p className={css.status} role="alert">
        {t("failed")}
      </p>
    );
  }
  return (
    <iframe
      key={frame.html}
      name={frameName}
      className={css.frame}
      src={interactive ? frame.html : undefined}
      srcDoc={interactive ? undefined : frame.html}
      sandbox={interactive ? "allow-scripts" : ""}
      title={t("frame")}
      data-html-preview
    />
  );
}

/**
 * Render complete HTML with the standard file and tab hooks.
 * @param props - document bytes, hooks, related-file reader and locale.
 * @returns an isolated HTML document, or nothing for text delivery.
 */
export function HtmlBody({
  content,
  resourceAddress,
  readRelated,
  useTabInfo,
  useInteractivePreview,
  addResource,
  setResources,
  t,
  loading,
  createReadRelative,
}: HtmlBodyProps & {
  readonly loading: ReactNode;
  readonly createReadRelative: typeof createReadHtmlRelative;
}): ReactNode {
  const interactivePreview = useInteractivePreview((value) => value);
  const { tab } = useTabInfo();
  if (content.kind !== "bytes") return null;
  const frameName = `dsh-sidebar-html-${tab.id}`;
  return (
    <HtmlFrame
      key={resourceAddress}
      data={content.data}
      resourceAddress={resourceAddress}
      readRelated={readRelated}
      signal={tab.signal}
      frameName={frameName}
      loading={loading}
      createReadRelative={createReadRelative}
      addResource={addResource}
      setResources={setResources}
      t={t}
      interactive={interactivePreview}
    />
  );
}
