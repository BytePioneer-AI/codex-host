/** Load the HTML preview renderer and DOMPurify only after an HTML body is mounted. */
import { lazy, Suspense, type ReactNode } from "react";
import { LoadingIndicator } from "../LoadingIndicator.tsx";
import type { HtmlBodyProps } from "./HtmlBody.tsx";
import { createReadHtmlRelative } from "./read-relative.ts";

const LoadedHtmlBody = lazy(async () => ({ default: (await import("./HtmlBody.tsx")).HtmlBody }));

/**
 * Suspend while the package-local HTML preview chunk arrives.
 * @param props - HTML body props supplied by the document slot.
 * @returns the deferred HTML renderer.
 */
export function LazyHtmlBody(props: HtmlBodyProps): ReactNode {
  const loading = <LoadingIndicator label={props.t("loading")} />;
  return (
    <Suspense fallback={loading}>
      <LoadedHtmlBody {...props} loading={loading} createReadRelative={createReadHtmlRelative} />
    </Suspense>
  );
}
