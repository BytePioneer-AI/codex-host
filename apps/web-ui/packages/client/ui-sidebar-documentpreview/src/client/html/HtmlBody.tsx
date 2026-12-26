/** Static or interactive HTML in an opaque iframe, without parent application access. */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { InjectFace, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { DocumentPreviewProps } from "../document/contract.ts";
import { createHtmlDocument, type HtmlImageIssue } from "./bootstrap.ts";
import { createBasicHtmlDocument } from "./basic-document.ts";
import { MAX_TOTAL_BYTES, packHtml } from "./pack.ts";
import type { HtmlImageRegistrar } from "./preview-image-client.ts";
import type { ReadHtmlRelated, createReadHtmlRelative } from "./read-relative.ts";
import type {} from "./locales.ts";
import css from "./HtmlBody.module.css";

/** Standard document inputs plus this renderer's dictionary. */
export type HtmlBodyProps = DocumentPreviewProps &
  PropsLocale<"documentHtml"> &
  InjectFace<HtmlBodyInjected>;

/** Related-file reader and accepted preview mode supplied by the plugin. */
export interface HtmlBodyInjected extends HtmlImageRegistrar {
  hooks: { interactivePreview: ObservableSnapshot<boolean> };
  /** Ordinary Remote callback bound by this renderer's Slot inject. */
  readonly readRelated: ReadHtmlRelated;
}

function createPreviewId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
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
  readonly registerPreviewImage: HtmlBodyInjected["registerPreviewImage"];
  readonly releasePreviewImages: HtmlBodyInjected["releasePreviewImages"];
};

type FrameState = Pick<FrameInput, "data" | "readRelated" | "interactive"> & {
  readonly html: string | undefined;
  readonly imageIssue?: HtmlImageIssue;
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
  registerPreviewImage,
  releasePreviewImages,
  t,
}: FrameInput & { t: HtmlBodyProps["t"] }): ReactNode {
  const [frame, setFrame] = useState<FrameState>();
  useEffect(() => {
    const controller = new AbortController();
    const lifetime = AbortSignal.any([signal, controller.signal]);
    const resources = new Set<string>();
    const previewId = interactive ? createPreviewId() : undefined;
    let packing: Promise<void> = Promise.resolve();
    const releasePreview = (): void => {
      void packing
        .catch(() => {})
        .finally(() => {
          if (previewId !== undefined) {
            releasePreviewImages(previewId);
          }
        });
    };
    const onPageHide = (event: PageTransitionEvent): void => {
      if (!event.persisted) {
        releasePreview();
      }
    };
    if (previewId !== undefined) {
      window.addEventListener("pagehide", onPageHide);
    }
    const readRelative = createReadRelative(readRelated, resourceAddress, signal, (address) => {
      resources.add(address);
      addResource(address);
    });
    let url: string | undefined;
    packing = (async () => {
      try {
        if (!interactive && data.byteLength <= MAX_TOTAL_BYTES) {
          const initialHtml = createBasicHtmlDocument(data);
          lifetime.throwIfAborted();
          setFrame({ data, readRelated, interactive, html: initialHtml });
        }
        const bundle = await packHtml(
          data,
          readRelative,
          lifetime,
          interactive,
          previewId === undefined
            ? undefined
            : (image, registrationSignal) =>
                registerPreviewImage(previewId, image.mediaType, image.data, registrationSignal),
        );
        lifetime.throwIfAborted();
        const html = interactive
          ? createHtmlDocument(bundle)
          : createBasicHtmlDocument(data, bundle.assets);
        if (interactive) {
          url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
        }
        setFrame({
          data,
          readRelated,
          interactive,
          html: url ?? html,
          ...(bundle.imageIssue === undefined ? {} : { imageIssue: bundle.imageIssue }),
        });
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
      if (previewId !== undefined) {
        window.removeEventListener("pagehide", onPageHide);
        releasePreview();
      }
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
    registerPreviewImage,
    releasePreviewImages,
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
    <div className={css.body}>
      {frame.imageIssue === undefined ? null : (
        <p className={css.notice} role="status">
          {t(frame.imageIssue === "insecure-context" ? "insecureImages" : "imageUnavailable")}
        </p>
      )}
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
    </div>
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
  registerPreviewImage,
  releasePreviewImages,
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
      registerPreviewImage={registerPreviewImage}
      releasePreviewImages={releasePreviewImages}
    />
  );
}
