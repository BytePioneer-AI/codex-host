/** Local handoff for a PDF that the in-app viewer could not display. */
import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";

/** Offer only previously authorized PDF bytes, including Office print output. */
export function OpenPdf({
  data,
  t,
}: PropsLocale<"sidebarPdf"> & {
  readonly data: Uint8Array<ArrayBuffer>;
}): ReactNode {
  const href = useRef<string>();
  useEffect(
    () => () => {
      if (href.current) URL.revokeObjectURL(href.current);
      href.current = undefined;
    },
    [data],
  );
  if (new TextDecoder().decode(data.subarray(0, 5)) !== "%PDF-") return null;
  return (
    <Button
      size="sm"
      onClick={() => {
        href.current ??= URL.createObjectURL(new Blob([data], { type: "application/pdf" }));
        window.open(href.current, "_blank", "noopener,noreferrer");
      }}
    >
      {t("openPdf")}
    </Button>
  );
}
