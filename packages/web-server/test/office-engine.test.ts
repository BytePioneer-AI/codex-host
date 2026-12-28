import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import Module from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "office-engine-test-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    (Module as typeof Module & { _initPaths(): void })._initPaths();
  });
  const target = process.platform === "linux" ? "wasm" : `${process.platform}-${process.arch}`;
  const name = `@deepseek-ai/libreoffice-kit-${target}`;
  const version = "0.1.5";
  const pkg = join(root, "package");
  mkdirSync(join(pkg, "program"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version }));
  writeFileSync(join(pkg, "program/soffice"), "fake engine", { mode: 0o755 });
  writeFileSync(
    join(pkg, "prebuilds.json"),
    JSON.stringify({
      schemaVersion: 1,
      status: "built",
      version,
      platform: target,
      engine:
        target === "wasm"
          ? {
              kind: "wasm",
              programDirectory: "program",
              loader: "program/soffice",
              wasm: "program/soffice",
              data: "program/soffice",
              metadata: "program/soffice",
            }
          : { kind: "native", programDirectory: "program", executable: "program/soffice" },
    }),
  );
  execFileSync("tar", ["-czf", "engine.tgz", "package"], { cwd: root });
  const archive = readFileSync(join(root, "engine.tgz"));
  const bundle = join(root, "installer.mjs");
  await build({
    entryPoints: [resolve(import.meta.dirname, "../src/office-engine.ts")],
    outfile: bundle,
    bundle: true,
    platform: "node",
    format: "esm",
  });
  const { createOfficeEngine } = await import(pathToFileURL(bundle).href);
  let requests = 0;
  let respond = (_request: unknown, response: ServerResponse): void => {
    response.end(archive);
  };
  const server = createServer((request, response) => {
    requests++;
    respond(request, response);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address() as AddressInfo;
  const artifact = {
    name,
    version,
    url: `http://127.0.0.1:${address.port}/engine.tgz`,
    integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}`,
  };
  const data = join(root, "data");
  return {
    root,
    data,
    artifact,
    createOfficeEngine: createOfficeEngine as (
      data: string,
      artifacts: (typeof artifact)[],
    ) => () => boolean,
    requests: () => requests,
    respond: (handler: typeof respond) => {
      respond = handler;
    },
    archive,
  };
}

async function untilReady(ensure: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!ensure()) {
    assert.ok(Date.now() < deadline, "download did not settle");
    await new Promise((done) => setTimeout(done, 10));
  }
}

it("rejects SHA-512 mismatches without installing the archive", async (t) => {
  const f = await fixture(t);
  const ensure = f.createOfficeEngine(f.data, [{ ...f.artifact, integrity: "sha512-wrong" }]);
  assert.equal(ensure(), false);
  await assert.rejects(untilReady(ensure), /SHA-512/u);
  assert.equal(existsSync(join(f.data, "office-engine", f.artifact.version)), false);
  assert.equal(existsSync(join(f.data, "office-engine/.download")), false);
});

it("reports a network failure then retries on the next preview", async (t) => {
  const f = await fixture(t);
  f.respond((_request, response) => response.destroy());
  const ensure = f.createOfficeEngine(f.data, [f.artifact]);
  assert.equal(ensure(), false);
  await assert.rejects(untilReady(ensure), /fetch failed/u);
  assert.equal(f.requests(), 1);
  f.respond((_request, response) => response.end(f.archive));
  assert.equal(ensure(), false);
  await untilReady(ensure);
  assert.equal(f.requests(), 2);
});

it("falls back from a failed or corrupt mirror to the verified official archive", async (t) => {
  const f = await fixture(t);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const urls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    urls.push(url);
    if (url.startsWith("https://registry.npmmirror.com")) {
      return new Response("corrupt");
    }
    return originalFetch(f.artifact.url, init);
  };
  const ensure = f.createOfficeEngine(f.data, [
    {
      ...f.artifact,
      url: "https://registry.npmjs.org/@deepseek-ai/example/-/example.tgz",
    },
  ]);
  assert.equal(ensure(), false);
  assert.equal(ensure(), false);
  await untilReady(ensure);
  assert.deepEqual(urls, [
    "https://registry.npmmirror.com/@deepseek-ai/example/-/example.tgz",
    "https://registry.npmjs.org/@deepseek-ai/example/-/example.tgz",
  ]);
  assert.equal(f.requests(), 1);
});

it("uses a valid mirror without contacting the original source", async (t) => {
  const f = await fixture(t);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const urls: string[] = [];
  globalThis.fetch = async (input, init) => {
    urls.push(String(input));
    return originalFetch(f.artifact.url, init);
  };
  const ensure = f.createOfficeEngine(f.data, [
    {
      ...f.artifact,
      url: "https://registry.npmjs.org/example.tgz",
    },
  ]);
  assert.equal(ensure(), false);
  await untilReady(ensure);
  assert.deepEqual(urls, ["https://registry.npmmirror.com/example.tgz"]);
});

it("reports failure when both sources fail and allows a later retry", async (t) => {
  const f = await fixture(t);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return new Response(null, { status: urls.length === 1 ? 404 : 503 });
  };
  const ensure = f.createOfficeEngine(f.data, [
    {
      ...f.artifact,
      url: "https://registry.npmjs.org/example.tgz",
    },
  ]);
  assert.equal(ensure(), false);
  await assert.rejects(
    untilReady(ensure),
    /registry\.npmmirror\.com:.*404.*registry\.npmjs\.org:.*503/u,
  );
  assert.equal(urls.length, 2);
  assert.equal(existsSync(join(f.data, "office-engine", f.artifact.version)), false);
  globalThis.fetch = (_input, init) => originalFetch(f.artifact.url, init);
  assert.equal(ensure(), false);
  await untilReady(ensure);
});

it("falls back after a stalled mirror times out", async (t) => {
  const f = await fixture(t);
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  });
  globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) =>
    originalSetTimeout(callback, delay === 30_000 ? 50 : delay, ...args)) as typeof setTimeout;
  f.respond((_request, response) => {
    if (f.requests() === 1) {
      response.writeHead(200);
      response.write(f.archive.subarray(0, 10));
    } else {
      response.end(f.archive);
    }
  });
  globalThis.fetch = async (input, init) => {
    return originalFetch(f.artifact.url, init);
  };
  const ensure = f.createOfficeEngine(f.data, [
    {
      ...f.artifact,
      url: "https://registry.npmjs.org/example.tgz",
    },
  ]);
  assert.equal(ensure(), false);
  await untilReady(ensure);
  assert.equal(f.requests(), 2);
});

it("continues a slow download while bytes keep arriving", async (t) => {
  const f = await fixture(t);
  const originalSetTimeout = globalThis.setTimeout;
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout;
  });
  globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) =>
    originalSetTimeout(callback, delay === 30_000 ? 150 : delay, ...args)) as typeof setTimeout;
  f.respond((_request, response) => {
    const parts = 5;
    let index = 0;
    const interval = setInterval(() => {
      const start = Math.floor((index * f.archive.length) / parts);
      const end = Math.floor(((index + 1) * f.archive.length) / parts);
      response.write(f.archive.subarray(start, end));
      if (++index === parts) {
        clearInterval(interval);
        response.end();
      }
    }, 60);
    response.on("close", () => clearInterval(interval));
  });
  const ensure = f.createOfficeEngine(f.data, [f.artifact]);
  assert.equal(ensure(), false);
  await untilReady(ensure);
  assert.equal(f.requests(), 1);
});

it("falls back when the mirror does not send response headers", async (t) => {
  const f = await fixture(t);
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  });
  let shortened = false;
  globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (delay === 15_000 && !shortened) {
      shortened = true;
      return originalSetTimeout(callback, 30, ...args);
    }
    return originalSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith("https://registry.npmmirror.com")) {
      return new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason);
        } else {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }
      });
    }
    return originalFetch(f.artifact.url, init);
  };
  const ensure = f.createOfficeEngine(f.data, [
    {
      ...f.artifact,
      url: "https://registry.npmjs.org/example.tgz",
    },
  ]);
  assert.equal(ensure(), false);
  await untilReady(ensure);
  assert.equal(f.requests(), 1);
});
