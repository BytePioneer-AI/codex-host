/** Plain source display for files without a more specific document renderer. */
import type { ReactNode } from "react";
import type { DocumentPreviewProps } from "../document/contract.ts";
import { DocumentTextPreview } from "../SourcePreview.tsx";

/** @param props - document contents and standard tab information. @returns source lines with navigation targets. */
export function TextBody({ content, useTabInfo, wrap }: DocumentPreviewProps): ReactNode {
  const { tab } = useTabInfo();
  const params = tab.navigation.params;
  const target = params !== undefined && "line" in params ? params.line : undefined;
  if (content.kind !== "text") return null;
  return <DocumentTextPreview pages={content.pages} wrap={wrap} targetLine={target} />;
}
