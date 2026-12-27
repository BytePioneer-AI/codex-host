/** Static HTML in an opaque iframe without scripts or parent application access. */
import { useEffect, useState, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { DocumentPreviewProps } from "../document/contract.ts";
import { hostFileOf } from "../rpc.ts";
import { createBasicHtmlDocument, type HtmlPreview } from "./basic-document.ts";
import { watchImageLinks, type ImageWatch } from "./image-links.ts";
import type {} from "./locales.ts";
import css from "./HtmlBody.module.css";

export type HtmlBodyInjected = Pick<HtmlPreview, "read"> & ImageWatch;
export type HtmlBodyProps = DocumentPreviewProps & PropsLocale<"documentHtml"> & HtmlBodyInjected;

interface Frame {
  readonly address: string;
  readonly data: Uint8Array<ArrayBuffer>;
  readonly html: string | undefined;
}

/** Load the document first, then replace it once if local images were embedded. */
export function HtmlBody({
  content,
  resourceAddress: address,
  read,
  changes,
  stat,
  $stream,
  useTabInfo,
  addResource,
  setResources,
  t,
  loading,
}: HtmlBodyProps & { readonly loading: ReactNode }): ReactNode {
  const { tab } = useTabInfo();
  const data = content.kind === "bytes" ? content.data : undefined;
  const absolutePath = content.kind === "bytes" ? content.absolutePath : undefined;
  const changed = content.kind === "bytes" ? content.changed : undefined;
  const [frame, setFrame] = useState<Frame>();
  useEffect(() => {
    if (!data) {
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([tab.signal, controller.signal]);
    const resources = new Set<string>();
    const references = new Map<string, string>();
    const show = (html: string | undefined) => {
      if (!signal.aborted) {
        setFrame({ address, data, html });
      }
    };
    void createBasicHtmlDocument(data, {
      address,
      read,
      signal,
      show,
      addResource: (resource, version, path) => {
        resources.add(resource);
        addResource(resource, version);
        if (path) {
          references.set(path, resource);
        }
      },
    })
      .then(show, () => show(undefined))
      .finally(() => {
        if (!signal.aborted) {
          setResources([...resources]);
          if (absolutePath && changed) {
            watchImageLinks(
              { $stream, stat, changes },
              hostFileOf(address).sessionId,
              absolutePath,
              references,
              signal,
              changed,
            );
          }
        }
      });
    return () => controller.abort();
  }, [
    data,
    address,
    read,
    tab.signal,
    addResource,
    setResources,
    absolutePath,
    changed,
    stat,
    changes,
  ]);

  if (!data) {
    return null;
  }
  if (frame?.data !== data || frame.address !== address) {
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
      name={`dsh-sidebar-html-${tab.id}`}
      className={css.frame}
      srcDoc={frame.html}
      sandbox=""
      title={t("frame")}
      data-html-preview
    />
  );
}
