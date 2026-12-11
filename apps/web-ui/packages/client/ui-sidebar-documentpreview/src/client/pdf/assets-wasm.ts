/** Lazy chunk carrying PDF.js WASM decoders (loaded only when a PDF needs JPEG2000/JBIG2/ICC). */
declare const __DSH_PDFJS_WASM__: string | undefined;

export const pdfWasm: Readonly<Record<string, string>> =
  typeof __DSH_PDFJS_WASM__ === "string"
    ? (JSON.parse(__DSH_PDFJS_WASM__) as Record<string, string>)
    : {};
