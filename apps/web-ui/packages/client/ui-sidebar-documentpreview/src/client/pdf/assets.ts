/** Build-owned, same-version PDF.js resources; worker is externalized and binary assets load lazily per kind. */
import pdfWorkerAsset from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

/**
 * Resolve the standalone PDF.js module Worker asset URL.
 * In Vite ESM builds this resolves to the emitted hashed `.mjs` asset;
 * in CJS plugin builds it resolves to the revisioned sibling `client.pdf-worker.js` asset.
 */
export function resolvePdfWorkerUrl(): string {
  return typeof pdfWorkerAsset === "function" ? pdfWorkerAsset() : pdfWorkerAsset;
}

/** Resource kinds used by PDF.js 6's BinaryDataFactory requests. */
export type PdfAssetKind = "cMapUrl" | "standardFontDataUrl" | "wasmUrl";

/** Original filenames mapped to base64, in the same PDF.js version as the worker. */
export type PdfAssetMap = Readonly<Record<PdfAssetKind, Readonly<Record<string, string>>>>;

/** Public methods required by PDF.js's BinaryDataFactory option. */
export interface PdfBinaryDataFactory {
  /** @param request - PDF.js resource kind and exact filename. @returns independent transferable resource bytes. */
  fetch(request: { readonly kind: PdfAssetKind; readonly filename: string }): Promise<Uint8Array>;
}

const loadedGroups = new Map<PdfAssetKind, Promise<Readonly<Record<string, string>>>>();

function loadPdfAssetGroup(kind: PdfAssetKind): Promise<Readonly<Record<string, string>>> {
  const cached = loadedGroups.get(kind);
  if (cached !== undefined) return cached;
  const pending = (
    kind === "cMapUrl"
      ? import("./assets-cmaps.ts").then((module) => module.pdfCmaps)
      : kind === "standardFontDataUrl"
        ? import("./assets-fonts.ts").then((module) => module.pdfStandardFonts)
        : import("./assets-wasm.ts").then((module) => module.pdfWasm)
  ).catch((error: unknown) => {
    loadedGroups.delete(kind);
    throw error;
  });
  loadedGroups.set(kind, pending);
  return pending;
}

/**
 * Capture this build's binary assets without network fallbacks.
 * When `assets` is omitted, each resource group (`cMapUrl`, `standardFontDataUrl`, `wasmUrl`)
 * is fetched lazily from its own on-demand chunk only if a PDF actually requests it.
 * @param assets - optional pre-supplied base64 resources (used by tests or custom hosts).
 * @returns the constructor passed to PDF.js getDocument.
 */
export function createPdfBinaryDataFactory(assets?: PdfAssetMap): new () => PdfBinaryDataFactory {
  return class implements PdfBinaryDataFactory {
    async fetch({
      kind,
      filename,
    }: {
      readonly kind: PdfAssetKind;
      readonly filename: string;
    }): Promise<Uint8Array> {
      const files = assets !== undefined ? assets[kind] : await loadPdfAssetGroup(kind);
      const data = Object.hasOwn(files, filename) ? files[filename] : undefined;
      if (data === undefined) throw new Error(`PDF.js asset is not bundled: ${kind}/${filename}`);
      return Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
    }
  };
}
