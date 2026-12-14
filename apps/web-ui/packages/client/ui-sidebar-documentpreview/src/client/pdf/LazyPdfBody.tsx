/** Load the PDF renderer only after a PDF body is mounted. */
import { lazy, Suspense, type ReactNode } from "react";
import { LoadingIndicator } from "../LoadingIndicator.tsx";
import type { PdfBodyProps } from "./pdf.tsx";

import { OpenPdf } from "./OpenPdf.tsx";
import css from "./PdfBody.module.css";

function Unavailable({ content, t }: PdfBodyProps): ReactNode {
  return (
    <div className={css.status} role="alert">
      <span>{t("viewerFailed")}</span>
      {content.kind === "bytes" && <OpenPdf data={content.data} t={t} />}
    </div>
  );
}

const LoadedPdfBody = lazy(async () => {
  try {
    return { default: (await import("./pdf.tsx")).PdfBody };
  } catch {
    return { default: Unavailable };
  }
});

/**
 * Suspend while the package-local PDF chunk arrives.
 * @param props - PDF body props supplied by the document slot.
 * @returns the deferred PDF renderer.
 */
export function LazyPdfBody(props: PdfBodyProps): ReactNode {
  const loading = <LoadingIndicator label={props.t("loading")} />;
  return (
    <Suspense fallback={loading}>
      <LoadedPdfBody {...props} loading={loading} />
    </Suspense>
  );
}
