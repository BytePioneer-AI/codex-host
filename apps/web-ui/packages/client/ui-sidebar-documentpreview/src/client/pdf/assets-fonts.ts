/** Lazy chunk carrying PDF.js standard font binaries (loaded only when a PDF requests one). */
declare const __DSH_PDFJS_STANDARD_FONTS__: string | undefined;

export const pdfStandardFonts: Readonly<Record<string, string>> =
  typeof __DSH_PDFJS_STANDARD_FONTS__ === "string"
    ? (JSON.parse(__DSH_PDFJS_STANDARD_FONTS__) as Record<string, string>)
    : {};
