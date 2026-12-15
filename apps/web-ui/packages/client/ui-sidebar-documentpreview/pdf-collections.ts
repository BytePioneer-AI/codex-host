import { fileURLToPath } from "node:url";

const collections = fileURLToPath(
  new URL("./src/client/pdf/collections.ts", import.meta.url),
).replaceAll("\\", "/");

/**
 * The isolated worker uses the upstream compatibility build. In the window use
 * the regular ESM build: the legacy build installs polyfills in the whole app.
 * Scope the two constructors to PDF.js in both client bundlers.
 */
export const pdfCollections = {
  name: "dsh-pdf-collections",
  transform(code: string, id: string) {
    if (!/\/pdfjs-dist\/(?:build\/pdf|web\/pdf_viewer)\.mjs$/u.test(id.replaceAll("\\", "/")))
      return;
    const bindings = "import { PreviewMap as Map, PreviewWeakMap as WeakMap } from ";
    return { code: bindings + JSON.stringify(collections) + ";\n" + code, map: null };
  },
};
