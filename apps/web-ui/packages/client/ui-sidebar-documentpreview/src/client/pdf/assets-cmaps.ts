/** Lazy chunk carrying PDF.js CMap tables (loaded only when a PDF requests a CMap). */
declare const __DSH_PDFJS_CMAPS__: string | undefined;

export const pdfCmaps: Readonly<Record<string, string>> =
  typeof __DSH_PDFJS_CMAPS__ === "string"
    ? (JSON.parse(__DSH_PDFJS_CMAPS__) as Record<string, string>)
    : {};
