/** Load the spreadsheet renderer only when a supported workbook is opened. */
import { lazy, Suspense, useEffect, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { DocumentPreviewProps } from "../document/contract.ts";
import { excelFormat, type ExcelFormat } from "./format.ts";
import type { ExcelLimits } from "./model.ts";
import { hostFileOf } from "../rpc.ts";
import { LoadingIndicator } from "../LoadingIndicator.tsx";
import common from "../TextPreview.module.css";

/** Document input plus parser limits and localized copy. */
export type ExcelBodyProps = DocumentPreviewProps &
  PropsLocale<"sidebarExcel"> & { readonly limits: ExcelLimits };

/** Lazily loaded renderer input with the parser choice and main-bundle loading content. */
export type LoadedExcelBodyProps = ExcelBodyProps & {
  readonly format: ExcelFormat;
  readonly loading: ReactNode;
  readonly unavailable: ReactNode;
};

/** Renderer startup failure. Report malformed or oversized workbooks in the normal viewer. */
function Unavailable({
  t,
  fallbackTo,
  format,
}: Pick<LoadedExcelBodyProps, "t" | "fallbackTo" | "format">): ReactNode {
  useEffect(() => {
    if (
      (format === "xlsx" || format === "xls") &&
      window.matchMedia("(max-width: 640px), (pointer: coarse)").matches
    ) {
      fallbackTo?.("@deepseek-ai/dsh-client-ui-sidebar-documentpreview/office");
    }
  }, [format, fallbackTo]);
  return t("unavailable");
}

const LoadedExcelBody = lazy(async () => {
  try {
    return { default: (await import("./excel.tsx")).ExcelBody };
  } catch {
    return {
      default: ({ unavailable }: LoadedExcelBodyProps) => (
        <div className={common.empty} role="alert">
          {unavailable}
        </div>
      ),
    };
  }
});

/**
 * Load the browser spreadsheet renderer for every registered format.
 * @param props - Complete file bytes and standard document seats.
 * @returns Localized loading state or Excel preview.
 */
export function LazyExcelBody(props: ExcelBodyProps): ReactNode {
  const format = excelFormat(hostFileOf(props.resourceAddress).path);
  const loading = <LoadingIndicator label={props.t("loading")} />;
  return (
    <Suspense fallback={loading}>
      <LoadedExcelBody
        {...props}
        format={format}
        loading={loading}
        unavailable={<Unavailable {...props} format={format} />}
      />
    </Suspense>
  );
}
