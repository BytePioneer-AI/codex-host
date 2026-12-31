/** Installed browser artifacts compose with both source and packed Web distributions. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";

import { WebAssets, type WebAssetOptions } from "../src/web-assets.ts";
import { CLIENT_RUNTIME_VERSIONS_FILE } from "../src/client-runtime-versions.ts";

const BUILTIN = "@fixture/builtin";
const ADDON = "@fixture/addon";
const SHELL = "<html><head><title>T</title></head><body></body></html>";
const BUNDLE = `window.__ModuleLoader__.load({id: "${ADDON}", factory: require => ({apply() { return require("react"); }})});\n`;

/** Compare fixture code independently of the native combo separators and source-map trailer. */
function script(assets: WebAssets, path: string): string | undefined {
  return assets
    .plugin(path)
    ?.body.toString()
    .replace(/\n;\n/g, "\n")
    .replace(/\/\/# sourceMappingURL=[^\n]*\n?/g, "");
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function fixture(t: TestContext): { root: string; directory: string; options: WebAssetOptions } {
  const root = mkdtempSync(join(tmpdir(), "codexhost-web-assets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const builtin = join(root, "packages/client/builtin");
  write(
    join(builtin, "package.json"),
    JSON.stringify({
      name: BUILTIN,
      exports: { "./client": "./lib/client.js" },
      dsh: { client: { platform: "web" } },
    }),
  );
  write(join(builtin, "lib/client.js"), "builtin();\n");
  write(join(root, "apps/web/dist/index.html"), SHELL);
  mkdirSync(join(root, "vendor"));
  const directory = join(root, "installed/addon");
  write(
    join(directory, "package.json"),
    JSON.stringify({
      name: ADDON,
      version: "1.2.3",
      exports: { ".": "./host.js", "./client": { default: "./lib/client.js" } },
      dsh: {
        client: { platform: "web", inject: [BUILTIN], external: ["react", `${BUILTIN}/client`] },
      },
    }),
  );
  write(join(directory, "host.js"), 'throw new Error("Host entry must never execute");\n');
  write(join(directory, "lib/client.js"), BUNDLE);
  write(join(directory, "lib/client.details.js"), "chunk(1);\n");
  return {
    root,
    directory,
    options: { repoRoot: root, plugins: [BUILTIN], globals: {}, title: "T" },
  };
}

function editManifest(directory: string, edit: (manifest: Record<string, unknown>) => void): void {
  const path = join(directory, "package.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  edit(manifest);
  write(path, JSON.stringify(manifest));
}

it("exports temporary browser builds without replacing development bundles", (t) => {
  const { root, options } = fixture(t);
  const buildRoot = join(root, "temporary-build");
  write(join(buildRoot, "apps/web/dist/index.html"), SHELL);
  write(join(buildRoot, "packages/client/builtin/lib/client.js"), "release();\n");
  const assets = new WebAssets({ ...options, buildRoot });
  const output = join(root, "release-web");
  const [plugin] = assets.exportPlugins(output);
  assert.ok(plugin);
  assert.equal(
    readFileSync(join(output, "plugins", plugin.dir, "client.js"), "utf8"),
    "release();\n",
  );
  assert.equal(
    readFileSync(join(root, "packages/client/builtin/lib/client.js"), "utf8"),
    "builtin();\n",
  );
});

it("rejects traversal from public asset paths into sibling directories or other routes", (t) => {
  const { root, options } = fixture(t);
  const assets = new WebAssets(packOptions(root, options));
  write(join(root, "distribution/web-modules/server.mjs"), "server-only code");
  write(join(assets.distRoot, "assets/app main.js"), "browser code");
  assert.equal(assets.dist("/assets/app%20main.js")?.body.toString(), "browser code");

  for (const pathname of [
    "/assets/..%2f..%2fweb-modules%2fserver.mjs",
    "/assets/%2e%2e/%2e%2e/web-modules/server.mjs",
    "/assets/../../web-modules/server.mjs",
    "/assets/..%5c..%5cweb-modules%5cserver.mjs",
    "/assets/..%2findex.html",
    "/assets/%",
  ]) {
    assert.equal(assets.dist(pathname), undefined, pathname);
  }
});

for (const mode of ["source", "packed"] as const) {
  it(`composes original browser packages with ${mode} assets and leaves recovery built-in only`, (t) => {
    const { root, directory, options } = fixture(t);
    let base = options;
    if (mode === "packed") {
      const packedRoot = join(root, "distribution/web");
      new WebAssets(options).exportPlugins(packedRoot);
      write(join(packedRoot, "index.html"), SHELL);
      base = { packedRoot, plugins: [BUILTIN], globals: {}, title: "T" };
    }
    const assets = new WebAssets({ ...base, externalPlugins: [{ id: ADDON, directory }] });
    assert.deepEqual(
      assets.graph.entries.map(({ id }) => id),
      [BUILTIN, ADDON],
    );
    const entry = assets.graph.entries.find(({ id }) => id === ADDON);
    assert.ok(entry);
    assert.equal(script(assets, `/${entry.url}`), BUNDLE);
    assert.equal(
      script(assets, `/plugins/${ADDON}/client.details.js?rev=${entry.rev}`),
      "chunk(1);\n",
    );
    assert.equal(assets.plugin(`/plugins/${ADDON}/host.js`), undefined);
    assert.deepEqual(
      assets.bundles().map(({ id }) => id),
      [BUILTIN],
    );

    const recovery = new WebAssets(base);
    assert.deepEqual(
      recovery.graph.entries.map(({ id }) => id),
      [BUILTIN],
    );
    assert.equal(recovery.plugin(`/${entry.url}`), undefined);
    const exported = assets.exportPlugins(join(root, "repacked"));
    assert.deepEqual(
      exported.map(({ id }) => id),
      [BUILTIN],
    );
  });
}

it("keeps installed artifacts immutable until restart and revisions include package chunks", (t) => {
  const { directory, options } = fixture(t);
  const selected = { ...options, externalPlugins: [{ id: ADDON, directory }] };
  const assets = new WebAssets(selected);
  const before = assets.graph.entries.find(({ id }) => id === ADDON);
  assert.ok(before);
  assert.equal(script(assets, `/${before.url}`), BUNDLE);
  write(join(directory, "lib/client.details.js"), "chunk(2);\n");
  assert.equal(script(assets, `/plugins/${ADDON}/client.details.js`), "chunk(1);\n");
  assert.equal(assets.rebuilt(ADDON), undefined);
  const restarted = new WebAssets(selected);
  const after = restarted.graph.entries.find(({ id }) => id === ADDON);
  assert.ok(after);
  assert.notEqual(after.rev, before.rev);
  assert.equal(restarted.plugin(`/${before.url}`), undefined);
  assert.equal(
    restarted.plugin(`/plugins/${ADDON}/client.details.js?rev=${before.rev}`),
    undefined,
  );
  assert.equal(script(restarted, `/${after.url}`), BUNDLE);
  assert.equal(
    script(restarted, `/plugins/${ADDON}/client.details.js?rev=${after.rev}`),
    "chunk(2);\n",
  );
  assert.equal(script(restarted, `/plugins/${ADDON}/client.details.js`), "chunk(2);\n");
});

it("checks revisions before returning cached external single and mixed batch responses", (t) => {
  const { directory, options } = fixture(t);
  const selected = { ...options, externalPlugins: [{ id: ADDON, directory }] };
  const assets = new WebAssets(selected);
  const entry = assets.graph.entries.find(({ id }) => id === ADDON);
  const batch = assets.graph.batches.find(({ phase }) => phase === "application");
  assert.ok(entry && batch);
  assert.equal(script(assets, `/${entry.url}`), BUNDLE);
  assert.equal(script(assets, `/${batch.url}`), `builtin();\n${BUNDLE}`);
  assert.equal(assets.plugin(`/${entry.url.replace(entry.rev, "notcurrent")}`), undefined);
  assert.equal(assets.plugin(`/${batch.url.replace(batch.rev, "notcurrent")}`), undefined);
  assert.equal(assets.plugin(`/plugins/${ADDON}/client.details.js?rev=notcurrent`), undefined);
  assert.equal(assets.plugin(`/${entry.url}&rev=${entry.rev}`), undefined);
  assert.equal(script(assets, `/plugins/??${ADDON}/client.js`), BUNDLE);

  write(join(directory, "lib/client.js"), `${BUNDLE}updated();\n`);
  const restarted = new WebAssets(selected);
  assert.equal(restarted.plugin(`/${entry.url}`), undefined);
  assert.equal(restarted.plugin(`/${batch.url}`), undefined);
  for (const current of [
    restarted.graph.entries.find(({ id }) => id === ADDON),
    restarted.graph.batches.find(({ phase }) => phase === "application"),
  ]) {
    assert.ok(current);
    assert.match(restarted.plugin(`/${current.url}`)?.body.toString() ?? "", /updated\(\)/u);
  }
  assert.equal(script(restarted, `/plugins/??${BUILTIN}/client.js&rev=previous`), "builtin();\n");
});

it("accepts both a package revision and a one-package batch revision", (t) => {
  const { directory, options } = fixture(t);
  editManifest(directory, (manifest) => {
    manifest.dsh = { client: { platform: "web", external: ["react"] } };
  });
  const assets = new WebAssets({
    ...options,
    plugins: [],
    externalPlugins: [{ id: ADDON, directory }],
  });
  const entry = assets.graph.entries[0];
  const batch = assets.graph.batches[0];
  assert.ok(entry && batch);
  assert.notEqual(entry.rev, batch.rev);
  assert.equal(script(assets, `/${entry.url}`), BUNDLE);
  assert.equal(script(assets, `/${batch.url}`), BUNDLE);
});

it("rejects duplicate IDs, shell singleton replacements, and package-name mismatches", (t) => {
  const { directory, options } = fixture(t);
  assert.throws(
    () => new WebAssets({ ...options, externalPlugins: [{ id: BUILTIN, directory }] }),
    /duplicate browser plugin/u,
  );
  assert.throws(
    () =>
      new WebAssets({
        ...options,
        externalPlugins: [
          { id: ADDON, directory },
          { id: ADDON, directory },
        ],
      }),
    /duplicate browser plugin/u,
  );
  assert.throws(
    () => new WebAssets({ ...options, externalPlugins: [{ id: "react", directory }] }),
    /cannot replace platform module/u,
  );
  assert.throws(
    () => new WebAssets({ ...options, externalPlugins: [{ id: "@fixture/other", directory }] }),
    /has package name/u,
  );
});

for (const field of ["inject", "external"] as const) {
  it(`requires every external package ${field} dependency to be composed`, (t) => {
    const { directory, options } = fixture(t);
    editManifest(directory, (manifest) => {
      manifest.dsh = { client: { platform: "web", [field]: ["@fixture/missing/client"] } };
    });
    assert.throws(
      () => new WebAssets({ ...options, externalPlugins: [{ id: ADDON, directory }] }),
      /requires unavailable browser module @fixture\/missing\/client/u,
    );
  });
}

it("orders dependencies between registered external packages and rejects cycles", (t) => {
  const { root, directory, options } = fixture(t);
  const dependent = join(root, "installed/dependent");
  write(
    join(dependent, "package.json"),
    JSON.stringify({
      name: "@fixture/dependent",
      exports: { "./client": "./client.js" },
      dsh: { client: { platform: "web", external: [`${ADDON}/client`] } },
    }),
  );
  write(join(dependent, "client.js"), "dependent();\n");
  const selected = {
    ...options,
    externalPlugins: [
      { id: "@fixture/dependent", directory: dependent },
      { id: ADDON, directory },
    ],
  };
  assert.deepEqual(
    new WebAssets(selected).graph.entries.map(({ id }) => id),
    [BUILTIN, ADDON, "@fixture/dependent"],
  );
  editManifest(directory, (manifest) => {
    manifest.dsh = { client: { platform: "web", external: ["@fixture/dependent/client"] } };
  });
  assert.throws(() => new WebAssets(selected), /module graph cycle/u);
  editManifest(directory, (manifest) => {
    manifest.dsh = { client: { platform: "web", inject: ["@fixture/dependent"] } };
  });
  editManifest(dependent, (manifest) => {
    manifest.dsh = { client: { platform: "web", inject: [ADDON] } };
  });
  assert.doesNotThrow(() => new WebAssets(selected));
});

for (const target of [
  "../outside.js",
  "/tmp/outside.js",
  "./lib/../../outside.js",
  "./lib\\outside.js",
]) {
  it(`rejects non-local client export ${target}`, (t) => {
    const { directory, options } = fixture(t);
    editManifest(directory, (manifest) => {
      manifest.exports = { "./client": target };
    });
    assert.throws(
      () => new WebAssets({ ...options, externalPlugins: [{ id: ADDON, directory }] }),
      /package-local/u,
    );
  });
}

for (const resource of ["package.json", "lib/client.js", "lib/client.details.js"]) {
  it(`rejects a ${resource} symlink outside the installed package`, (t) => {
    const { root, directory, options } = fixture(t);
    const target = join(directory, resource);
    const outside = join(root, "outside");
    write(outside, readFileSync(target, "utf8"));
    rmSync(target);
    symlinkSync(outside, target);
    assert.throws(
      () => new WebAssets({ ...options, externalPlugins: [{ id: ADDON, directory }] }),
      /asset escapes/u,
    );
  });
}

it("rejects malformed browser dependency declarations", (t) => {
  const { directory, options } = fixture(t);
  editManifest(directory, (manifest) => {
    manifest.dsh = { client: { platform: "web", external: "react" } };
  });
  assert.throws(
    () => new WebAssets({ ...options, externalPlugins: [{ id: ADDON, directory }] }),
    /array of non-empty strings/u,
  );
});

const THEME = "@deepseek-ai/dsh-client-ui-theme";

function runtimeFixture(t: TestContext): ReturnType<typeof fixture> {
  const base = fixture(t);
  write(join(base.root, "import-manifest.json"), JSON.stringify({ version: "0.2.1-alpha.1" }));
  for (const [name, version, path] of [
    ["react", "19.3.1", "apps/web/node_modules/react"],
    ["react-dom", "19.3.1", "apps/web/node_modules/react-dom"],
    ["@deepseek-ai/cordis", "4.0.5-alpha.1", "vendor/cordis"],
    [THEME, "0.2.1-alpha.1", "packages/client/theme"],
    ["@deepseek-ai/dsh-goal", "0.2.1-alpha.1", "packages/goal/goal"],
  ]) {
    assert.ok(name && version && path);
    write(
      join(base.root, path, "package.json"),
      JSON.stringify({
        name,
        version,
        exports: { "./client": "./lib/client.js", "./package.json": "./package.json" },
        dsh: { client: { platform: "web" } },
      }),
    );
    write(join(base.root, path, "lib/client.js"), "runtime();\n");
  }
  return { ...base, options: { ...base.options, plugins: [BUILTIN, THEME] } };
}

function packOptions(root: string, options: WebAssetOptions): WebAssetOptions {
  const packedRoot = join(root, "distribution/web");
  new WebAssets(options).exportPlugins(packedRoot);
  write(join(packedRoot, "index.html"), SHELL);
  return { packedRoot, plugins: options.plugins, globals: {}, title: "T" };
}

for (const mode of ["source", "packed"] as const) {
  it(`checks shared peers on a ${mode} bundle wrapper without its own client entry`, (t) => {
    const { root, directory, options } = runtimeFixture(t);
    const base = mode === "packed" ? packOptions(root, options) : options;
    editManifest(directory, (manifest) => {
      manifest.dsh = { bundle: { patch: "bundle.yml" } };
      manifest.peerDependencies = { "@deepseek-ai/cordis": "^5.0.0" };
    });
    write(join(directory, "bundle.yml"), "- insert:\n    - id: host\n      name: ./host.js\n");
    assert.throws(
      () => new WebAssets({ ...base, externalPlugins: [{ id: ADDON, directory }] }),
      /requires @deepseek-ai\/cordis@\^5\.0\.0.*provides 4\.0\.5-alpha\.1/,
    );
  });

  it(`checks DSH and singleton peers against the ${mode} Host instead of installed copies`, (t) => {
    const { root, directory, options } = runtimeFixture(t);
    const base = mode === "packed" ? packOptions(root, options) : options;
    editManifest(directory, (manifest) => {
      manifest.engines = { dsh: ">=0.2.1-alpha.1 <0.3.0" };
      manifest.peerDependencies = {
        react: "^19.0.0",
        "react-dom": "^19.0.0",
        "@deepseek-ai/cordis": "*",
        [THEME]: "*",
      };
    });
    // The installer may place different peers beside the extension; none are the browser Host.
    write(
      join(directory, "node_modules/react/package.json"),
      JSON.stringify({ name: "react", version: "18.3.1" }),
    );
    const selected = { ...base, externalPlugins: [{ id: ADDON, directory }] };
    assert.doesNotThrow(() => new WebAssets(selected));
    for (const [name, range, actual] of [
      ["react", "^18.0.0", "19.3.1"],
      ["react-dom", "^18.0.0", "19.3.1"],
      ["@deepseek-ai/cordis", ">=5", "4.0.5-alpha.1"],
      [THEME, ">=0.3.0", "0.2.1-alpha.1"],
    ]) {
      assert.ok(name && range && actual);
      editManifest(directory, (manifest) => {
        manifest.peerDependencies = { [name]: range };
      });
      assert.throws(
        () => new WebAssets(selected),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.ok(error.message.includes(`requires ${name}@${range}`));
          assert.ok(error.message.includes(`Host provides ${actual}`));
          return true;
        },
      );
    }
    editManifest(directory, (manifest) => {
      manifest.peerDependencies = {};
      manifest.engines = { dsh: ">=0.3.0" };
    });
    assert.throws(
      () => new WebAssets(selected),
      /requires dsh@>=0\.3\.0.*Host provides 0\.2\.1-alpha\.1/u,
    );
  });

  it(`refuses required DSH peers absent from the ${mode} browser runtime`, (t) => {
    const { root, directory, options } = runtimeFixture(t);
    const base = mode === "packed" ? packOptions(root, options) : options;
    editManifest(directory, (manifest) => {
      manifest.peerDependencies = { "@deepseek-ai/dsh-goal": "^0.2.1-alpha.1" };
    });
    assert.throws(
      () => new WebAssets({ ...base, externalPlugins: [{ id: ADDON, directory }] }),
      /dsh-goal.*Host does not provide @deepseek-ai\/dsh-goal/u,
    );
  });
}

it("exports exact runtime versions and packed validation never resolves host-machine npm peers", (t) => {
  const { root, directory, options } = runtimeFixture(t);
  const packed = packOptions(root, options);
  assert.ok(packed.packedRoot);
  const snapshot = JSON.parse(
    readFileSync(join(packed.packedRoot, CLIENT_RUNTIME_VERSIONS_FILE), "utf8"),
  ) as { dsh: string; packages: Record<string, string> };
  assert.equal(snapshot.dsh, "0.2.1-alpha.1");
  assert.equal(snapshot.packages.react, "19.3.1");
  assert.equal(snapshot.packages["@deepseek-ai/cordis"], "4.0.5-alpha.1");
  assert.equal(snapshot.packages[THEME], "0.2.1-alpha.1");
  assert.equal(snapshot.packages["@deepseek-ai/dsh-goal"], undefined);
  write(
    join(root, "apps/web/node_modules/react/package.json"),
    JSON.stringify({ name: "react", version: "20.0.0" }),
  );
  editManifest(directory, (manifest) => {
    manifest.peerDependencies = { react: "^19.0.0" };
  });
  assert.doesNotThrow(
    () => new WebAssets({ ...packed, externalPlugins: [{ id: ADDON, directory }] }),
  );
  assert.throws(
    () => new WebAssets({ ...options, externalPlugins: [{ id: ADDON, directory }] }),
    /Host provides 20\.0\.0/u,
  );
});

it("refuses constrained plugins when a packed distribution has no runtime version snapshot", (t) => {
  const { root, directory, options } = runtimeFixture(t);
  const packed = packOptions(root, options);
  assert.ok(packed.packedRoot);
  rmSync(join(packed.packedRoot, CLIENT_RUNTIME_VERSIONS_FILE));
  const selected = { ...packed, externalPlugins: [{ id: ADDON, directory }] };
  assert.doesNotThrow(() => new WebAssets(selected));
  editManifest(directory, (manifest) => {
    manifest.peerDependencies = { react: "^19.0.0" };
  });
  assert.throws(() => new WebAssets(selected), /Host version snapshot is unavailable/u);
  editManifest(directory, (manifest) => {
    delete manifest.peerDependencies;
    manifest.engines = { dsh: ">=0.2.1-alpha.1" };
  });
  assert.throws(() => new WebAssets(selected), /Host version snapshot is unavailable/u);
  assert.doesNotThrow(() => new WebAssets(packed));
});

it("validates ranges with DSH prerelease and workspace rules and respects optional peers", (t) => {
  const { directory, options } = runtimeFixture(t);
  const selected = { ...options, externalPlugins: [{ id: ADDON, directory }] };
  editManifest(directory, (manifest) => {
    manifest.peerDependencies = { react: "workspace:*" };
  });
  assert.throws(() => new WebAssets(selected), /invalid react version range/u);
  editManifest(directory, (manifest) => {
    manifest.peerDependencies = { "@deepseek-ai/cordis": "^4.0.0" };
  });
  assert.doesNotThrow(() => new WebAssets(selected));
  for (const range of ["workspace:*", "workspace:^", "workspace:~"]) {
    editManifest(directory, (manifest) => {
      manifest.peerDependencies = { [THEME]: range };
    });
    assert.doesNotThrow(() => new WebAssets(selected));
  }
  editManifest(directory, (manifest) => {
    manifest.peerDependencies = { "@deepseek-ai/dsh-goal": "^0.2.1-alpha.1" };
    manifest.peerDependenciesMeta = { "@deepseek-ai/dsh-goal": { optional: true } };
  });
  assert.doesNotThrow(() => new WebAssets(selected));
  editManifest(directory, (manifest) => {
    manifest.peerDependencies = { react: "^20.0.0" };
    manifest.peerDependenciesMeta = { react: { optional: true } };
  });
  assert.throws(() => new WebAssets(selected), /Host provides 19\.3\.1/u);
});

it("injects an inline boot recovery watchdog that reloads once, prevents loops, and cleans up after mount", async (t) => {
  const { options } = fixture(t);
  const html = new WebAssets(options).index().body.toString("utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map(
    (match) => match[1] ?? "",
  );
  const recoveryScript = scripts.find((scriptText) =>
    scriptText.includes("codexhost.boot.recovery.v1"),
  );
  assert.ok(recoveryScript, "rendered index.html must include the inline boot recovery script");
  assert.ok(
    html.indexOf("codexhost.boot.recovery.v1") < html.indexOf("window.__ModuleLoader__"),
    "boot recovery listener must register before boot scripts execute",
  );

  interface FakeEl {
    tagName: string;
    id: string;
    textContent: string;
    disabled?: boolean;
    type?: string;
    style: { cssText: string; readonly zIndex: string };
    attrs: Map<string, string>;
    children: FakeEl[];
    parent: FakeEl | null;
    listeners: Map<string, Array<(...args: unknown[]) => void>>;
    readonly childElementCount: number;
    setAttribute(name: string, value: string): void;
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
    append(...nodes: FakeEl[]): void;
    remove(): void;
    addEventListener(type: string, fn: (...args: unknown[]) => void): void;
  }

  function makeEl(tag: string, id = ""): FakeEl {
    const el: FakeEl = {
      tagName: tag.toUpperCase(),
      id,
      textContent: "",
      style: {
        cssText: "",
        get zIndex() {
          return /(?:^|;)\s*z-index\s*:\s*([^;]+)/u.exec(this.cssText)?.[1]?.trim() ?? "";
        },
      },
      attrs: new Map(),
      children: [],
      parent: null,
      listeners: new Map(),
      get childElementCount() {
        return el.children.length;
      },
      setAttribute(name, value) {
        el.attrs.set(name, value);
      },
      getAttribute(name) {
        return el.attrs.get(name) ?? null;
      },
      hasAttribute(name) {
        return el.attrs.has(name);
      },
      append(...nodes) {
        for (const node of nodes) {
          node.parent = el;
          el.children.push(node);
        }
      },
      remove() {
        if (!el.parent) return;
        el.parent.children = el.parent.children.filter((child) => child !== el);
        el.parent = null;
      },
      addEventListener(type, fn) {
        const list = el.listeners.get(type) ?? [];
        list.push(fn);
        el.listeners.set(type, list);
      },
    };
    return el;
  }

  function findById(rootNode: FakeEl, id: string): FakeEl | null {
    if (rootNode.id === id) return rootNode;
    for (const child of rootNode.children) {
      const hit = findById(child, id);
      if (hit) return hit;
    }
    return null;
  }

  function runHarness(opts: {
    sessionData?: Map<string, string>;
    desktopGlobals?: Record<string, unknown>;
    rootMounted?: boolean;
    visibilityState?: "visible" | "hidden";
    fastTimeoutMs?: number;
  }) {
    const sessionData = opts.sessionData ?? new Map<string, string>();
    const documentElement = makeEl("html");
    const body = makeEl("body");
    const root = makeEl("div", "root");
    if (opts.rootMounted) root.append(makeEl("div"));
    body.append(root);
    documentElement.append(body);

    const winListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const docListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const deletedCaches: string[] = [];
    const swMessages: unknown[] = [];
    let reloadCount = 0;
    let observerCallback: (() => void) | undefined;
    let observerDisconnected = false;
    let visibilityState: "visible" | "hidden" = opts.visibilityState ?? "visible";

    const addListener = (
      map: Map<string, Set<(...args: unknown[]) => void>>,
      type: string,
      fn: (...args: unknown[]) => void,
    ) => {
      let set = map.get(type);
      if (!set) {
        set = new Set();
        map.set(type, set);
      }
      set.add(fn);
    };
    const removeListener = (
      map: Map<string, Set<(...args: unknown[]) => void>>,
      type: string,
      fn: (...args: unknown[]) => void,
    ) => {
      map.get(type)?.delete(fn);
    };

    const windowStub: Record<string, unknown> = {
      addEventListener: (type: string, fn: (...args: unknown[]) => void) =>
        addListener(winListeners, type, fn),
      removeEventListener: (type: string, fn: (...args: unknown[]) => void) =>
        removeListener(winListeners, type, fn),
    };
    const documentStub = {
      readyState: "interactive",
      get visibilityState() {
        return visibilityState;
      },
      baseURI: "https://host.example/",
      documentElement,
      body,
      getElementById: (id: string) => findById(documentElement, id),
      createElement: (tag: string) => makeEl(tag),
      addEventListener: (type: string, fn: (...args: unknown[]) => void) =>
        addListener(docListeners, type, fn),
      removeEventListener: (type: string, fn: (...args: unknown[]) => void) =>
        removeListener(docListeners, type, fn),
    };
    const scaledSetTimeout =
      opts.fastTimeoutMs === undefined
        ? setTimeout
        : (((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
            setTimeout(
              fn,
              ms !== undefined && ms >= 5000 ? opts.fastTimeoutMs : ms,
              ...args,
            )) as typeof setTimeout);
    const context: Record<string, unknown> = {
      URL,
      Promise,
      setTimeout: scaledSetTimeout,
      clearTimeout,
      window: windowStub,
      document: documentStub,
      location: {
        href: "https://host.example/",
        origin: "https://host.example",
        reload: () => {
          reloadCount += 1;
        },
      },
      navigator: {
        language: "zh-CN",
        serviceWorker: {
          controller: {
            postMessage: (msg: unknown) => swMessages.push(msg),
          },
        },
      },
      caches: {
        delete: async (name: string) => {
          deletedCaches.push(name);
          return true;
        },
      },
      sessionStorage: {
        getItem: (key: string) => sessionData.get(key) ?? null,
        setItem: (key: string, value: string) => {
          sessionData.set(key, value);
        },
        removeItem: (key: string) => {
          sessionData.delete(key);
        },
      },
      matchMedia: () => ({ matches: true }),
      MutationObserver: class {
        constructor(cb: () => void) {
          observerCallback = cb;
        }
        observe() {}
        disconnect() {
          observerDisconnected = true;
        }
      },
      ...opts.desktopGlobals,
    };
    context.globalThis = context;

    runInNewContext(recoveryScript, context);
    return {
      sessionData,
      root,
      documentElement,
      deletedCaches,
      swMessages,
      get reloadCount() {
        return reloadCount;
      },
      get observerDisconnected() {
        return observerDisconnected;
      },
      get winListenerCount() {
        return [...winListeners.values()].reduce((sum, set) => sum + set.size, 0);
      },
      emitScriptError(src: string, attrs?: Record<string, string>) {
        const target = makeEl("script");
        target.setAttribute("src", src);
        for (const [k, v] of Object.entries(attrs ?? {})) target.setAttribute(k, v);
        for (const fn of [...(winListeners.get("error") ?? [])]) {
          fn({ target });
        }
      },
      setVisibility(next: "visible" | "hidden") {
        visibilityState = next;
        for (const fn of [...(docListeners.get("visibilitychange") ?? [])]) {
          fn();
        }
      },
      mountRootChild() {
        root.append(makeEl("div"));
        observerCallback?.();
      },
    };
  }

  // 1. First failed boot script clears shell & asset caches and reloads once automatically.
  const sharedSession = new Map<string, string>();
  const desktopGlobals = { __CODEXHOST_DESKTOP_SHELL__: true };
  const first = runHarness({ sessionData: sharedSession, desktopGlobals });
  first.emitScriptError("./assets/index-stale.js");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(JSON.stringify(first.swMessages)), [
    { type: "codexhost/clear-shell-cache" },
  ]);
  assert.deepEqual(first.deletedCaches, ["codexhost-shell-v1", "codexhost-assets-v1"]);
  assert.equal(first.reloadCount, 1);
  assert.equal(sharedSession.get("codexhost.boot.recovery.v1"), "1");

  // 2. Repeated failure stays non-looping (no time-window expiry) and renders a working Reload overlay.
  const second = runHarness({ sessionData: sharedSession, desktopGlobals });
  second.emitScriptError("./assets/index-stale.js");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(second.reloadCount, 0);
  assert.deepEqual(second.deletedCaches, ["codexhost-shell-v1", "codexhost-assets-v1"]);
  second.deletedCaches.length = 0;
  const overlay = findById(second.documentElement, "codexhost-boot-recovery");
  assert.ok(overlay, "fallback recovery overlay must render when auto-reload already fired");
  assert.equal(overlay.style.zIndex, "2147483635");
  const button = overlay.children[0]?.children.find((child) => child.tagName === "BUTTON");
  assert.ok(button);
  for (const click of button.listeners.get("click") ?? []) click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(second.deletedCaches, ["codexhost-shell-v1", "codexhost-assets-v1"]);
  assert.equal(second.reloadCount, 1);

  // 3. Mounting #root disconnects the watchdog, removes any overlay, and clears the recovery flag.
  second.mountRootChild();
  assert.equal(second.observerDisconnected, true);
  assert.equal(findById(second.documentElement, "codexhost-boot-recovery"), null);
  assert.equal(sharedSession.has("codexhost.boot.recovery.v1"), false);
  assert.equal(second.winListenerCount, 0);

  // 4. Slow startup timeout shows a non-destructive Reload overlay without auto-reloading, and
  //    defers while the tab is hidden until foregrounded.
  const slowHidden = runHarness({ visibilityState: "hidden", fastTimeoutMs: 25 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(slowHidden.reloadCount, 0);
  assert.equal(findById(slowHidden.documentElement, "codexhost-boot-recovery"), null);
  slowHidden.setVisibility("visible");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(slowHidden.reloadCount, 0);
  const slowOverlay = findById(slowHidden.documentElement, "codexhost-boot-recovery");
  assert.ok(slowOverlay, "timeout overlay must render once visible grace window expires");
  assert.match(slowOverlay.children[0]?.children[0]?.textContent ?? "", /耗时较长/u);
  slowHidden.mountRootChild();
  assert.equal(findById(slowHidden.documentElement, "codexhost-boot-recovery"), null);

  const slowDesktop = runHarness({ desktopGlobals, fastTimeoutMs: 25 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(slowDesktop.reloadCount, 0);
  const desktopOverlay = findById(slowDesktop.documentElement, "codexhost-boot-recovery");
  assert.ok(desktopOverlay, "desktop timeout must show a recovery overlay");
  const reloadButton = desktopOverlay.children[0]?.children.find(
    (child) => child.tagName === "BUTTON",
  );
  assert.ok(reloadButton);
  for (const click of reloadButton.listeners.get("click") ?? []) click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(slowDesktop.deletedCaches, ["codexhost-shell-v1", "codexhost-assets-v1"]);
  assert.equal(slowDesktop.reloadCount, 1);
  slowDesktop.mountRootChild();

  // 5. Cross-origin CDN scripts trigger recovery only when marked with data-codexhost-boot-script="1".
  const cdnUnmarked = runHarness({});
  cdnUnmarked.emitScriptError("https://cdn.example/v1/assets/index-stale.js");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(cdnUnmarked.reloadCount, 0);
  assert.equal(findById(cdnUnmarked.documentElement, "codexhost-boot-recovery"), null);

  const cdnMarked = runHarness({});
  cdnMarked.emitScriptError("https://cdn.example/v1/assets/index-stale.js", {
    "data-codexhost-boot-script": "1",
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(cdnMarked.reloadCount, 1);

  // 6. Android & iOS native shells (which also set __CODEXHOST_NATIVE_SHELL__ = true)
  //    keep boot recovery enabled and expose the Switch computer action in the overlay.
  let switchedHost = 0;
  for (const mobileBridge of [
    {
      name: "android",
      globals: {
        __CODEXHOST_NATIVE_SHELL__: true,
        __codexhostAndroidHostSwitcher: {
          openHostSwitcher: () => {
            switchedHost += 1;
          },
        },
      },
    },
    {
      name: "ios",
      globals: {
        __CODEXHOST_NATIVE_SHELL__: true,
        __codexhostMobileHostSwitcher: {
          openHostSwitcher: () => {
            switchedHost += 1;
          },
        },
      },
    },
  ]) {
    const prevSwitched = switchedHost;
    const mobileSession = new Map<string, string>([["codexhost.boot.recovery.v1", "1"]]);
    const mobileHarness = runHarness({
      sessionData: mobileSession,
      desktopGlobals: mobileBridge.globals,
    });
    assert.ok(
      mobileHarness.winListenerCount > 0,
      `${mobileBridge.name} native shell must keep boot recovery watchdog active`,
    );
    mobileHarness.emitScriptError("./assets/index-stale.js");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const mobileOverlay = findById(mobileHarness.documentElement, "codexhost-boot-recovery");
    assert.ok(mobileOverlay, `${mobileBridge.name} overlay must render on boot script error`);
    const switchButton = mobileOverlay.children[0]?.children.find(
      (child) => child.attrs.get("data-boot-recovery-action") === "switch-host",
    );
    assert.ok(
      switchButton,
      `${mobileBridge.name} WebView overlay must expose a Switch computer action`,
    );
    for (const click of switchButton.listeners.get("click") ?? []) click();
    assert.equal(switchedHost, prevSwitched + 1);
  }

  // 7. Shells with native recovery skip the web watchdog completely.
  for (const desktopGlobals of [
    { dshDesktop: {} },
    { dshDesktopBoot: {} },
    { __CODEXHOST_NATIVE_SHELL__: true },
  ]) {
    const desktop = runHarness({ desktopGlobals });
    assert.equal(desktop.winListenerCount, 0);
  }
});

it("stamps data-dsh-os for Windows without setting data-platform in the inline boot theme script", (t) => {
  const { options } = fixture(t);
  const html = new WebAssets(options).index().body.toString("utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map(
    (match) => match[1] ?? "",
  );
  const themeScript = scripts.find((scriptText) => scriptText.includes("data-dsh-os"));
  assert.ok(themeScript, "rendered index.html must include the inline theme script");

  const runForNavigator = (navigator: Record<string, unknown>): Map<string, string> => {
    const attrs = new Map<string, string>();
    runInNewContext(themeScript, {
      localStorage: { getItem: () => null },
      navigator,
      document: {
        documentElement: {
          dataset: {},
          style: { setProperty() {} },
          hasAttribute: (name: string) => attrs.has(name),
          setAttribute: (name: string, value: string) => {
            attrs.set(name, value);
          },
        },
        body: {
          toggleAttribute() {},
          style: { setProperty() {} },
        },
      },
    });
    return attrs;
  };

  const darwinAttrs = runForNavigator({
    platform: "darwin",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  });
  assert.equal(darwinAttrs.get("data-dsh-os"), undefined);
  assert.equal(darwinAttrs.get("data-platform"), undefined);

  const windowsAttrs = runForNavigator({
    platform: "Win32",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  });
  assert.equal(windowsAttrs.get("data-dsh-os"), "win32");
  assert.equal(windowsAttrs.get("data-platform"), undefined);
});
