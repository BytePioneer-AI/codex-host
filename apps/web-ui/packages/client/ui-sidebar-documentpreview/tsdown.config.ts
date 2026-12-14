import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Rolldown, type UserConfig } from "tsdown";
import { clientBundle } from "../tsdown.client.ts";
import { pdfCollections } from "./pdf-collections.ts";

const bundle = clientBundle(
  "@deepseek-ai/dsh-client-ui-sidebar-documentpreview",
  ["lib/types/index.js"],
  {
    clientBanner: (fileName) =>
      fileName.endsWith("client.pdf.js")
        ? pdfLicenseBanner()
        : fileName.endsWith("client.excel.js")
          ? excelLicenseBanner()
          : undefined,
  },
);
const require = createRequire(import.meta.url);
const PLUGIN_ID = "@deepseek-ai/dsh-client-ui-sidebar-documentpreview";
const pdfWorkerSpecifier = "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
const pdfWorkerModule = "\0dsh-pdf-worker-url.mjs";
const excelWorkerSpecifier = "./worker.ts?worker&url";
const excelWorkerModule = "\0dsh-excel-worker-url.mjs";
const lodashCompatPath = join(import.meta.dirname, "src/client/excel/lodash-compat.ts");

/** Emit a self-contained revisioned `/plugins/<id>/<fileName>` URL resolver so lazy chunks stay independent. */
function pluginAssetUrlModule(fileName: string): string {
  return `export default function resolvePluginAssetUrl() {
  const scope = globalThis;
  const rows =
    scope.__ModuleLoader__?.manifest?.modules ??
    scope.__DSH_BOOT__?.entries ??
    scope.__DSH_BOOT__?.modules ??
    [];
  const row = rows.find((entry) => entry.id === ${JSON.stringify(PLUGIN_ID)});
  const query = row?.rev ? "?rev=" + encodeURIComponent(row.rev) : "";
  const relativePath = ${JSON.stringify(`plugins/${PLUGIN_ID}/${fileName}`)} + query;
  const base =
    typeof document !== "undefined" && document.baseURI
      ? document.baseURI
      : typeof location !== "undefined"
        ? location.href
        : undefined;
  return base !== undefined ? new URL(relativePath, base).href : "/" + relativePath;
}`;
}

/** FortuneSheet omits its repository license from the npm payload. */
function excelLicenseBanner(): string {
  const fortune = readFileSync(join(import.meta.dirname, "licenses/FortuneSheet.txt"), "utf8");
  const excel = readFileSync(
    join(dirname(require.resolve("exceljs/package.json")), "LICENSE"),
    "utf8",
  );
  const xml = readFileSync(
    join(dirname(dirname(require.resolve("fast-xml-parser"))), "LICENSE"),
    "utf8",
  );
  const csv = readFileSync(
    join(dirname(require.resolve("papaparse/package.json")), "LICENSE"),
    "utf8",
  );
  const zip = readFileSync(
    join(dirname(require.resolve("fflate/package.json")), "LICENSE"),
    "utf8",
  );
  const xlsRoot = dirname(require.resolve("xlsx"));
  const xls = readdirSync(xlsRoot)
    .filter((name) => /^(LICENSE|NOTICE)(\.|$)/u.test(name))
    .sort()
    .map((name) => readFileSync(join(xlsRoot, name), "utf8"))
    .join("\n");
  return [
    "//! Bundled spreadsheet license notices",
    ...`${fortune}\n${excel}\n${xml}\n${csv}\n${zip}\n${xls}`
      .trimEnd()
      .split("\n")
      .map((line) => `// ${line}`),
  ].join("\n");
}

/** License files for PDF.js and the data split beside its runtime. */
function pdfLicenseFiles(root: string): string[] {
  return [
    "LICENSE",
    ...["cmaps", "standard_fonts", "wasm"].flatMap((directory) =>
      readdirSync(join(root, directory))
        .filter((name) => name.startsWith("LICENSE"))
        .sort()
        .map((name) => `${directory}/${name}`),
    ),
  ];
}

/** Keep every bundled PDF.js license visible in the published client artifact. */
function pdfLicenseBanner(): string {
  const root = dirname(require.resolve("pdfjs-dist/package.json"));
  const notice = pdfLicenseFiles(root)
    .map((name) => `${name}\n\n${readFileSync(join(root, name), "utf8").trimEnd()}`)
    .join("\n\n");
  return [
    "//! Bundled PDF.js license notices",
    ...notice.split("\n").map((line) => `// ${line}`),
  ].join("\n");
}

/** Encode one PDF.js binary asset directory as JSON for its own on-demand lazy chunk. */
function pdfAssetGroup(directory: "cmaps" | "standard_fonts" | "wasm"): string {
  const root = dirname(require.resolve("pdfjs-dist/package.json"));
  return JSON.stringify(
    Object.fromEntries(
      readdirSync(join(root, directory))
        .filter((name) => !name.startsWith("LICENSE"))
        .sort()
        .map((name) => [name, readFileSync(join(root, directory, name)).toString("base64")]),
    ),
  );
}

/** Emit the PDF.js module Worker as a standalone sibling asset rather than inlining it in client.pdf.js. */
const pdfWorker: NonNullable<UserConfig["plugins"]> = [
  {
    name: "dsh-pdf-worker-asset",
    resolveId(source) {
      return source === pdfWorkerSpecifier ? pdfWorkerModule : null;
    },
    load(id) {
      if (id !== pdfWorkerModule) return null;
      const workerPath = require.resolve("pdfjs-dist/legacy/build/pdf.worker.min.mjs");
      this.addWatchFile(workerPath);
      this.emitFile({
        type: "asset",
        fileName: "client.pdf-worker.js",
        source: readFileSync(workerPath),
        originalFileName: workerPath,
      });
      return pluginAssetUrlModule("client.pdf-worker.js");
    },
  },
];

/** Emit a self-contained browser Excel parser Worker as a standalone sibling asset. */
const excelWorker: NonNullable<UserConfig["plugins"]> = [
  {
    name: "dsh-excel-worker-asset",
    resolveId(source) {
      return source === excelWorkerSpecifier ? excelWorkerModule : null;
    },
    async load(id) {
      if (id !== excelWorkerModule) return null;
      const parent = this;
      const workerEntry = join(import.meta.dirname, "src/client/excel/worker.ts");
      const worker = await Rolldown.rolldown({
        input: workerEntry,
        platform: "browser",
        resolve: { mainFields: ["browser", "module", "main"], aliasFields: [["browser"]] },
        transform: { define: { "process.env.NODE_ENV": JSON.stringify("production") } },
        plugins: [
          {
            name: "dsh-excel-worker-dependencies",
            async resolveId(source, importer) {
              // The outer build's license analysis must also see imports built into the Worker asset.
              if (importer?.startsWith(join(import.meta.dirname, "src")) && !source.startsWith("."))
                await parent.resolve(source, importer);
              return null;
            },
          },
        ],
      });
      try {
        const result = await worker.generate({ format: "iife", minify: true });
        const chunk = result.output[0];
        if (chunk?.type !== "chunk")
          throw new Error("Excel parser did not emit a JavaScript chunk");
        for (const path of Object.keys(chunk.modules)) this.addWatchFile(path);
        this.emitFile({
          type: "asset",
          fileName: "client.excel-worker.js",
          source: chunk.code,
          originalFileName: workerEntry,
        });
        return pluginAssetUrlModule("client.excel-worker.js");
      } finally {
        await worker.close();
      }
    },
  },
];

/** Redirect bare `lodash` imports inside FortuneSheet to the targeted compat shim. */
const excelLodashCompat: NonNullable<UserConfig["plugins"]> = [
  {
    name: "dsh-excel-lodash-compat",
    resolveId(source) {
      return source === "lodash" ? lodashCompatPath : null;
    },
  },
];

export default (options: Parameters<typeof bundle>[0]): UserConfig[] =>
  bundle(options).map((config) =>
    config.name?.endsWith("/client") === true
      ? {
          ...config,
          inputOptions: {
            ...config.inputOptions,
            resolve: {
              ...config.inputOptions?.resolve,
              mainFields: ["browser", "module", "main"],
              aliasFields: [["browser"]],
            },
          },
          plugins: [config.plugins, pdfCollections, pdfWorker, excelWorker, excelLodashCompat],
          define: {
            ...config.define,
            __DSH_PDFJS_CMAPS__: JSON.stringify(pdfAssetGroup("cmaps")),
            __DSH_PDFJS_STANDARD_FONTS__: JSON.stringify(pdfAssetGroup("standard_fonts")),
            __DSH_PDFJS_WASM__: JSON.stringify(pdfAssetGroup("wasm")),
          },
        }
      : config,
  );
