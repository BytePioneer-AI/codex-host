// @vitest-environment jsdom
import { expect, it } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { ResourceRegistry } from "@deepseek-ai/dsh-client-resources/src/client/resources.ts";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import { sessionFileAddress } from "@deepseek-ai/dsh-util-workspace-path";
import { RemoteStreamCarrierError } from "../../../api/gateway/src/client/stream-client.ts";
import { ResourceGroup } from "../src/client/document/resource-group.ts";
import { createBasicHtmlDocument, type HtmlPreview } from "../src/client/html/basic-document.ts";
import { watchImageLinks } from "../src/client/html/image-links.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const session = "web-remote:peer";
const address = sessionFileAddress(session, "/work/page.html");

function preview(
  source: string,
  files: Record<string, Uint8Array<ArrayBuffer>>,
  group?: ResourceGroup,
) {
  const reads: unknown[] = [];
  const resources = new Set<string>();
  const controller = new AbortController();
  let initial = "";
  const options: HtmlPreview = {
    address,
    signal: controller.signal,
    addResource: (path, version) => {
      resources.add(path);
      group?.add(path, version);
    },
    show: (html) => {
      initial = html;
    },
    read: async (id, path, { baseFile, range }, signal) => {
      const { offset = 0, length = Infinity } = range!;
      if (offset === 0) {
        reads.push([id, baseFile, path, signal === controller.signal]);
      }
      const file = files[path];
      const absolutePath = /^(?:\/|[A-Z]:)/u.test(path) ? path : "/work/" + path;
      if (!file) {
        return {
          ok: false,
          error: new RemoteError("workspace-file/not-found", "missing", { path: absolutePath }),
        };
      }
      if (length > 2 * 1024 * 1024) {
        throw new Error("range too large");
      }
      const data = file.slice(offset, offset + length);
      const version = path === "changed" && offset > 0 ? "2" : "1";
      const eof = offset + data.length >= file.length;
      return { ok: true, value: { absolutePath, version, bytes: file.length, data, offset, eof } };
    },
  };
  const result = createBasicHtmlDocument(bytes(source), options);
  return { reads, resources, controller, initial, result };
}

it("shows sanitized text first and resolves local images using the HTML session and base", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  const { result, initial, reads, resources } = preview(
    String.raw`<base href="art/sub/page.html"><style>p{color:red}</style><p>Body</p>
    <picture><source srcset="remote.webp"><img src="..\图%20片.png?q" onerror="bad()"></picture>
    <img src="../图 片.png#icon" srcset="other.png 2x">
    <img src="/a.svg#view"><img src="C:\pics\a.jpg"><img src="missing">
    <script>bad()</script><link rel="stylesheet" href="a.css">
    <img src="data:image/png;base64,AA=="><img src="https://example.org/a">
    <img src="//server/a"><img src="x://server/a"><img src="javascript:bad()"><img src="%ZZ">`,
    {
      "art/sub/../图 片.png": png,
      "/a.svg": bytes(svg),
      "C:/pics/a.jpg": new Uint8Array([255, 216, 255]),
    },
  );
  const html = await result;
  expect(initial).toContain("<p>Body</p>");
  expect(html).toContain("script-src 'none'");
  expect(html).toContain("img-src data:");
  expect(html).toContain("p{color:red}");
  expect(html).not.toMatch(/bad\(\)|<base|<link|<script/);
  expect(html).not.toContain("srcset=");
  expect(html).toContain("data:image/png;base64,AA==");
  expect(html).toContain("data:image/png;base64,iVBORw0KGgo=#icon");
  expect(html).toContain("data:image/svg+xml;base64," + btoa(svg) + "#view");
  expect(html).toContain("data:image/jpeg;base64,/9j/");
  expect(reads).toEqual([
    [session, "/work/page.html", "art/sub/../图 片.png", true],
    [session, undefined, "/a.svg", true],
    [session, undefined, "C:/pics/a.jpg", true],
    [session, "/work/page.html", "art/sub/missing", true],
  ]);
  expect(resources).toContain(sessionFileAddress(session, "/work/art/sub/missing"));
  expect(resources).toContain(sessionFileAddress(session, "/a.svg"));
});

it("detects images restored or replaced before the first watch snapshot", async () => {
  const registry = new ResourceRegistry(new Context());
  const release = registry.register({
    protocol: "file",
    async *open(path) {
      yield { ok: true, value: { absolutePath: path, version: path.endsWith("same") ? "1" : "2" } };
    },
  });
  let changes = 0;
  const group = new ResourceGroup(registry, () => {
    changes++;
  });
  try {
    await preview(
      '<img src="missing"><img src="updated"><img src="same">',
      {
        updated: png,
        same: png,
      },
      group,
    ).result;
    expect(changes).toBe(2);
  } finally {
    group.close();
    release();
  }
});

it("never turns remote base URLs into Host paths", async () => {
  const { reads, result } = preview(
    '<base href="https://example.org/"><img src="/a"><img src="a">',
    {},
  );
  expect(await result).not.toContain("<base");
  expect(reads).toHaveLength(0);
});

it("skips invalid images and mixed versions, bounds repeated output and keeps later images", async () => {
  const large = new Uint8Array(4 * 1024 * 1024);
  large.set(png);
  const oversize = new Uint8Array(large.length + 1);
  oversize.set(bytes("GIF89a"));
  const { result } = preview(
    '<img src="bad.svg"><img src="changed"><img src="oversize">' +
      '<img src="huge">'.repeat(8) +
      '<img src="ok">',
    {
      "bad.svg": bytes('<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>'),
      changed: bytes("GIF89a"),
      oversize,
      huge: large,
      ok: bytes("RIFF1234WEBP"),
    },
  );
  const html = await result;
  expect(html.includes("data:image/webp;")).toBe(true);
  expect(/data:image\/(svg|gif)/u.test(html)).toBe(false);
  expect(html.length).toBeLessThan(32 * 1024 * 1024);
  expect(html.match(/data:image\/png/g)).toHaveLength(5);
});

it.each([
  ["missing", 64],
  ["invalid", 7],
] as const)("counts %s images against the path or byte limit", async (kind, count) => {
  const last = new Uint8Array(4 * 1024 * 1024);
  last.set(png);
  const invalid = new Uint8Array(last.length).fill(255);
  const paths = Array.from({ length: count }, (_, i) => String(i));
  const { result } = preview(
    paths.map((path) => `<img src="${path}">`).join("") + '<img src="last">',
    {
      ...(kind === "invalid" && Object.fromEntries(paths.map((path) => [path, invalid]))),
      last,
    },
  );
  expect(await result).not.toContain("data:image/png");
});

it("does not track or publish late reads after cancellation", async () => {
  const { controller, resources, result } = preview('<img src="a"><img src="b">', {
    a: png,
    b: png,
  });
  controller.abort();
  await expect(result).rejects.toBe(controller.signal.reason);
  expect(resources.size).toBe(0);
});

it("watches the parents of symlinked image directories as well as the target directory", async () => {
  const opened: string[] = [];
  const controller = new AbortController();
  const files = {
    stat: async () => ({ ok: true as const, value: { absolutePath: "/work/old/a.png" } }),
    changes: async function* (_session: string, path: string) {
      opened.push(path);
      await new Promise<void>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    $stream: (options: { open: (signal: AbortSignal) => AsyncIterable<unknown> }) => ({
      async *[Symbol.asyncIterator]() {
        for await (const value of options.open(controller.signal)) {
          yield { value, accept: () => undefined };
        }
      },
      dispose: async () => undefined,
    }),
  };
  watchImageLinks(
    files,
    "local:test",
    "/work/page.html",
    new Map([["assets/a.png", sessionFileAddress("local:test", "/work/old/a.png")]]),
    controller.signal,
    () => undefined,
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(opened).toContain("/work/");
  expect(opened).toContain("/work/assets/");
  controller.abort();
});

it.each([
  ["/link/a.png", "/"],
  ["C:\\link\\a.png", "C:\\"],
] as const)("watches a symlink parent at the filesystem root %s", async (path, root) => {
  const opened: string[] = [];
  const controller = new AbortController();
  const files = {
    stat: async () => ({ ok: true as const, value: { absolutePath: "/work/old/a.png" } }),
    changes: async function* (_session: string, directory: string) {
      opened.push(directory);
      await new Promise<void>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    $stream: (options: { open: (signal: AbortSignal) => AsyncIterable<unknown> }) => ({
      async *[Symbol.asyncIterator]() {
        for await (const value of options.open(controller.signal)) {
          yield { value, accept: () => undefined };
        }
      },
      dispose: async () => undefined,
    }),
  };
  watchImageLinks(
    files,
    "local:test",
    "/work/page.html",
    new Map([[path, sessionFileAddress("local:test", "/work/old/a.png")]]),
    controller.signal,
    () => undefined,
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(opened).toContain(root);
  controller.abort();
});

it("rechecks image links after the supervised watch reconnects", async () => {
  let opens = 0;
  let stats = 0;
  let changed = 0;
  const controller = new AbortController();
  const files = {
    stat: async () => {
      stats++;
      return {
        ok: true as const,
        value: { absolutePath: "/work/new/a.png" },
      };
    },
    changes: async function* () {
      opens++;
      if (opens === 1) {
        throw new RemoteStreamCarrierError("raw stream ended");
      }
      yield { kind: "ready" as const };
      await new Promise<void>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    $stream: (options: { open: (signal: AbortSignal) => AsyncIterable<unknown> }) => ({
      async *[Symbol.asyncIterator]() {
        while (!controller.signal.aborted) {
          try {
            for await (const value of options.open(controller.signal)) {
              yield { value, accept: () => undefined };
            }
          } catch (error) {
            if (!(error instanceof RemoteStreamCarrierError)) {
              throw error;
            }
            continue;
          }
          return;
        }
      },
      dispose: async () => undefined,
    }),
  };
  watchImageLinks(
    files,
    "local:test",
    "/work/page.html",
    new Map([["/a.png", sessionFileAddress("local:test", "/work/old/a.png")]]),
    controller.signal,
    () => {
      changed++;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(opens).toBe(2);
  expect(stats).toBe(1);
  expect(changed).toBe(1);
  controller.abort();
});
