// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { packHtml } from "../src/client/html/pack.ts";
import { createBasicHtmlDocument } from "../src/client/html/basic-document.ts";
import { createHtmlDocument } from "../src/client/html/bootstrap.ts";
import { createReadHtmlRelative } from "../src/client/html/read-relative.ts";
import { sessionFileAddress } from "@deepseek-ai/dsh-util-workspace-path";

const bytes = (text: string) => new TextEncoder().encode(text);
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);

describe("HTML local images", () => {
  it.each(["read", "register"])(
    "does not block interactive preview when image %s stalls",
    async (stage) => {
      vi.useFakeTimers();
      try {
        let stalledSignal: AbortSignal | undefined;
        const bundlePromise = packHtml(
          bytes('<img src="photo.png"><img src="other.png">'),
          async (_reference, signal) =>
            stage === "read"
              ? new Promise<never>(() => {
                  stalledSignal = signal;
                })
              : ({ data: png, absolutePath: "/project/photo.png" } as never),
          new AbortController().signal,
          true,
          async (_image, signal) =>
            stage === "register"
              ? new Promise<never>(() => {
                  stalledSignal = signal;
                })
              : { url: "https://app.example/image" },
        );
        await vi.advanceTimersByTimeAsync(15_000);
        const bundle = await Promise.race([bundlePromise, Promise.resolve(undefined)]);
        expect(bundle?.imageIssue).toBe("unavailable");
        expect(bundle?.skippedImages).toEqual(["photo.png", "other.png"]);
        expect(stalledSignal?.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["..", "../photo.png"],
    ["assets/..", "assets/../photo.png"],
    ["assets/%2e%2e", "assets/%2e%2e/photo.png"],
    ["assets/page.html", "assets/photo.png"],
  ])("resolves base %s according to URL directory semantics", async (base, expected) => {
    const reads: string[] = [];
    await packHtml(
      bytes(`<base href="${base}"><img src="photo.png">`),
      async (reference) => {
        reads.push(reference);
        return { data: png, absolutePath: "/project/photo.png" } as never;
      },
      new AbortController().signal,
      true,
      async () => ({ url: "http://localhost/api/preview-images/id/handle" }),
    );
    expect(reads).toEqual([expected]);
  });

  it("resolves interactive images against a relative base without replacing remote-base images", async () => {
    const calls: string[] = [];
    const read = async (reference: string) => {
      calls.push(reference);
      return { data: png, absolutePath: `/project/${reference}` } as never;
    };
    const register = async () => ({ url: "http://localhost/api/preview-images/id/handle" });
    const signal = new AbortController().signal;
    const local = await packHtml(
      bytes('<base href="assets/sub/"><img src="../photo.png">'),
      read,
      signal,
      true,
      register,
    );
    expect(calls).toEqual(["assets/sub/../photo.png"]);
    expect(local.images?.[0]?.reference).toBe("../photo.png");

    calls.length = 0;
    const remote = await packHtml(
      bytes('<base href="https://example.com/assets/"><img src="photo.png">'),
      read,
      signal,
      true,
      register,
    );
    expect(calls).toEqual([]);
    expect(remote.images).toEqual([]);
    expect(remote.skippedImages).toBeUndefined();
  });

  it.each(["C:/Users/me/pic.png", "C:\\Users\\me\\pic.png"])(
    "renders an authorized Windows absolute image in basic mode: %s",
    (reference) => {
      const data = bytes(
        `<html lang="zh"><head><title>Preview</title></head><body class="content"><img src="${reference}"><img src="javascript:alert(1)"></body></html>`,
      );
      const html = createBasicHtmlDocument(data, [
        { kind: "image", reference, data: png, mediaType: "image/png" },
      ]);
      const doc = new DOMParser().parseFromString(html, "text/html");
      const images = doc.querySelectorAll("img");
      expect(images[0]?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgoA");
      expect(images[1]?.hasAttribute("src")).toBe(false);
      expect(doc.documentElement.getAttribute("lang")).toBe("zh");
      expect(doc.body.className).toBe("content");
    },
  );

  it("bounds image reads and rejects files that change between ranges", async () => {
    const address = sessionFileAddress("web-remote:peer:session", "/project/page.html");
    const calls: Array<{ path: string; offset: number; length: number }> = [];
    const read = createReadHtmlRelative(
      async (_address, path, _signal, _absolute, range) => {
        calls.push({ path, offset: range?.offset ?? -1, length: range?.length ?? -1 });
        const big = path === "large.png";
        const content = big ? new Uint8Array(5 * 1024 * 1024) : png;
        const offset = range?.offset ?? 0;
        const chunk = content.slice(offset, offset + (range?.length ?? content.length));
        return {
          ok: true,
          value: {
            absolutePath: `/project/${path}`,
            version: path === "changed.png" && offset > 0 ? "2" : "1",
            bytes: content.length,
            offset,
            data: chunk,
            eof: offset + chunk.length >= content.length,
          },
        };
      },
      address,
      new AbortController().signal,
      () => {},
    );
    const bundle = await packHtml(
      bytes('<img src="large.png"><img src="changed.png"><img src="ok.png">'),
      read,
      new AbortController().signal,
      false,
    );
    expect(bundle.assets.map((asset) => asset.reference)).toEqual(["ok.png"]);
    expect(calls.filter((call) => call.path === "large.png")).toEqual([
      { path: "large.png", offset: 0, length: 1 },
    ]);
    expect(calls.every((call) => call.length > 0 && call.length <= 2 * 1024 * 1024)).toBe(true);
  });

  it("drops srcset in basic preview so the packed src remains usable", () => {
    const data = bytes('<img src="./photo.png" srcset="./photo.png 1x, ./other.png 2x">');
    const html = createBasicHtmlDocument(data, [
      { kind: "image", reference: "./photo.png", data: png, mediaType: "image/png" },
    ]);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const image = doc.querySelector("img");
    expect(image?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgoA");
    expect(image?.hasAttribute("srcset")).toBe(false);
  });

  it("skips a repeated image when its encoded output would exceed the document budget", async () => {
    const content = new Uint8Array(4 * 1024 * 1024);
    content.set(png);
    const html = Array.from({ length: 200 }, () => '<img src="large.png">').join("");
    const bundle = await packHtml(
      bytes(html),
      async () => ({ data: content, absolutePath: "/project/large.png" }) as never,
      new AbortController().signal,
      false,
    );
    expect(bundle.assets).toEqual([]);
  });

  it("counts whitespace variants of a source as one sanitized image reference", async () => {
    const content = new Uint8Array(4 * 1024 * 1024);
    content.set(png);
    const html = '<img src="photo.png">' + '<img src=" photo.png ">'.repeat(6);
    const calls: string[] = [];
    const bundle = await packHtml(
      bytes(html),
      async (reference) => {
        calls.push(reference);
        if (reference !== "photo.png") {
          throw new Error("missing image");
        }
        return { data: content, absolutePath: "/project/photo.png" } as never;
      },
      new AbortController().signal,
      false,
    );
    expect(calls).toEqual(["photo.png"]);
    expect(bundle.assets).toEqual([]);
  });

  it("trims URL edges while retaining internal and encoded spaces", async () => {
    const data = bytes('<img src=" photo one.png "><img src="%20photo.png%20">');
    const calls: string[] = [];
    const bundle = await packHtml(
      data,
      async (reference) => {
        calls.push(reference);
        return { data: png, absolutePath: `/project/${reference}` } as never;
      },
      new AbortController().signal,
      false,
    );
    expect(calls).toEqual(["photo one.png", "%20photo.png%20"]);
    const doc = new DOMParser().parseFromString(
      createBasicHtmlDocument(data, bundle.assets),
      "text/html",
    );
    expect([...doc.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual([
      "data:image/png;base64,iVBORw0KGgoA",
      "data:image/png;base64,iVBORw0KGgoA",
    ]);
  });

  it("counts images inside nested templates against the output budget", async () => {
    const content = new Uint8Array(4 * 1024 * 1024);
    content.set(png);
    const nested = '<template><img src="large.png">'.repeat(6) + "</template>".repeat(6);
    const bundle = await packHtml(
      bytes(`<img src="large.png">${nested}`),
      async () => ({ data: content, absolutePath: "/project/large.png" }) as never,
      new AbortController().signal,
      false,
    );
    expect(bundle.assets).toEqual([]);
  });

  it("adapts image range requests to the Host byte-window cap", async () => {
    const address = sessionFileAddress("session", "/project/page.html");
    const content = new Uint8Array(1500);
    content.set(png);
    const calls: Array<{ length: number; accepted: boolean }> = [];
    const resources: string[] = [];
    const read = createReadHtmlRelative(
      async (_address, _path, _signal, _absolute, range) => {
        const window = range!;
        if (window.length > 1024) {
          calls.push({ length: window.length, accepted: false });
          return {
            ok: false,
            error: {
              code: "workspace-file/too-large",
              message: "window exceeds cap",
              details: { path: "photo.png", limit: 1024 },
            },
          } as never;
        }
        calls.push({ length: window.length, accepted: true });
        const data = content.slice(window.offset, window.offset + window.length);
        return {
          ok: true,
          value: {
            absolutePath: "/project/photo.png",
            version: "1",
            bytes: content.length,
            offset: window.offset,
            data,
            eof: window.offset + data.length >= content.length,
          },
        };
      },
      address,
      new AbortController().signal,
      (resource) => resources.push(resource),
    );
    const image = await read("photo.png", new AbortController().signal, true, content.length);
    expect(Buffer.compare(Buffer.from(image.data), Buffer.from(content))).toBe(0);
    expect(calls.some((call) => !call.accepted)).toBe(true);
    expect(calls.filter((call) => call.accepted).every((call) => call.length <= 1024)).toBe(true);
    expect(resources).toEqual([sessionFileAddress("session", "/project/photo.png")]);
  });

  it("reuses the learned Host range limit across images", async () => {
    const address = sessionFileAddress("session", "/project/page.html");
    const content = new Uint8Array(1500);
    content.set(png);
    const rejected: number[] = [];
    const read = createReadHtmlRelative(
      async (_address, path, _signal, _absolute, range) => {
        const window = range!;
        if (window.length > 1024) {
          rejected.push(window.length);
          return {
            ok: false,
            error: {
              code: "workspace-file/too-large",
              message: "window exceeds cap",
              details: { path, limit: 1024 },
            },
          } as never;
        }
        const data = content.slice(window.offset, window.offset + window.length);
        return {
          ok: true,
          value: {
            absolutePath: `/project/${path}`,
            version: "1",
            bytes: content.length,
            offset: window.offset,
            data,
            eof: window.offset + data.length >= content.length,
          },
        };
      },
      address,
      new AbortController().signal,
      () => {},
    );
    const first = await read("first.png", new AbortController().signal, true, content.length);
    const second = await read("second.png", new AbortController().signal, true, content.length);
    expect(first.data.byteLength).toBe(content.length);
    expect(second.data.byteLength).toBe(content.length);
    expect(rejected).toHaveLength(1);
  });

  it("clamps image range requests to the remaining known file bytes", async () => {
    const address = sessionFileAddress("session", "/project/page.html");
    const content = new Uint8Array(100);
    content.set(png);
    const lengths: number[] = [];
    const read = createReadHtmlRelative(
      async (_address, _path, _signal, _absolute, range) => {
        const window = range!;
        lengths.push(window.length);
        const data = content.slice(window.offset, window.offset + window.length);
        return {
          ok: true,
          value: {
            absolutePath: "/project/photo.png",
            version: "1",
            bytes: content.length,
            offset: window.offset,
            data,
            eof: window.offset + data.length >= content.length,
          },
        };
      },
      address,
      new AbortController().signal,
      () => {},
    );
    const image = await read("photo.png", new AbortController().signal, true, 4 * 1024 * 1024);
    expect(image.data.byteLength).toBe(content.length);
    expect(lengths).toEqual([1, 99, 1]);
  });

  it("does not read local images for interactive previews without a registrar", async () => {
    const requested: string[] = [];
    const bundle = await packHtml(
      bytes('<img src="photo.png"><script src="app.js"></script>'),
      async (reference) => {
        requested.push(reference);
        return {
          data: reference === "app.js" ? bytes("console.log(1)") : png,
          absolutePath: `/project/${reference}`,
        } as never;
      },
      new AbortController().signal,
    );
    expect(requested).toEqual(["app.js"]);
    expect(bundle.assets).toEqual([
      expect.objectContaining({ kind: "script", reference: "app.js" }),
    ]);
    expect(bundle.images ?? []).toEqual([]);
  });

  it("registers local images for interactive previews without packing image bytes", async () => {
    const requested: string[] = [];
    const registered: Array<{ mediaType: string; size: number }> = [];
    const bundle = await packHtml(
      bytes(
        '<img src="photo.png#detail"><img src="photo.png#detail"><img src="missing.png"><script src="app.js"></script>',
      ),
      async (reference) => {
        requested.push(reference);
        if (reference === "missing.png") {
          throw new Error("missing");
        }
        return {
          data: reference === "app.js" ? bytes("console.log(1)") : png,
          absolutePath: `/project/${reference}`,
        } as never;
      },
      new AbortController().signal,
      true,
      async (image, signal) => {
        signal.throwIfAborted();
        registered.push({ mediaType: image.mediaType, size: image.data.byteLength });
        return { url: "https://app.example/api/preview-images/pv-1/handle-1" };
      },
    );
    expect(requested).toEqual(["app.js", "photo.png#detail", "missing.png"]);
    expect(registered).toEqual([{ mediaType: "image/png", size: png.byteLength }]);
    expect(bundle.assets).toEqual([
      expect.objectContaining({ kind: "script", reference: "app.js" }),
    ]);
    expect(bundle.images).toEqual([
      {
        kind: "image",
        reference: "photo.png#detail",
        mediaType: "image/png",
        url: "https://app.example/api/preview-images/pv-1/handle-1",
      },
    ]);
    const html = createHtmlDocument(bundle);
    const match = /const bundle=JSON\.parse\(text\("([A-Za-z0-9+/=]+)"\)\)/u.exec(html);
    expect(match?.[1]).toBeTruthy();
    const payload = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(match![1]!), (character) => character.charCodeAt(0)),
      ),
    ) as { images: unknown; html: string };
    expect(payload.images).toEqual([
      {
        reference: "photo.png#detail",
        url: "https://app.example/api/preview-images/pv-1/handle-1",
      },
    ]);
    expect(JSON.stringify(payload)).not.toContain(Buffer.from(png).toString("base64"));
    expect(JSON.stringify(payload)).not.toContain("data:image");
  });

  it("rewrites interactive images to handle URLs in bootstrap, including nested templates", async () => {
    const bundle = await packHtml(
      bytes(
        '<img src=" photo.png " srcset="photo.png 1x, other.png 2x"><template><img src=" icons.svg#detail "></template>',
      ),
      async (reference) =>
        ({
          data: reference.includes(".svg")
            ? bytes('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')
            : png,
          absolutePath: `/project/${reference}`,
        }) as never,
      new AbortController().signal,
      true,
      async (image) => ({
        url:
          image.mediaType === "image/svg+xml"
            ? "https://app.example/api/preview-images/pv-1/handle-svg"
            : "https://app.example/api/preview-images/pv-1/handle-png",
      }),
    );
    const { JSDOM } = await import("jsdom");
    const html = createHtmlDocument(bundle);
    const script = /<script>([\s\S]*)<\/script>/u.exec(html)?.[1];
    expect(script).toBeTruthy();
    const dom = new JSDOM("<!doctype html><body></body>", {
      runScripts: "dangerously",
      url: "https://app.example/",
    });
    dom.window.eval(script!);
    const doc = dom.window.document;
    const image = doc.querySelector("img");
    expect(image?.getAttribute("src")).toBe(
      "https://app.example/api/preview-images/pv-1/handle-png",
    );
    expect(image?.hasAttribute("srcset")).toBe(false);
    expect(doc.querySelector("template")?.content.querySelector("img")?.getAttribute("src")).toBe(
      "https://app.example/api/preview-images/pv-1/handle-svg#detail",
    );
    dom.window.close();
  });

  it("skips an interactive image whose registration fails without failing later images", async () => {
    const registered: number[] = [];
    const bundle = await packHtml(
      bytes('<img src="first.png"><img src="second.png">'),
      async (reference) => ({ data: png, absolutePath: `/project/${reference}` }) as never,
      new AbortController().signal,
      true,
      async (image) => {
        registered.push(image.data.byteLength);
        return registered.length === 1
          ? { failure: "image" as const }
          : { url: "https://app.example/api/preview-images/pv-1/second" };
      },
    );
    expect(registered).toHaveLength(2);
    expect(bundle.images).toEqual([
      {
        kind: "image",
        reference: "second.png",
        mediaType: "image/png",
        url: "https://app.example/api/preview-images/pv-1/second",
      },
    ]);
  });

  it("cancels interactive image registration with the packing signal", async () => {
    const controller = new AbortController();
    await expect(
      packHtml(
        bytes('<img src="photo.png">'),
        async () => ({ data: png, absolutePath: "/project/photo.png" }) as never,
        controller.signal,
        true,
        async (_image, signal) => {
          controller.abort();
          signal.throwIfAborted();
          return { url: "https://app.example/api/preview-images/pv-1/photo" };
        },
      ),
    ).rejects.toThrow();
  });

  it("reports systemic registration failure and removes skipped local image src attributes", async () => {
    const registered: string[] = [];
    const bundle = await packHtml(
      bytes(
        '<img src="photo.png" srcset="photo.png 2x"><img src="other.png"><template><img src="tpl.png"></template><script src="app.js"></script>',
      ),
      async (reference) =>
        ({
          data: reference === "app.js" ? bytes("window.__ran=true") : png,
          absolutePath: `/project/${reference}`,
        }) as never,
      new AbortController().signal,
      true,
      async (image) => {
        registered.push(image.mediaType);
        return { failure: "insecure-context" };
      },
    );
    expect(registered).toEqual(["image/png"]);
    expect(bundle.imageIssue).toBe("insecure-context");
    expect(new Set(bundle.skippedImages)).toEqual(new Set(["photo.png", "other.png", "tpl.png"]));
    expect(bundle.images).toEqual([]);
    expect(bundle.assets).toEqual([
      expect.objectContaining({ kind: "script", reference: "app.js" }),
    ]);

    const { JSDOM } = await import("jsdom");
    const html = createHtmlDocument(bundle);
    const script = /<script>([\s\S]*)<\/script>/u.exec(html)?.[1];
    const dom = new JSDOM("<!doctype html><body></body>", {
      runScripts: "dangerously",
      url: "https://app.example/",
    });
    dom.window.URL.createObjectURL = () => "blob:mock-script";
    dom.window.URL.revokeObjectURL = () => {};
    dom.window.eval(script!);
    const images = [...dom.window.document.querySelectorAll("img")];
    const templateImages = [...dom.window.document.querySelectorAll("template")].flatMap(
      (template) => [...template.content.querySelectorAll("img")],
    );
    for (const element of [...images, ...templateImages]) {
      expect(element.hasAttribute("src")).toBe(false);
      expect(element.hasAttribute("srcset")).toBe(false);
    }
    expect(dom.window.document.querySelector("script[src]")?.getAttribute("src")).toMatch(
      /^blob:/u,
    );
    dom.window.close();
  });

  it("stops reading remaining images after the image service becomes unavailable", async () => {
    const reads: string[] = [];
    const bundle = await packHtml(
      bytes('<img src="one.png"><img src="two.png"><img src="three.png">'),
      async (reference) => {
        reads.push(reference);
        return { data: png, absolutePath: `/project/${reference}` } as never;
      },
      new AbortController().signal,
      true,
      async () => ({ failure: "unavailable" }),
    );
    expect(reads).toEqual(["one.png"]);
    expect(bundle.imageIssue).toBe("unavailable");
    expect(bundle.skippedImages).toEqual(["one.png", "two.png", "three.png"]);
  });

  it("keeps per-image failures isolated without a systemic image issue", async () => {
    let calls = 0;
    const bundle = await packHtml(
      bytes('<img src="bad.png"><img src="ok.png">'),
      async () => ({ data: png, absolutePath: "/project/x.png" }) as never,
      new AbortController().signal,
      true,
      async () => {
        calls += 1;
        return calls === 1
          ? { failure: "image" as const }
          : { url: "https://app.example/api/preview-images/pv-0123456789abcdef/ok-handle-1234" };
      },
    );
    expect(calls).toBe(2);
    expect(bundle.imageIssue).toBeUndefined();
    expect(bundle.skippedImages).toEqual(["bad.png"]);
    expect(bundle.images).toHaveLength(1);
    expect(bundle.images?.[0]?.reference).toBe("ok.png");
  });

  it("reads a complete 4 MiB image in bounded ranges and rejects premature EOF", async () => {
    const address = sessionFileAddress("session", "/project/page.html");
    const content = new Uint8Array(4 * 1024 * 1024);
    content.set(png);
    const calls: Array<{ offset: number; length: number }> = [];
    const read = createReadHtmlRelative(
      async (_address, path, _signal, _absolute, range) => {
        const window = range!;
        calls.push(window);
        const data = content.slice(window.offset, window.offset + window.length);
        return {
          ok: true,
          value: {
            absolutePath: `/project/${path}`,
            version: "1",
            bytes: content.length,
            offset: window.offset,
            data,
            eof: path === "short.png" || window.offset + data.length >= content.length,
          },
        };
      },
      address,
      new AbortController().signal,
      () => {},
    );
    const image = await read("ok.png", new AbortController().signal, true, content.length);
    expect(image.data.byteLength).toBe(content.byteLength);
    expect(Buffer.compare(Buffer.from(image.data), Buffer.from(content))).toBe(0);
    expect(calls.every(({ length }) => length <= 2 * 1024 * 1024)).toBe(true);
    expect(calls.at(-1)).toEqual({ offset: content.length, length: 1 });
    await expect(
      read("short.png", new AbortController().signal, true, content.length),
    ).rejects.toThrow("incomplete");
  });

  it("counts bytes from rejected images against the total read budget", async () => {
    const address = sessionFileAddress("session", "/project/page.html");
    const content = new Uint8Array(4 * 1024 * 1024);
    let transferred = 0;
    const read = createReadHtmlRelative(
      async (_address, path, _signal, _absolute, range) => {
        const window = range!;
        const data = content.slice(window.offset, window.offset + window.length);
        transferred += data.length;
        return {
          ok: true,
          value: {
            absolutePath: `/project/${path}`,
            version: window.offset === content.length ? "changed" : "1",
            bytes: content.length,
            offset: window.offset,
            data,
            eof: window.offset + data.length >= content.length,
          },
        };
      },
      address,
      new AbortController().signal,
      () => {},
    );
    const html = Array.from({ length: 10 }, (_, index) => `<img src="${index}.png">`).join("");
    const bundle = await packHtml(bytes(html), read, new AbortController().signal, false);
    expect(bundle.assets).toEqual([]);
    expect(transferred).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(transferred).toBeGreaterThan(4 * 1024 * 1024);
  });

  it("resolves Windows-style relative image separators without changing script reads", async () => {
    const address = sessionFileAddress("session", "C:/project/page.html");
    const paths: string[] = [];
    const read = createReadHtmlRelative(
      async (_address, path) => {
        paths.push(path);
        return {
          ok: true,
          value: {
            absolutePath: `C:/project/${path}`,
            version: "1",
            bytes: png.length,
            offset: 0,
            data: png,
            eof: true,
          },
        };
      },
      address,
      new AbortController().signal,
      () => {},
    );
    await read("images\\logo.png", new AbortController().signal, true);
    expect(paths[0]).toBe("images/logo.png");
    await expect(read("scripts\\app.js", new AbortController().signal)).rejects.toThrow();
  });

  it("packs static images independently of failed reads and preserves remote and data sources", async () => {
    const data = bytes(
      '<img src="./图片%20样例.png"><img src="missing.png"><img src="./图片%20样例.png"><img src="https://example.com/a.png"><img src="data:image/png;base64,AA==">',
    );
    const requested: string[] = [];
    const bundle = await packHtml(
      data,
      async (reference) => {
        requested.push(reference);
        if (reference === "missing.png") {
          throw new Error("denied");
        }
        return { data: png, absolutePath: "/workspace/图片 样例.png" } as never;
      },
      new AbortController().signal,
      false,
    );
    expect(requested).toEqual(["./图片%20样例.png", "missing.png"]);
    expect(bundle.assets).toEqual([
      expect.objectContaining({ kind: "image", reference: "./图片%20样例.png" }),
    ]);
    const html = createBasicHtmlDocument(bundle.data, bundle.assets);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const images = [...doc.querySelectorAll("img")];
    expect(images[0]?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgoA");
    expect(images[2]?.getAttribute("src")).toBe(images[0]?.getAttribute("src"));
    expect(images[3]?.getAttribute("src")).toBe("https://example.com/a.png");
    expect(images[4]?.getAttribute("src")).toBe("data:image/png;base64,AA==");
    expect(
      doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content"),
    ).toContain("img-src data:");
    expect(() => createHtmlDocument(bundle)).toThrow("interactive");
  });

  it("keeps basic mode independent of scripts and bounds unsuccessful image reads", async () => {
    const html =
      '<script src="bad.js"></script>' +
      Array.from({ length: 70 }, (_, i) => `<img src="${i}.png">`).join("");
    let reads = 0;
    const bundle = await packHtml(
      bytes(html),
      async () => {
        reads += 1;
        throw new Error("missing");
      },
      new AbortController().signal,
      false,
    );
    expect(reads).toBe(64);
    expect(bundle.assets).toEqual([]);
  });

  it("resolves basic images beside the source even when the document has a base href", async () => {
    const calls: string[] = [];
    const bundle = await packHtml(
      bytes('<base href="https://example.com/assets/"><img src="photo.png"><img src="/photo.png">'),
      async (reference) => {
        calls.push(reference);
        return { data: png, absolutePath: `/project/${reference}` } as never;
      },
      new AbortController().signal,
      false,
    );
    expect(calls).toEqual(["photo.png", "/photo.png"]);
    expect(bundle.assets.map((asset) => asset.reference)).toEqual(["photo.png", "/photo.png"]);
  });

  it("packs well-formed SVG as an image and rejects malformed XML and doctypes", async () => {
    const samples: Record<string, string> = {
      "ok.svg": '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      "bad.svg": '<svg xmlns="http://www.w3.org/2000/svg"><rect></svg>',
      "entity.svg":
        '<!DOCTYPE svg [<!ENTITY x "hello">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>',
      "fake.svg": '<html xmlns="http://www.w3.org/1999/xhtml"></html>',
    };
    const html = Object.keys(samples)
      .map((name) => `<img src="${name}">`)
      .join("");
    const bundle = await packHtml(
      bytes(html),
      async (name) =>
        ({
          data: bytes(samples[name]!),
          absolutePath: `/project/${name}`,
        }) as never,
      new AbortController().signal,
      false,
    );
    expect(bundle.assets).toEqual([
      expect.objectContaining({ reference: "ok.svg", mediaType: "image/svg+xml" }),
    ]);
    expect(createBasicHtmlDocument(bundle.data, bundle.assets)).toContain(
      "data:image/svg+xml;base64,",
    );
  });

  it("preserves SVG fragment identifiers in basic preview", async () => {
    const bundle = await packHtml(
      bytes('<img src="icons.svg#detail">'),
      async () =>
        ({
          data: bytes('<svg xmlns="http://www.w3.org/2000/svg"><view id="detail"/></svg>'),
          absolutePath: "/project/icons.svg",
        }) as never,
      new AbortController().signal,
      false,
    );
    const doc = new DOMParser().parseFromString(
      createBasicHtmlDocument(bundle.data, bundle.assets),
      "text/html",
    );
    expect(doc.querySelector("img")?.getAttribute("src")).toMatch(
      /^data:image\/svg\+xml;base64,.*#detail$/u,
    );
  });

  it("rejects cancellation without publishing a partial bundle", async () => {
    const controller = new AbortController();
    await expect(
      packHtml(
        bytes('<img src="image.png">'),
        async () => {
          controller.abort();
          throw new Error("cancelled");
        },
        controller.signal,
        false,
      ),
    ).rejects.toThrow();
  });

  it("skips oversized and non-image bytes without failing later images", async () => {
    const data = bytes('<img src="large.png"><img src="invalid.png"><img src="ok.png">');
    const bundle = await packHtml(
      data,
      async (reference) =>
        ({
          data:
            reference === "large.png"
              ? new Uint8Array(4 * 1024 * 1024 + 1)
              : reference === "invalid.png"
                ? bytes("not an image")
                : png,
          absolutePath: reference,
        }) as never,
      new AbortController().signal,
      false,
    );
    expect(bundle.assets.map((asset) => asset.reference)).toEqual(["ok.png"]);
  });

  it("passes decoded relative and absolute paths to the original session reader and tracks results", async () => {
    const calls: unknown[] = [];
    const resources: string[] = [];
    const address = sessionFileAddress("web-remote:peer:session", "/project/page.html");
    const read = createReadHtmlRelative(
      async (source, path, _signal, absolute) => {
        calls.push({ source, path, absolute });
        return {
          ok: true,
          value: {
            absolutePath: "/outside/图片 样例.png",
            data: png,
            version: "1",
            offset: 0,
            eof: true,
          },
        };
      },
      address,
      new AbortController().signal,
      (resource) => resources.push(resource),
    );
    await read("../图片%20样例.png?size=1#top", new AbortController().signal, true);
    await read("/outside/图片%20样例.png", new AbortController().signal, true);
    expect(calls).toEqual([
      { source: address, path: "../图片 样例.png", absolute: false },
      { source: address, path: "/outside/图片 样例.png", absolute: true },
    ]);
    expect(resources).toEqual([
      sessionFileAddress("web-remote:peer:session", "/outside/图片 样例.png"),
      sessionFileAddress("web-remote:peer:session", "/outside/图片 样例.png"),
    ]);
    await expect(
      read("%2F%2Fevil/image.png", new AbortController().signal, true),
    ).rejects.toThrow();
  });
});
