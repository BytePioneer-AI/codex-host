/** One retained Markdown renderer over the document owner's accumulated text. */
import { lazy, Suspense, useMemo } from "react";
import type { ReactNode } from "react";
import {
  MarkdownText,
  type MarkdownLabels,
  type MarkdownPathImages,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { DocumentPreviewProps } from "../document/contract.ts";
import { hostFileOf } from "../rpc.ts";
import { splitFrontmatter } from "./frontmatter.ts";
import type { FrontmatterFieldsProps } from "./frontmatter-fields.tsx";
import { markdownImageUrl } from "./path-images.ts";
import type {} from "./locales.ts";
import css from "./MarkdownBody.module.css";

/** Show the verbatim frontmatter when the field-list chunk cannot load. */
function FrontmatterFallback({ fallback }: FrontmatterFieldsProps): ReactNode {
  return fallback;
}

const FrontmatterFields = lazy(() =>
  import("./frontmatter-fields.tsx").then(
    (module) => ({ default: module.FrontmatterFields }),
    // The failed chunk only removes the field layout; the body and verbatim metadata stay usable.
    () => ({ default: FrontmatterFallback }),
  ),
);

/** Standard document inputs and this implementation's locale. */
export type MarkdownBodyProps = DocumentPreviewProps & PropsLocale<"documentMarkdown">;

/**
 * Render one accumulated document; EOF completes the primitive's full parse.
 * A leading YAML frontmatter block renders as a field list instead of Markdown; its
 * verbatim source stands in while the field-list chunk loads or when it fails.
 * @param props - owner-loaded contents and localized primitive labels.
 * @returns Markdown content, or nothing for a non-text delivery.
 */
export function MarkdownBody({
  content,
  resourceAddress,
  useResource,
  t,
}: MarkdownBodyProps): ReactNode {
  const absolutePath = useResource<"file">(resourceAddress).value?.absolutePath;
  const sessionId = useMemo(() => {
    try {
      return hostFileOf(resourceAddress).sessionId;
    } catch {
      return undefined;
    }
  }, [resourceAddress]);
  const pathImages = useMemo<MarkdownPathImages>(
    () => ({
      resolve: (value) => markdownImageUrl(document.baseURI, absolutePath, value, sessionId),
    }),
    [absolutePath, sessionId],
  );
  const copyLabel = t("code.copy");
  const copiedLabel = t("code.copied");
  const footnotes = t("footnotes");
  const codeLabel = t("codeBlock.title");
  const wrapLabel = t("codeBlock.wrap");
  const unwrapLabel = t("codeBlock.unwrap");
  const expand = t("markdown.mermaid.expand");
  const close = t("markdown.mermaid.close");
  const zoomIn = t("markdown.mermaid.zoomIn");
  const zoomOut = t("markdown.mermaid.zoomOut");
  const fit = t("markdown.mermaid.fit");
  const download = t("markdown.mermaid.download");
  const downloading = t("markdown.mermaid.downloading");
  const downloadFailed = t("markdown.mermaid.downloadFailed");
  const diagram = t("markdown.mermaid.diagram");
  const source = t("markdown.mermaid.source");
  const failed = t("markdown.mermaid.failed");
  const labels = useMemo<MarkdownLabels>(
    () => ({
      code: { copyLabel, copiedLabel, toolbarLabels: { codeLabel, wrapLabel, unwrapLabel } },
      footnotes,
      mermaid: {
        diagram,
        source,
        failed,
        expand,
        close,
        zoomIn,
        zoomOut,
        fit,
        download,
        downloading,
        downloadFailed,
      },
    }),
    [
      copyLabel,
      copiedLabel,
      footnotes,
      codeLabel,
      wrapLabel,
      unwrapLabel,
      diagram,
      source,
      failed,
      expand,
      close,
      zoomIn,
      zoomOut,
      fit,
      download,
      downloading,
      downloadFailed,
    ],
  );
  const text = content.kind === "text" ? content.text : "";
  const split = useMemo(() => splitFrontmatter(text), [text]);
  if (content.kind !== "text") return null;
  return (
    <div className={css.document} data-document-markdown>
      <div className={css.paper}>
        {split === undefined ? null : <FrontmatterBox source={split.source} />}
        <div className={css.prose}>
          <MarkdownText
            text={split?.body ?? text}
            streaming={!content.eof}
            labels={labels}
            pathImages={pathImages}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * Frame one frontmatter block and choose its field list or verbatim source.
 * @param props - YAML between the frontmatter delimiters.
 * @returns the metadata box; it collapses when the document has no content.
 */
function FrontmatterBox({ source }: { source: string }): ReactNode {
  const verbatim = <pre className={css.frontmatterSource}>{source}</pre>;
  return (
    <div className={css.frontmatter} data-document-frontmatter>
      <Suspense fallback={verbatim}>
        <FrontmatterFields source={source} fallback={verbatim} />
      </Suspense>
    </div>
  );
}
