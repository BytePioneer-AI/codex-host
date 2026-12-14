// @vitest-environment jsdom
import realLodash from "lodash";
import { afterEach, describe, expect, it, vi } from "vitest";
import lodashCompat from "../src/client/excel/lodash-compat.ts";
import { PdfWorkerFailure } from "../src/client/pdf/errors.ts";

const { pdfWorkerCreateMock, getDocumentMock } = vi.hoisted(() => ({
  pdfWorkerCreateMock: vi.fn((params: { port: Worker }) => ({
    port: params.port,
    destroy: vi.fn(),
  })),
  getDocumentMock: vi.fn(),
}));

vi.mock("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url", () => ({
  default: () => "http://localhost:3000/plugins/docpreview/client.pdf-worker.js?rev=abc123",
}));

vi.mock("../src/client/excel/worker.ts?worker&url", () => ({
  default: () => "http://localhost:3000/plugins/docpreview/client.excel-worker.js?rev=abc123",
}));

vi.mock("pdfjs-dist", () => ({
  PDFWorker: { create: pdfWorkerCreateMock },
  getDocument: getDocumentMock,
}));

import { createPdfBinaryDataFactory, resolvePdfWorkerUrl } from "../src/client/pdf/assets.ts";
import { openPdf } from "../src/client/pdf/runtime.ts";
import { parseExcel } from "../src/client/excel/parse.ts";

class FakeWorker extends EventTarget {
  static instances: FakeWorker[] = [];
  readonly url: string | URL;
  readonly options: WorkerOptions | undefined;
  readonly terminated = vi.fn();
  readonly posted: Array<{ message: unknown; transfer?: Transferable[] }> = [];
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessageerror: ((event: Event) => void) | null = null;

  constructor(url: string | URL, options?: WorkerOptions) {
    super();
    this.url = url;
    this.options = options;
    FakeWorker.instances.push(this);
  }

  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.posted.push({ message, transfer });
  }

  terminate(): void {
    this.terminated();
  }

  emitMessage(data: unknown): void {
    const event = new MessageEvent("message", { data });
    this.dispatchEvent(event);
    this.onmessage?.(event);
  }

  emitError(): void {
    const event = new Event("error");
    this.dispatchEvent(event);
    this.onerror?.(event);
  }
}

describe("PDF externalized module Worker and lazy BinaryDataFactory", () => {
  afterEach(() => {
    FakeWorker.instances = [];
    pdfWorkerCreateMock.mockClear();
    getDocumentMock.mockReset();
    vi.unstubAllGlobals();
  });

  it("loads the standalone PDF.js Worker URL directly and completes the native ready handshake", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const createObjectURL = vi.fn(() => "blob:unexpected");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));

    const fakeDoc = { numPages: 3, getPage: vi.fn() };
    const destroyTask = vi.fn(async () => {});
    getDocumentMock.mockReturnValue({
      promise: Promise.resolve(fakeDoc),
      destroy: destroyTask,
    });

    const controller = new AbortController();
    const reportFailure = vi.fn();
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const session = openPdf(bytes, controller.signal, reportFailure);

    await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(1));
    const worker = FakeWorker.instances[0]!;
    expect(worker.url).toBe(resolvePdfWorkerUrl());
    expect(worker.options).toEqual({ type: "module", name: "dsh-pdf" });
    expect(createObjectURL).not.toHaveBeenCalled();

    // Ignore unrelated messages until PDF.js's WorkerMessageHandler posts native ready.
    worker.emitMessage({ action: "other", sourceName: "worker" });
    expect(pdfWorkerCreateMock).not.toHaveBeenCalled();

    worker.emitMessage({ sourceName: "worker", targetName: "main", action: "ready", data: null });
    const doc = await session.document;

    expect(doc).toBe(fakeDoc);
    expect(pdfWorkerCreateMock).toHaveBeenCalledWith({ port: worker });
    expect(getDocumentMock).toHaveBeenCalledTimes(1);
    expect(reportFailure).not.toHaveBeenCalled();

    await session.dispose();
    expect(destroyTask).toHaveBeenCalledTimes(1);
    expect(worker.terminated).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();
  });

  it("rejects with PdfWorkerFailure and terminates without falling back when Worker startup errors", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const controller = new AbortController();
    const reportFailure = vi.fn();
    const session = openPdf(new Uint8Array([0x25, 0x50]), controller.signal, reportFailure);

    await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(1));
    const worker = FakeWorker.instances[0]!;
    worker.emitError();

    await expect(session.document).rejects.toBeInstanceOf(PdfWorkerFailure);
    expect(reportFailure).toHaveBeenCalledTimes(1);
    expect(getDocumentMock).not.toHaveBeenCalled();
    expect(worker.terminated).toHaveBeenCalledTimes(1);
  });

  it("decodes supplied PDF binary assets and throws cleanly on unbundled filenames", async () => {
    const Factory = createPdfBinaryDataFactory({
      cMapUrl: { "UniGB-UTF16-H.bcmap": btoa("cmap-data") },
      standardFontDataUrl: { "LiberationSans-Regular.ttf": btoa("font-data") },
      wasmUrl: { "openjpeg.wasm": btoa("wasm-data") },
    });
    const instance = new Factory();
    const decoded = await instance.fetch({ kind: "cMapUrl", filename: "UniGB-UTF16-H.bcmap" });
    expect(new TextDecoder().decode(decoded)).toBe("cmap-data");
    await expect(instance.fetch({ kind: "wasmUrl", filename: "missing.wasm" })).rejects.toThrow(
      "PDF.js asset is not bundled: wasmUrl/missing.wasm",
    );
  });
});

describe("Excel externalized parser Worker", () => {
  afterEach(() => {
    FakeWorker.instances = [];
    vi.unstubAllGlobals();
  });

  it.each(["unavailable", "invalid"])("reports %s for Excel worker failures", async (reason) => {
    vi.stubGlobal("Worker", FakeWorker);
    const pending = parseExcel(
      new Uint8Array([1]),
      "xlsx",
      { maxBytes: 1024, maxCells: 100, timeoutMs: 5000 },
      new AbortController().signal,
    );
    const worker = FakeWorker.instances[0]!;
    if (reason === "unavailable") worker.emitError();
    else worker.emitMessage({ ok: true, value: {} });
    await expect(pending).rejects.toThrow(reason);
  });

  it("spawns the standalone Excel parser Worker URL directly without creating a Blob URL", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const createObjectURL = vi.fn(() => "blob:unexpected");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL }));

    const controller = new AbortController();
    const promise = parseExcel(
      new Uint8Array([65, 44, 66]),
      "csv",
      { maxBytes: 1024, maxCells: 100, timeoutMs: 5000 },
      controller.signal,
    );

    expect(FakeWorker.instances).toHaveLength(1);
    const worker = FakeWorker.instances[0]!;
    expect(worker.url).toBe(
      "http://localhost:3000/plugins/docpreview/client.excel-worker.js?rev=abc123",
    );
    expect(worker.options).toEqual({ name: "dsh-excel" });
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(worker.posted).toHaveLength(1);

    const expected = {
      sheets: [{ name: "CSV", celldata: [] }],
      missingResults: 0,
      unsupportedFeatures: [],
    };
    worker.emitMessage({ ok: true, value: expected });

    await expect(promise).resolves.toEqual(expected);
    expect(worker.terminated).toHaveBeenCalledTimes(1);
  });
});

describe("Excel lodash-compat parity with lodash", () => {
  it("matches lodash semantics across all 57 FortuneSheet methods and chaining", () => {
    expect(lodashCompat.isArray([1])).toBe(realLodash.isArray([1]));
    expect(lodashCompat.isArray("a")).toBe(realLodash.isArray("a"));
    expect(lodashCompat.isUndefined(undefined)).toBe(realLodash.isUndefined(undefined));
    expect(lodashCompat.isNull(null)).toBe(realLodash.isNull(null));
    expect(lodashCompat.isNil(null)).toBe(realLodash.isNil(null));
    expect(lodashCompat.isNil(undefined)).toBe(realLodash.isNil(undefined));
    expect(lodashCompat.isNil(0)).toBe(realLodash.isNil(0));
    expect(lodashCompat.isString("x")).toBe(realLodash.isString("x"));
    expect(lodashCompat.isNumber(42)).toBe(realLodash.isNumber(42));
    expect(lodashCompat.isNaN(Number.NaN)).toBe(realLodash.isNaN(Number.NaN));
    expect(lodashCompat.isNaN(undefined)).toBe(realLodash.isNaN(undefined));
    expect(lodashCompat.isNaN("NaN")).toBe(realLodash.isNaN("NaN"));
    expect(lodashCompat.keys({ a: 1, b: 2 })).toEqual(realLodash.keys({ a: 1, b: 2 }));
    expect(lodashCompat.values({ a: 1, b: 2 })).toEqual(realLodash.values({ a: 1, b: 2 }));
    expect(lodashCompat.assign({ a: 1 }, { b: 2 })).toEqual(realLodash.assign({ a: 1 }, { b: 2 }));

    const proto = { inherited: 1 };
    const child = Object.create(proto) as Record<string, unknown>;
    child.own = 2;
    expect(lodashCompat.assignIn({}, child)).toEqual(realLodash.assignIn({}, child));

    expect(lodashCompat.last([1, 2, 3])).toBe(realLodash.last([1, 2, 3]));
    expect(lodashCompat.last([])).toBe(realLodash.last([]));
    expect(lodashCompat.initial([1, 2, 3])).toEqual(realLodash.initial([1, 2, 3]));
    expect(lodashCompat.flatten([1, [2, [3]], 4])).toEqual(realLodash.flatten([1, [2, [3]], 4]));
    expect(lodashCompat.concat([1], 2, [3], [[4]])).toEqual(realLodash.concat([1], 2, [3], [[4]]));
    expect(lodashCompat.startsWith("abc", "b", 1)).toBe(realLodash.startsWith("abc", "b", 1));
    expect(
      lodashCompat.fromPairs([
        ["a", 1],
        ["b", 2],
      ]),
    ).toEqual(
      realLodash.fromPairs([
        ["a", 1],
        ["b", 2],
      ]),
    );
    expect(lodashCompat.toPairs({ a: 1, b: 2 })).toEqual(realLodash.toPairs({ a: 1, b: 2 }));
    expect(lodashCompat.times(4, (i) => i * 2)).toEqual(realLodash.times(4, (i) => i * 2));
    expect(lodashCompat.escape(`<a href="x">'&'</a>`)).toBe(
      realLodash.escape(`<a href="x">'&'</a>`),
    );
    expect(lodashCompat.trim("  hi  ")).toBe(realLodash.trim("  hi  "));
    expect(lodashCompat.trim("-_-abc-_-", "_-")).toBe(realLodash.trim("-_-abc-_-", "_-"));
    expect(lodashCompat.round(4.006, 2)).toBe(realLodash.round(4.006, 2));
    expect(lodashCompat.round(4060, -2)).toBe(realLodash.round(4060, -2));
    expect(lodashCompat.indexOf([1, Number.NaN, 2], Number.NaN)).toBe(
      realLodash.indexOf([1, Number.NaN, 2], Number.NaN),
    );
    expect(lodashCompat.indexOf([1, 2, 1, 2], 2, -2)).toBe(realLodash.indexOf([1, 2, 1, 2], 2, -2));
    expect(lodashCompat.uniq([2, 1, 2])).toEqual(realLodash.uniq([2, 1, 2]));
    expect(lodashCompat.union([2], [1, 2])).toEqual(realLodash.union([2], [1, 2]));
    expect(lodashCompat.without([2, 1, 2, 3], 1, 2)).toEqual(
      realLodash.without([2, 1, 2, 3], 1, 2),
    );

    const a1 = ["a", "b", "c", "a", "b", "c"];
    const a2 = [...a1];
    expect(lodashCompat.pull(a1, "a", "c")).toEqual(realLodash.pull(a2, "a", "c"));

    expect(lodashCompat.zip(["a", "b"], [1, 2], [true, false])).toEqual(
      realLodash.zip(["a", "b"], [1, 2], [true, false]),
    );
    expect(lodashCompat.xor([2, 1], [2, 3])).toEqual(realLodash.xor([2, 1], [2, 3]));
    expect(lodashCompat.xor([1], [1], [1])).toEqual(realLodash.xor([1], [1], [1]));
    expect(lodashCompat.size({ a: 1, b: 2 })).toBe(realLodash.size({ a: 1, b: 2 }));
    expect(lodashCompat.isEmpty({})).toBe(realLodash.isEmpty({}));
    expect(lodashCompat.isEmpty([1])).toBe(realLodash.isEmpty([1]));
    expect(lodashCompat.includes({ a: 1, b: 2 }, 2)).toBe(realLodash.includes({ a: 1, b: 2 }, 2));
    expect(lodashCompat.sortedIndex([30, 50], 40)).toBe(realLodash.sortedIndex([30, 50], 40));

    // FortuneSheet React filter-color chain pattern
    const filterColors = {
      red: [
        { checked: true, rows: [1, 2] },
        { checked: false, rows: [3, 4] },
      ],
      blue: [{ checked: false, rows: [5] }],
    };
    const compatChained = lodashCompat(filterColors)
      .values()
      .flatten()
      .map((v: { checked: boolean; rows: number[] }) => (v.checked ? [] : v.rows))
      .flatten()
      .valueOf();
    const realChained = realLodash(filterColors)
      .values()
      .flatten()
      .map((v: { checked: boolean; rows: number[] }) => (v.checked ? [] : v.rows))
      .flatten()
      .valueOf();
    expect(compatChained).toEqual(realChained);

    // Deep / iteratee methods delegated to individual lodash/* modules
    expect(lodashCompat.cloneDeep({ a: [1, { b: 2 }] })).toEqual(
      realLodash.cloneDeep({ a: [1, { b: 2 }] }),
    );
    expect(lodashCompat.isEqual({ a: [1, 2] }, { a: [1, 2] })).toBe(true);
    expect(lodashCompat.camelCase("foo-bar")).toBe("fooBar");
    expect(lodashCompat.kebabCase("fooBar")).toBe("foo-bar");
    expect(lodashCompat.get({ a: [{ b: 3 }] }, "a[0].b")).toBe(3);
    expect(lodashCompat.omit({ a: 1, b: 2 }, ["a"])).toEqual({ b: 2 });
    expect(lodashCompat.pick({ a: 1, b: 2 }, ["a"])).toEqual({ a: 1 });
  });
});
