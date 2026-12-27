/** Read-only source views for caller-supplied text. The owner loads pages and drives navigation. */
import type { ReactNode, Ref } from "react";
import clsx from "clsx";
import {
  CodeBlock,
  languageForPath,
  type CodeToolbarLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { linesOf, type DocumentTextPage } from "./text/lines.ts";
import plain from "./text/TextBody.module.css";
import codeStyles from "./code/CodeBody.module.css";

export { scrollToLine, type DocumentTextPage } from "./text/lines.ts";

export interface DocumentTextPreviewProps {
  /** Loaded pages in source order, with 1-based offsets. */
  readonly pages: readonly DocumentTextPage[];
  readonly wrap: boolean;
  /** Highlight this line. Call scrollToLine on the enclosing scrollport to reveal it. */
  readonly targetLine?: number | undefined;
}

/** Display plain source without collapsing empty lines or adding a nested scrollport. */
export function DocumentTextPreview({
  pages,
  wrap,
  targetLine,
}: DocumentTextPreviewProps): ReactNode {
  return (
    <div className={plain.textDocument} data-textpreview-plain data-wrap={wrap}>
      {pages.map((page) => (
        <pre key={page.offset} className={plain.page} data-textpreview-page={page.offset}>
          {linesOf(page).map((text, index) => {
            const number = page.offset + index;
            return (
              <div
                key={number}
                className={clsx(plain.line, number === targetLine && plain.lineTarget)}
                data-textpreview-line={number}
                data-textpreview-target={number === targetLine ? number : undefined}
              >
                {text}
                {"\n"}
              </div>
            );
          })}
        </pre>
      ))}
    </div>
  );
}

export interface DocumentCodePreviewProps {
  /** File name or path used only to choose a highlighting grammar. */
  readonly path: string;
  /** Accumulated source starting at line 1. */
  readonly text: string;
  readonly streaming?: boolean | undefined;
  readonly wrap: boolean;
  /** The code content scrolls independently of its toolbar. */
  readonly scrollportRef?: Ref<HTMLDivElement> | undefined;
  readonly labels: CodeToolbarLabels & { readonly copyLabel: string; readonly copiedLabel: string };
}

/** Keep one CodeBlock mounted as source pages arrive. */
export function DocumentCodePreview({
  path,
  text,
  streaming,
  wrap,
  scrollportRef,
  labels,
}: DocumentCodePreviewProps): ReactNode {
  return (
    <div className={codeStyles.renderer} data-code-preview data-wrap={wrap}>
      <CodeBlock
        className={codeStyles.code}
        contentRef={scrollportRef}
        code={text}
        lang={languageForPath(path)}
        streaming={streaming}
        wrap={wrap}
        lineNumbers
        copyLabel={labels.copyLabel}
        copiedLabel={labels.copiedLabel}
        toolbarLabels={labels}
      />
    </div>
  );
}
