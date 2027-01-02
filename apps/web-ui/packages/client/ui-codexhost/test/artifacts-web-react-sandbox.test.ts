// @vitest-environment jsdom
import React from "react";
import * as ReactJsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasInlineJsxScript,
  isReactWebEntryPath,
  transpileJsxToJs,
} from "../src/client/artifacts/viewer/web-jsx-transpiler.ts";
import {
  ARTIFACT_REACT_RUNTIME_URL,
  loadArtifactReactRuntimeSource,
  setArtifactReactRuntimeLoaderForTest,
  setArtifactReactRuntimeSourceForTest,
} from "../src/client/artifacts/viewer/web-react-sandbox.ts";
import {
  ARTIFACT_WEB_FRAME_CHANNEL,
  ARTIFACT_WEB_SANDBOX_CSP,
  buildArtifactWebSrcDoc,
  injectArtifactWebHead,
} from "../src/client/artifacts/viewer/web-sandbox.ts";

function toBytes(text: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(text);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

function decodePackedSrcDocHtml(srcDoc: string): string {
  const match = /JSON\.parse\(text\("([^"]+)"\)\)/u.exec(srcDoc);
  expect(match).not.toBeNull();
  const payloadJson = Buffer.from(match![1]!, "base64").toString("utf8");
  const parsed = JSON.parse(payloadJson) as { html: string };
  return parsed.html;
}

function executeTranspiledModules(
  files: Readonly<Record<string, string>>,
  entry: string,
): Record<string, unknown> {
  const compiled = new Map<string, string>();
  for (const [filePath, source] of Object.entries(files)) {
    if (filePath.endsWith(".json")) {
      compiled.set(filePath, `__module.exports = ${source};`);
    } else if (filePath.endsWith(".css")) {
      compiled.set(filePath, "");
    } else {
      compiled.set(filePath, transpileJsxToJs(source, filePath).code);
    }
  }

  const cache = new Map<string, { exports: Record<string, unknown> }>();
  const makeRequire =
    (fromPath: string) =>
    (spec: string): unknown => {
      if (spec === "react") return React;
      if (spec === "react/jsx-runtime" || spec === "react/jsx-dev-runtime") return ReactJsxRuntime;
      let target = spec;
      if (spec.startsWith("./") || spec.startsWith("../")) {
        const base = fromPath.split("/").slice(0, -1);
        for (const seg of spec.split("/")) {
          if (seg === "" || seg === ".") continue;
          if (seg === "..") base.pop();
          else base.push(seg);
        }
        const joined = base.join("/");
        const candidates = [
          joined,
          `${joined}.tsx`,
          `${joined}.ts`,
          `${joined}.jsx`,
          `${joined}.js`,
          `${joined}.json`,
        ];
        target = candidates.find((c) => compiled.has(c)) ?? joined;
      }
      const cached = cache.get(target);
      if (cached) return cached.exports;
      const code = compiled.get(target);
      if (code === undefined) {
        throw new Error(`Missing test module: ${spec} (resolved: ${target})`);
      }
      const mod = { exports: {} as Record<string, unknown> };
      cache.set(target, mod);
      const fn = new Function("__require", "__exports", "__module", code) as (
        req: (s: string) => unknown,
        exp: Record<string, unknown>,
        m: { exports: Record<string, unknown> },
      ) => void;
      fn(makeRequire(target), mod.exports, mod);
      return mod.exports;
    };

  return makeRequire(entry)(entry) as Record<string, unknown>;
}

afterEach(() => {
  setArtifactReactRuntimeSourceForTest(null);
  vi.restoreAllMocks();
});

describe("web-jsx-transpiler detection and real React execution", () => {
  it("detects React entry paths and inline JSX/TSX/Babel scripts accurately", () => {
    expect(isReactWebEntryPath("App.tsx")).toBe(true);
    expect(isReactWebEntryPath("src/Dashboard.jsx")).toBe(true);
    expect(isReactWebEntryPath("Widget.TSX?v=2")).toBe(true);
    expect(isReactWebEntryPath("index.html")).toBe(false);
    expect(isReactWebEntryPath("utils.ts")).toBe(false);

    expect(hasInlineJsxScript('<script type="text/jsx">const a = <div/>;</script>')).toBe(true);
    expect(hasInlineJsxScript("<script type='text/tsx'>const a: number = 1;</script>")).toBe(true);
    expect(hasInlineJsxScript('<script data-presets="react" type="text/babel">1</script>')).toBe(
      true,
    );
    expect(hasInlineJsxScript('<script type="text/javascript">const a = 1;</script>')).toBe(false);
    expect(
      hasInlineJsxScript('<!-- <script type="text/jsx">ignored</script> --><div>hi</div>'),
    ).toBe(false);
  });

  it("transpiles complex TSX with interfaces, generics, spreads, fragments, ternaries, and renders accurately via real React", () => {
    const complexTsx = `
import React, { useState, useMemo, type ReactNode } from "react";
import type { NonExistentType } from "./never-loaded-types";

interface MetricRow {
  id: string;
  label: string;
  score: number;
  featured?: boolean;
}

type StatusKind =
  | "ok"
  | "warn"
  | "error";

const PRESETS = ["alpha", "beta"] as const;
const CONFIG = { title: "Latency & Throughput", threshold: 80 } satisfies {
  title: string;
  threshold: number;
};

const Icons = {
  Star: ({ size }: { size: number }): ReactNode => (
    <span data-icon="star" data-size={size}>★</span>
  ),
};

const pickTop = <T extends { id: string; score: number }>(
  items: readonly T[],
  minScore: number,
): T[] => items.filter((item: T): boolean => item.score >= minScore && item.score < 101);

function RowCard({
  label,
  score,
  featured = false,
  ...rest
}: MetricRow & { "data-idx": number }): ReactNode {
  const status: StatusKind = score >= 90 ? "ok" : score >= 80 ? "warn" : "error";
  const slugPattern = /^[a-z]+\\/[0-9]+$/iu;
  const tag = \`\${label.toLowerCase()}/\${score}\`;
  return (
    <li className={featured ? "row featured" : "row"} data-status={status} {...rest}>
      {/* JSX comment must not appear in output */}
      <strong>{label}</strong>
      <span>{score}%</span>
      {slugPattern.test(tag) ? <em>valid</em> : null}
      {featured ? <Icons.Star size={14} /> : null}
    </li>
  );
}

export default function App() {
  const [minScore, setMinScore] = useState<number>(CONFIG.threshold);
  const rows = useMemo<MetricRow[]>(
    () => [
      { id: "r1", label: "Gateway", score: 96, featured: true },
      { id: "r2", label: "Indexer", score: 84 },
      { id: "r3", label: "Legacy", score: 52 },
    ],
    [],
  );
  const visible = pickTop<MetricRow>(rows, minScore);
  const ratio = (visible.length / rows.length) * 100;

  return (
    <>
      <header className="hdr">
        <h1>{CONFIG.title} &rarr; {PRESETS[0]}</h1>
        <button type="button" disabled onClick={() => setMinScore((n: number) => n + 1)}>
          Filter ({visible.length}/{rows.length})
        </button>
      </header>
      <main data-ratio={Math.round(ratio)}>
        {visible.length < 5 ? (
          <ul>
            {visible.map((row: MetricRow, idx: number) => (
              <RowCard key={row.id} data-idx={idx} {...row} />
            ))}
          </ul>
        ) : (
          <p>Too many rows</p>
        )}
      </main>
    </>
  );
}
`;

    const transpiled = transpileJsxToJs(complexTsx, "App.tsx");
    expect(transpiled.imports).toEqual(["react"]);
    expect(transpiled.code).not.toContain("never-loaded-types");
    expect(transpiled.code).not.toContain("interface MetricRow");

    const exportsObj = executeTranspiledModules({ "App.tsx": complexTsx }, "App.tsx");
    const App = exportsObj.default as React.ComponentType;
    expect(typeof App).toBe("function");

    const html = renderToStaticMarkup(React.createElement(App));
    expect(html).toContain("<h1>Latency &amp; Throughput → alpha</h1>");
    expect(html).toContain('<button type="button" disabled="">Filter (2/3)</button>');
    expect(html).toContain('data-ratio="67"');
    expect(html).toContain('class="row featured" data-status="ok" data-idx="0"');
    expect(html).toContain("<strong>Gateway</strong><span>96%</span><em>valid</em>");
    expect(html).toContain('<span data-icon="star" data-size="14">★</span>');
    expect(html).toContain('class="row" data-status="warn" data-idx="1"');
    expect(html).toContain("<strong>Indexer</strong><span>84%</span><em>valid</em>");
    expect(html).not.toContain("Legacy");
    expect(html).not.toContain("JSX comment");
  });

  it("supports modern JSX without explicit React import, class components with generics, and multi-file relative imports", () => {
    const files: Record<string, string> = {
      "data/meta.json": JSON.stringify({ appName: "Offline Metrics", version: 2 }),
      "styles.css": ".panel { padding: 12px; }",
      "components/StatBox.tsx": `
import { Component } from "react";

interface StatProps {
  label: string;
  value: number;
}
interface StatState {
  highlighted: boolean;
}

export class StatBox extends Component<StatProps, StatState> {
  state: StatState = { highlighted: true };

  formatValue(n: number): string {
    return \`#\${n}\`;
  }

  render() {
    return (
      <div className={this.state.highlighted ? "stat active" : "stat"}>
        <span>{this.props.label}</span>
        <b>{this.formatValue(this.props.value)}</b>
      </div>
    );
  }
}
`,
      "App.tsx": `
import "./styles.css";
import meta from "./data/meta.json";
import { StatBox } from "./components/StatBox";

export function App() {
  return (
    <section className="panel" data-ver={meta.version}>
      <h2>{meta.appName}</h2>
      <StatBox label="Active Nodes" value={12} />
    </section>
  );
}
`,
    };

    const exportsObj = executeTranspiledModules(files, "App.tsx");
    const App = exportsObj.App as React.ComponentType;
    expect(typeof App).toBe("function");

    const html = renderToStaticMarkup(React.createElement(App));
    expect(html).toBe(
      '<section class="panel" data-ver="2"><h2>Offline Metrics</h2><div class="stat active"><span>Active Nodes</span><b>#12</b></div></section>',
    );
  });
});

describe("buildArtifactWebSrcDoc offline React/JSX sandbox integration", () => {
  it.each([
    ["App.tsx", 'import "./Panel";', "Widget.tsx"],
    ["index.html", '<script type="text/jsx">import "./Widget.tsx";</script>', "Widget.tsx"],
    ["index.html", '<img src="./chart.png">', "chart.png"],
    ["index.html", '<link rel="stylesheet" href="./css/theme.css">', "css/font.woff2"],
    ["index.html", '<img src="small.png"><img src="large.png">', "byte limit"],
  ])(
    "rejects incomplete downloads but allows preview for %s with %s",
    async (entryPath, source, reason) => {
      setArtifactReactRuntimeSourceForTest("/* mock-runtime */");
      const pack = (mountGeneration: number | null) =>
        buildArtifactWebSrcDoc({
          entryHtmlBytes: toBytes(source),
          entryPath,
          mountGeneration,
          initialTheme: { colorScheme: "light", vars: {} },
          readRelativeFile: async (path) => {
            if (path === "Panel.tsx") return toBytes('import "./Widget.tsx";');
            if (path === "css/theme.css") return toBytes("@font-face{src:url(./font.woff2)}");
            if (path === "small.png") return new Uint8Array(1);
            if (path === "large.png") return new Uint8Array(12 * 1024 * 1024);
            throw new Error(`Incomplete web artifact asset: ${path}`);
          },
          signal: new AbortController().signal,
        });

      await expect(pack(null)).rejects.toThrow(reason);
      expect(decodePackedSrcDocHtml(await pack(1))).toContain(ARTIFACT_WEB_FRAME_CHANNEL);
    },
  );

  it("bundles .tsx entry + relative modules into offline srcdoc with strict CSP, ErrorBoundary, and host bridge", async () => {
    setArtifactReactRuntimeSourceForTest("/* mock-offline-react-19-runtime */");
    const virtualFiles: Record<string, string> = {
      "components/Badge.tsx": `export default function Badge({ text }: { text: string }) { return <span className="badge">{text}</span>; }`,
      "styles.css": `.hero { padding: 24px; }`,
      "App.tsx": `
import React from "react";
import "./styles.css";
import Badge from "./components/Badge";
export default function App() {
  return <main className="hero"><Badge text="Offline React" /></main>;
}
`,
    };

    const srcDoc = await buildArtifactWebSrcDoc({
      entryHtmlBytes: toBytes(virtualFiles["App.tsx"]!),
      entryPath: "App.tsx",
      mountGeneration: 9,
      initialTheme: {
        colorScheme: "dark",
        vars: { "--dsw-alias-bg-base": "#121316" },
      },
      readRelativeFile: async (resolvedPath) => {
        const content = virtualFiles[resolvedPath];
        if (content === undefined) throw new Error(`ENOENT: ${resolvedPath}`);
        return toBytes(content);
      },
      signal: new AbortController().signal,
    });

    const innerHtml = decodePackedSrcDocHtml(srcDoc);
    expect(innerHtml).toContain(ARTIFACT_WEB_SANDBOX_CSP);
    expect(innerHtml).toContain("connect-src 'none'");
    expect(innerHtml).toContain(ARTIFACT_WEB_FRAME_CHANNEL);
    expect(innerHtml).toContain("__codexhostReportError");
    expect(innerHtml).toContain("--dsw-alias-bg-base:#121316;");
    expect(innerHtml).toContain("/* mock-offline-react-19-runtime */");
    expect(innerHtml).toContain("ArtifactErrorBoundary");
    expect(innerHtml).toContain(".hero { padding: 24px; }");
    expect(innerHtml).toContain('"components/Badge.tsx"');
    expect(innerHtml).toContain('require("react/jsx-runtime")');
    expect(innerHtml).not.toContain("<Badge text=");
    expect(innerHtml).not.toContain('<span className="badge">');
  });

  it("transpiles inline <script type='text/jsx'> inside .html artifacts and injects offline React runtime", async () => {
    setArtifactReactRuntimeSourceForTest("/* mock-offline-react-19-runtime */");
    const htmlWithJsx = `<!doctype html>
<html>
  <head><title>Inline JSX</title></head>
  <body>
    <div id="root"></div>
    <script type="text/jsx">
      import { useState } from "react";
      import { createRoot } from "react-dom/client";
      function Counter() {
        const [n, setN] = useState(0);
        return <button onClick={() => setN(n + 1)}>Count: {n}</button>;
      }
      createRoot(document.getElementById("root")).render(<Counter />);
    </script>
  </body>
</html>`;

    const srcDoc = await buildArtifactWebSrcDoc({
      entryHtmlBytes: toBytes(htmlWithJsx),
      entryPath: "index.html",
      mountGeneration: 4,
      initialTheme: { colorScheme: "light", vars: {} },
      readRelativeFile: async () => {
        throw new Error("unexpected file read");
      },
      signal: new AbortController().signal,
    });

    const innerHtml = decodePackedSrcDocHtml(srcDoc);
    expect(innerHtml).toContain(ARTIFACT_WEB_SANDBOX_CSP);
    expect(innerHtml).toContain("connect-src 'none'");
    expect(innerHtml).toContain("/* mock-offline-react-19-runtime */");
    expect(innerHtml).toContain("__codexhostInlineRequire");
    expect(innerHtml).toContain('type="text/javascript"');
    expect(innerHtml).not.toContain('type="text/jsx"');
    expect(innerHtml).toContain('require("react/jsx-runtime")');
    expect(innerHtml).not.toContain("Count: {n}</button>");
  });

  it("supports for-of, for-in, typed for-of, ASI, generic hooks, as const, satisfies, and full ESM re-exports", () => {
    const files: Record<string, string> = {
      "lib/math.ts": `
export const FACTOR = 10 as const
export function scale(n: number): number {
  let acc
  acc = n * FACTOR
  return acc
}
export default function formatScore(n: number): string {
  return \`\${n}pt\`
}
`,
      "lib/barrel.ts": `
export * from "./math";
export { default as formatScore } from "./math";
export { scale as scaleMetric } from "./math";
`,
      "App.tsx": `
import { useState } from "react";
import { FACTOR, formatScore, scaleMetric } from "./lib/barrel";

interface Item {
  id: string;
  value: number;
}

const DEFAULTS = {
  items: [
    { id: "a", value: 2 },
    { id: "b", value: 3 },
  ],
} as const satisfies { readonly items: readonly Item[] };

const IGNORED_REQUIRE_TEXT = 'require("./never-loaded-from-string")';
// require("./never-loaded-from-comment")
const helperObj = { require: (x: string) => x };

export default function App() {
  const [map] = useState<Record<string, number>>(() => {
    const out: Record<string, number> = {};
    for (const item of DEFAULTS.items) {
      out[item.id] = scaleMetric(item.value);
    }
    return out;
  });

  const typedCollected: string[] = [];
  for (const entry: Item of DEFAULTS.items) {
    typedCollected.push(entry.id);
  }

  let keysSummary = ""
  for (let k in map) {
    keysSummary += \`\${k}=\${formatScore(map[k]!)};\`
  }

  let asiVar
  asiVar = FACTOR + typedCollected.length

  return (
    <article data-asi={asiVar} data-ignored={helperObj.require(IGNORED_REQUIRE_TEXT).length > 0}>
      <p>{keysSummary}</p>
      <span>{typedCollected.join(",")}</span>
    </article>
  );
}
`,
    };

    const appTranspiled = transpileJsxToJs(files["App.tsx"]!, "App.tsx");
    expect(appTranspiled.imports).toEqual(["react", "./lib/barrel"]);
    expect(appTranspiled.imports).not.toContain("./never-loaded-from-string");
    expect(appTranspiled.imports).not.toContain("./never-loaded-from-comment");

    const exportsObj = executeTranspiledModules(files, "App.tsx");
    const App = exportsObj.default as React.ComponentType;
    const html = renderToStaticMarkup(React.createElement(App));
    expect(html).toBe(
      '<article data-asi="12" data-ignored="true"><p>a=20pt;b=30pt;</p><span>a,b</span></article>',
    );
  });

  it("loads React runtime from the dynamic Vite chunk without fetching /artifact-react-runtime.js", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    setArtifactReactRuntimeLoaderForTest(async () => ({
      ARTIFACT_REACT_RUNTIME_CODE: "globalThis.__CODEXHOST_REACT__ = {};",
    }));

    const loaded = await loadArtifactReactRuntimeSource();
    expect(loaded).toBe("globalThis.__CODEXHOST_REACT__ = {};");
    expect(fetchSpy).not.toHaveBeenCalled();

    const srcDoc = await buildArtifactWebSrcDoc({
      entryHtmlBytes: toBytes("export default function App() { return <div>Chunked</div>; }"),
      entryPath: "App.tsx",
      mountGeneration: 2,
      initialTheme: { colorScheme: "light", vars: {} },
      readRelativeFile: async () => {
        throw new Error("unexpected");
      },
      signal: new AbortController().signal,
    });
    expect(decodePackedSrcDocHtml(srcDoc)).toContain("globalThis.__CODEXHOST_REACT__ = {};");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("falls back to fetching /artifact-react-runtime.js when the dynamic Vite chunk import rejects", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("globalThis.__CODEXHOST_REACT__ = { fallback: true };", {
        status: 200,
        headers: { "content-type": "application/javascript" },
      }),
    );
    setArtifactReactRuntimeLoaderForTest(async () => {
      throw new Error("Failed to fetch dynamically imported module");
    });

    const loaded = await loadArtifactReactRuntimeSource();
    expect(loaded).toBe("globalThis.__CODEXHOST_REACT__ = { fallback: true };");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(ARTIFACT_REACT_RUNTIME_URL);
  });

  it("rejects SPA fallback HTML responses instead of injecting <!doctype html> as React runtime JS", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response("<!doctype html><html><body>SPA Shell</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("  <!DOCTYPE html><html><body>Fallback without HTML MIME</body></html>", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );

    await expect(loadArtifactReactRuntimeSource()).rejects.toThrow(/returned HTML/i);
    await expect(loadArtifactReactRuntimeSource()).rejects.toThrow(/returned HTML/i);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not load React runtime for plain HTML artifacts and reports clear fetch errors when runtime is unavailable", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("server error", { status: 500 }));

    // Plain HTML stays on zero-overhead path without fetching /artifact-react-runtime.js
    const plainSrcDoc = await buildArtifactWebSrcDoc({
      entryHtmlBytes: toBytes("<!doctype html><html><body><h1>Plain</h1></body></html>"),
      entryPath: "index.html",
      mountGeneration: 1,
      initialTheme: { colorScheme: "light", vars: {} },
      readRelativeFile: async () => {
        throw new Error("unexpected");
      },
      signal: new AbortController().signal,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(decodePackedSrcDocHtml(plainSrcDoc)).toContain("<h1>Plain</h1>");

    // Failed runtime fetch throws a clear error referencing ARTIFACT_REACT_RUNTIME_URL
    await expect(loadArtifactReactRuntimeSource()).rejects.toThrow(
      new RegExp(`${ARTIFACT_REACT_RUNTIME_URL}.*HTTP 500`),
    );
    expect(fetchSpy).toHaveBeenCalledWith(ARTIFACT_REACT_RUNTIME_URL);
  });

  it("preserves ASI newline boundaries, strips TS types in inline text/tsx scripts, injects CSP outside HTML comments, and inlines relative images/fonts", async () => {
    // 1. ASI newline boundary in TSX variable declaration before return
    const asiSource = [
      "export default function App() {",
      "  const [n, setN] = React.useState(0)",
      "  return <button>{n}</button>",
      "}",
    ].join("\n");
    const asiOut = transpileJsxToJs(asiSource, "App.tsx");
    expect(asiOut.code).not.toContain("useState(0)return");
    expect(() => new Function("__require", "__exports", "__module", asiOut.code)).not.toThrow();

    // 2. Inline <script type="text/tsx"> strips TypeScript annotations
    setArtifactReactRuntimeSourceForTest("/* mock-runtime */");
    const inlineTsxHtml =
      '<!doctype html><html><head></head><body><div id="root"></div><script type="text/tsx">const n: number = 1;\nconsole.log(n);</script></body></html>';
    const transformed = await buildArtifactWebSrcDoc({
      entryHtmlBytes: toBytes(inlineTsxHtml),
      entryPath: "index.html",
      mountGeneration: 1,
      initialTheme: { colorScheme: "light", vars: {} },
      readRelativeFile: async () => {
        throw new Error("unexpected");
      },
      signal: new AbortController().signal,
    });
    const decodedTsx = decodePackedSrcDocHtml(transformed);
    expect(decodedTsx).not.toContain("const n: number = 1");
    expect(decodedTsx).toContain("const n = 1");

    // 3. <!-- <head> --> comment cannot hijack CSP injection
    const commentedHtml =
      "<!doctype html><!-- <head> --><html><head><title>Safe</title></head><body><script>1</script></body></html>";
    const injected = injectArtifactWebHead(commentedHtml, 1, { colorScheme: "light", vars: {} });
    const commentEnd = injected.indexOf("-->");
    const cspPos = injected.indexOf("Content-Security-Policy");
    expect(commentEnd).toBeGreaterThan(-1);
    expect(cspPos).toBeGreaterThan(commentEnd);

    // 4. Relative <img src> and CSS url(...) are inlined as data URLs under strict CSP
    const tinyPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const mediaHtml =
      '<!doctype html><html><head><style>.hero{background:url("./assets/chart.png")}</style></head><body><img src="./assets/chart.png"></body></html>';
    const mediaSrcDoc = await buildArtifactWebSrcDoc({
      entryHtmlBytes: toBytes(mediaHtml),
      entryPath: "index.html",
      mountGeneration: 1,
      initialTheme: { colorScheme: "light", vars: {} },
      readRelativeFile: async (resolved) => {
        if (resolved === "assets/chart.png") {
          const buf = new Uint8Array(new ArrayBuffer(tinyPng.byteLength));
          buf.set(tinyPng);
          return buf;
        }
        throw new Error(`unexpected ${resolved}`);
      },
      signal: new AbortController().signal,
    });
    const decodedMedia = decodePackedSrcDocHtml(mediaSrcDoc);
    expect(decodedMedia).toContain("data:image/png;base64,");
    expect(decodedMedia).not.toContain("./assets/chart.png");
  });
});
