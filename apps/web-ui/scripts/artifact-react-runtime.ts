import { build as buildEsbuild } from "esbuild";

const ARTIFACT_REACT_RUNTIME_ENTRY = [
  'import * as React from "react";',
  'import * as ReactDOMClient from "react-dom/client";',
  'import * as ReactJsxRuntime from "react/jsx-runtime";',
  "globalThis.__CODEXHOST_REACT__ = Object.freeze({",
  "  React,",
  "  ReactDOMClient,",
  "  ReactJsxRuntime,",
  "});",
].join("\n");

/**
 * Bundle a minified offline React 19 + ReactDOMClient + JSX runtime IIFE string.
 * Shared by the Vite lazy runtime chunk (`vite.config.ts`) and standalone `dist/artifact-react-runtime.js`
 * emitted for server-side public Artifact sharing (`scripts/build.ts`).
 */
export async function bundleArtifactReactRuntimeIife(resolveDir: string): Promise<string> {
  const result = await buildEsbuild({
    stdin: {
      contents: ARTIFACT_REACT_RUNTIME_ENTRY,
      resolveDir,
      sourcefile: "artifact-react-runtime-entry.js",
      loader: "js",
    },
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["es2020"],
    minify: true,
    legalComments: "none",
    define: {
      "process.env.NODE_ENV": '"production"',
    },
    write: false,
    logLevel: "warning",
  });
  const output = result.outputFiles?.[0]?.text;
  if (typeof output !== "string" || output.trim().length === 0) {
    throw new Error("esbuild produced empty output for artifact-react-runtime IIFE");
  }
  return output;
}
