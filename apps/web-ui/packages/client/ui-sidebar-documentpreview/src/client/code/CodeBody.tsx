/** Incrementally highlighted source; the document owner supplies the accumulated text and wrap preference. */
import type { ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { parseFileAddress } from "@deepseek-ai/dsh-util-workspace-path";
import type { DocumentPreviewProps } from "../document/contract.ts";
import { DocumentCodePreview } from "../SourcePreview.tsx";
import type {} from "./locales.ts";

/** Document owner props and this renderer's localized controls. */
export type CodeBodyProps = DocumentPreviewProps & PropsLocale<"sidebarCodePreview">;

/** @param props - accumulated document contents and framework props. @returns one stable CodeBlock, or no body for byte contents. */
export function CodeBody({
  resourceAddress,
  content,
  wrap,
  scrollportRef,
  t,
}: CodeBodyProps): ReactNode {
  if (content.kind !== "text") return null;
  const file = parseFileAddress(resourceAddress);
  if (file === undefined)
    throw new Error(`ui-sidebar-documentpreview: not a file address "${resourceAddress}"`);
  return (
    <DocumentCodePreview
      path={file.path}
      text={content.text}
      streaming={!content.eof}
      wrap={wrap}
      scrollportRef={scrollportRef}
      labels={{
        copyLabel: t("copy"),
        copiedLabel: t("copied"),
        codeLabel: t("codeBlock.title"),
        wrapLabel: t("codeBlock.wrap"),
        unwrapLabel: t("codeBlock.unwrap"),
      }}
    />
  );
}
