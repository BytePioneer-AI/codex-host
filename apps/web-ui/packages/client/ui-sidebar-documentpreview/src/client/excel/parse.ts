/** Browser lifetime for the isolated spreadsheet parser. */
import excelWorkerAsset from "./worker.ts?worker&url";
import type { ExcelFormat } from "./format.ts";
import { EXCEL_UNSUPPORTED_FEATURES, type ExcelLimits, type ExcelPreview } from "./model.ts";

function resolveExcelWorkerUrl(): string {
  return typeof excelWorkerAsset === "function" ? excelWorkerAsset() : excelWorkerAsset;
}

function isCrossOriginWorkerUrl(url: string): boolean {
  if (typeof location === "undefined" || !location.origin || location.origin === "null") {
    return false;
  }
  try {
    return new URL(url, location.href).origin !== location.origin;
  } catch {
    return false;
  }
}

/**
 * Parse workbook bytes in a disposable dedicated Worker, copying the retained preview buffer.
 * @param bytes - Borrowed complete file bytes.
 * @param format - Format selected by the registered filename suffix.
 * @param limits - File, matrix, and elapsed-time limits.
 * @param signal - Document body's lifetime.
 * @returns Parsed sheets; rejects with a locale key on parser failures.
 */
export function parseExcel(
  bytes: Uint8Array<ArrayBuffer>,
  format: ExcelFormat,
  limits: ExcelLimits,
  signal: AbortSignal,
): Promise<ExcelPreview> {
  signal.throwIfAborted();
  if (bytes.byteLength > limits.maxBytes) return Promise.reject(new Error("tooLarge"));
  return new Promise((resolve, reject) => {
    const workerUrl = resolveExcelWorkerUrl();
    let blobUrl: string | undefined;
    let worker: Worker;
    try {
      if (isCrossOriginWorkerUrl(workerUrl)) {
        blobUrl = URL.createObjectURL(
          new Blob([`importScripts(${JSON.stringify(workerUrl)});\n`], {
            type: "text/javascript",
          }),
        );
        worker = new Worker(blobUrl, { name: "dsh-excel" });
      } else {
        worker = new Worker(workerUrl, { name: "dsh-excel" });
      }
    } catch (error) {
      if (blobUrl !== undefined) URL.revokeObjectURL(blobUrl);
      reject(new Error("unavailable", { cause: error }));
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
      if (blobUrl !== undefined) URL.revokeObjectURL(blobUrl);
    };
    const abort = (): void => {
      finish();
      reject(new DOMException("Excel preview closed", "AbortError"));
    };
    const fail = (reason: "invalid" | "unavailable" = "invalid"): void => {
      finish();
      reject(new Error(reason));
    };
    const timer = setTimeout(() => {
      finish();
      reject(new Error("timeout"));
    }, limits.timeoutMs);
    worker.onerror = () => fail("unavailable");
    worker.onmessageerror = () => fail();
    worker.onmessage = (event: MessageEvent<unknown>) => {
      const message = event.data;
      if (typeof message !== "object" || message === null || !("ok" in message)) {
        fail();
        return;
      }
      if (message.ok === true && "value" in message && validPreview(message.value)) {
        finish();
        resolve(message.value);
      } else if (
        message.ok === false &&
        "code" in message &&
        ["invalid", "tooLarge", "timeout", "encoding"].includes(String(message.code))
      ) {
        finish();
        reject(new Error(String(message.code)));
      } else fail();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const copy = bytes.slice();
      worker.postMessage({ bytes: copy, format, limits }, [copy.buffer]);
    } catch (error) {
      finish();
      reject(new Error("invalid", { cause: error }));
    }
  });
}

function validPreview(value: unknown): value is ExcelPreview {
  if (
    typeof value !== "object" ||
    value === null ||
    !("sheets" in value) ||
    !("missingResults" in value)
  )
    return false;
  return (
    typeof value.missingResults === "number" &&
    Number.isSafeInteger(value.missingResults) &&
    value.missingResults >= 0 &&
    "unsupportedFeatures" in value &&
    Array.isArray(value.unsupportedFeatures) &&
    value.unsupportedFeatures.every((feature: unknown) =>
      EXCEL_UNSUPPORTED_FEATURES.some((known) => known === feature),
    ) &&
    Array.isArray(value.sheets) &&
    value.sheets.length > 0 &&
    value.sheets.every(
      (sheet: unknown) =>
        typeof sheet === "object" &&
        sheet !== null &&
        "name" in sheet &&
        typeof sheet.name === "string" &&
        "celldata" in sheet &&
        Array.isArray(sheet.celldata),
    )
  );
}
