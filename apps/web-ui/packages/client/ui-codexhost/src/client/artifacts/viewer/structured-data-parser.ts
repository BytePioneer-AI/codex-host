/** Pure TypeScript structured data classification, parsing, filtering, stats, and field-level diffing. */

export type TabularDataFormat = "csv" | "tsv" | "xlsx" | "xls";
export type HierarchicalDataFormat = "json" | "yaml" | "toml" | "xml";
export type StructuredDataFormat = TabularDataFormat | HierarchicalDataFormat;
export type SortDirection = "asc" | "desc" | null;

export interface ParsedDelimitedTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly totalRows: number;
  readonly totalCols: number;
  readonly truncated: boolean;
}

export interface ParsedTableSheet extends ParsedDelimitedTable {
  readonly name: string;
}

export interface ParsedWorkbookResult {
  readonly sheets: readonly ParsedTableSheet[];
  readonly unsupportedFeatures: readonly string[];
  readonly missingResults: number;
}

export interface FilteredTableRow {
  readonly originalIndex: number;
  readonly cells: readonly string[];
}

export interface FilterAndSortOptions {
  readonly query?: string | undefined;
  readonly columnFilters?: Readonly<Record<number, string>> | undefined;
  readonly sortCol?: number | null | undefined;
  readonly sortDir?: SortDirection | undefined;
}

export interface NumericColumnStat {
  readonly colIndex: number;
  readonly header: string;
  readonly count: number;
  readonly min: number;
  readonly max: number;
  readonly avg: number;
  readonly sum: number;
}

export type StructuredParseResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly error: string;
      readonly line?: number | undefined;
      readonly column?: number | undefined;
    };

export type StructuredDiffKind = "added" | "removed" | "changed";

export interface StructuredDiffEntry {
  readonly path: string;
  readonly kind: StructuredDiffKind;
  readonly before?: unknown;
  readonly after?: unknown;
}

export interface StructuredDiffResult {
  readonly entries: readonly StructuredDiffEntry[];
  readonly counts: {
    readonly added: number;
    readonly removed: number;
    readonly changed: number;
    readonly total: number;
  };
  readonly truncated: boolean;
}

export interface ExcelCellEntryLike {
  readonly r: number;
  readonly c: number;
  readonly v?: {
    readonly m?: string | number | null | undefined;
    readonly v?: string | number | boolean | null | undefined;
  } | null;
}

export interface ExcelSheetLike {
  readonly name: string;
  readonly celldata?: readonly ExcelCellEntryLike[] | undefined;
}

export const DEFAULT_MAX_TABLE_ROWS = 10_000;
export const DEFAULT_MAX_DIFF_ENTRIES = 2_000;

const DEFAULT_EXCEL_LIMITS = {
  maxBytes: 16 * 1024 * 1024,
  maxCells: 250_000,
  timeoutMs: 15_000,
} as const;

const EXT_FORMAT_MAP: Readonly<Record<string, StructuredDataFormat>> = {
  csv: "csv",
  tsv: "tsv",
  tab: "tsv",
  xlsx: "xlsx",
  xlsm: "xlsx",
  xls: "xls",
  json: "json",
  jsonl: "json",
  ndjson: "json",
  jsonc: "json",
  hujson: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  xml: "xml",
  plist: "xml",
  xsd: "xml",
  rss: "xml",
  atom: "xml",
};

const MIME_FORMAT_MAP: Readonly<Record<string, StructuredDataFormat>> = {
  "text/csv": "csv",
  "application/csv": "csv",
  "text/tab-separated-values": "tsv",
  "text/tsv": "tsv",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xls",
  "application/json": "json",
  "text/json": "json",
  "application/yaml": "yaml",
  "text/yaml": "yaml",
  "text/x-yaml": "yaml",
  "application/x-yaml": "yaml",
  "application/toml": "toml",
  "text/toml": "toml",
  "application/xml": "xml",
  "text/xml": "xml",
};

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
  '"': '"',
  "\\": "\\",
  "/": "/",
  "0": "\0",
};

export function isTabularDataFormat(format: StructuredDataFormat): format is TabularDataFormat {
  return format === "csv" || format === "tsv" || format === "xlsx" || format === "xls";
}

export function isHierarchicalDataFormat(
  format: StructuredDataFormat,
): format is HierarchicalDataFormat {
  return format === "json" || format === "yaml" || format === "toml" || format === "xml";
}

export function isSpreadsheetFormat(format: StructuredDataFormat): format is "xlsx" | "xls" {
  return format === "xlsx" || format === "xls";
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function classifyDataEntry(entryPath: string, mediaType?: string): StructuredDataFormat {
  const clean = entryPath.split(/[?#]/u, 1)[0] ?? "";
  const base = clean.slice(Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  if (dot > 0) {
    const ext = base.slice(dot + 1).toLowerCase();
    const mapped = EXT_FORMAT_MAP[ext];
    if (mapped !== undefined) return mapped;
  }
  const mime = (mediaType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const byMime = MIME_FORMAT_MAP[mime];
  if (byMime !== undefined) return byMime;
  if (mime.endsWith("+json")) return "json";
  if (mime.endsWith("+xml")) return "xml";
  return "json";
}

/* ==================== RFC-4180 CSV / TSV & Excel ==================== */

function normalizeHeaders(rawHeaderRow: readonly string[], colCount: number): string[] {
  const allBlank = rawHeaderRow.every((cell) => cell.trim().length === 0);
  return Array.from({ length: colCount }, (_, i) => {
    const raw = allBlank ? "" : (rawHeaderRow[i] ?? "").trim();
    return raw.length > 0 ? raw : `Col ${String(i + 1)}`;
  });
}

export function parseDelimitedTable(
  text: string,
  delimiter: "," | "\t",
  maxRows: number = DEFAULT_MAX_TABLE_ROWS,
): ParsedDelimitedTable {
  const input = stripBom(text);
  if (input.length === 0) {
    return { headers: [], rows: [], totalRows: 0, totalCols: 0, truncated: false };
  }

  const rawRows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStart = true;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else inQuotes = false;
      } else field += ch;
    } else if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldStart = true;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      row.push(field);
      rawRows.push(row);
      row = [];
      field = "";
      fieldStart = true;
    } else {
      field += ch;
      fieldStart = false;
    }
  }
  if (!fieldStart || row.length > 0 || field.length > 0) {
    row.push(field);
    rawRows.push(row);
  }
  while (rawRows.length > 0) {
    const last = rawRows[rawRows.length - 1]!;
    if (last.length === 1 && last[0] === "") rawRows.pop();
    else break;
  }
  if (rawRows.length === 0) {
    return { headers: [], rows: [], totalRows: 0, totalCols: 0, truncated: false };
  }

  const firstRow = rawRows[0]!;
  const allDataRows = rawRows.slice(1);
  const totalRows = allDataRows.length;
  const safeLimit = Math.max(0, maxRows);
  const truncated = totalRows > safeLimit;
  const kept = truncated ? allDataRows.slice(0, safeLimit) : allDataRows;

  let maxCols = firstRow.length;
  for (const dataRow of kept) if (dataRow.length > maxCols) maxCols = dataRow.length;
  if (maxCols === 0) {
    return { headers: [], rows: [], totalRows: 0, totalCols: 0, truncated: false };
  }

  return {
    headers: normalizeHeaders(firstRow, maxCols),
    rows: kept.map((r) =>
      r.length === maxCols ? r : Array.from({ length: maxCols }, (_, i) => r[i] ?? ""),
    ),
    totalRows,
    totalCols: maxCols,
    truncated,
  };
}

export function serializeTableToCsv(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  delimiter: "," | "\t" = ",",
): string {
  const esc = (cell: string): string =>
    cell.includes(delimiter) || cell.includes('"') || cell.includes("\n") || cell.includes("\r")
      ? `"${cell.replace(/"/gu, '""')}"`
      : cell;
  const lines: string[] = [];
  if (headers.length > 0) lines.push(headers.map(esc).join(delimiter));
  for (const row of rows) lines.push(row.map(esc).join(delimiter));
  return lines.join("\n");
}

export function convertExcelSheetsToTables(
  sheets: readonly ExcelSheetLike[],
  maxRowsPerSheet: number = DEFAULT_MAX_TABLE_ROWS,
): ParsedTableSheet[] {
  const safeLimit = Math.max(0, maxRowsPerSheet);
  return sheets.map((sheet, index) => {
    const name = sheet.name.trim().length > 0 ? sheet.name : `Sheet ${String(index + 1)}`;
    let maxRow = -1;
    let maxCol = -1;
    const populated: { r: number; c: number; text: string }[] = [];

    for (const cell of sheet.celldata ?? []) {
      if (cell.r < 0 || cell.c < 0 || cell.v == null) continue;
      const text =
        cell.v.m != null && String(cell.v.m) !== ""
          ? String(cell.v.m)
          : cell.v.v != null
            ? String(cell.v.v)
            : "";
      if (text.length === 0) continue;
      populated.push({ r: cell.r, c: cell.c, text });
      if (cell.r > maxRow) maxRow = cell.r;
      if (cell.c > maxCol) maxCol = cell.c;
    }

    if (maxRow < 0 || maxCol < 0) {
      return { name, headers: [], rows: [], totalRows: 0, totalCols: 0, truncated: false };
    }

    const totalCols = maxCol + 1;
    const totalRows = Math.max(0, maxRow);
    const truncated = totalRows > safeLimit;
    const keptRowCount = Math.min(totalRows, safeLimit);
    const headerRow = new Array<string>(totalCols).fill("");
    const dataRows = Array.from({ length: keptRowCount }, () =>
      new Array<string>(totalCols).fill(""),
    );

    for (const entry of populated) {
      if (entry.r === 0) headerRow[entry.c] = entry.text;
      else if (entry.r <= keptRowCount) dataRows[entry.r - 1]![entry.c] = entry.text;
    }

    return {
      name,
      headers: normalizeHeaders(headerRow, totalCols),
      rows: dataRows,
      totalRows,
      totalCols,
      truncated,
    };
  });
}

export async function parseWorkbookTables(
  bytes: Uint8Array<ArrayBuffer>,
  format: "xlsx" | "xls",
  signal: AbortSignal,
  maxRowsPerSheet: number = DEFAULT_MAX_TABLE_ROWS,
): Promise<ParsedWorkbookResult> {
  signal.throwIfAborted();
  const { parseExcel } =
    await import("@deepseek-ai/dsh-client-ui-sidebar-documentpreview/src/client/excel/parse.ts");
  const preview = await parseExcel(bytes, format, DEFAULT_EXCEL_LIMITS, signal);
  return {
    sheets: convertExcelSheetsToTables(
      preview.sheets as readonly ExcelSheetLike[],
      maxRowsPerSheet,
    ),
    unsupportedFeatures: preview.unsupportedFeatures,
    missingResults: preview.missingResults,
  };
}

/* ==================== Table Filtering, Sorting & Stats ==================== */

const FORMATTED_NUMERIC_RE =
  /^\s*([-−+])?\s*[$€£¥₩]?\s*(\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?\s*%?\s*$/u;

export function parseNumericCellValue(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (/^[-+]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(trimmed)) {
    const plain = Number(trimmed.replace(/,/gu, ""));
    if (Number.isFinite(plain)) return plain;
  }
  if (!FORMATTED_NUMERIC_RE.test(trimmed)) return null;
  const parsed = Number(trimmed.replace(/[$€£¥₩%,\s]/gu, "").replace(/^−/u, "-"));
  return Number.isFinite(parsed) ? parsed : null;
}

export function isNumericColumn(
  rows: readonly (readonly string[])[],
  colIndex: number,
  sampleLimit = 500,
): boolean {
  let nonEmpty = 0;
  let numeric = 0;
  for (let i = 0; i < rows.length && nonEmpty < sampleLimit; i += 1) {
    const cell = rows[i]?.[colIndex] ?? "";
    if (cell.trim().length === 0) continue;
    nonEmpty += 1;
    if (parseNumericCellValue(cell) !== null) numeric += 1;
  }
  return nonEmpty > 0 && numeric / nonEmpty >= 0.8;
}

export function filterAndSortRows(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  options: FilterAndSortOptions,
): readonly FilteredTableRow[] {
  const query = options.query?.trim().toLowerCase() ?? "";
  const activeColFilters: [number, string][] = [];
  if (options.columnFilters !== undefined) {
    for (const [colKey, val] of Object.entries(options.columnFilters)) {
      const idx = Number(colKey);
      const needle = val.trim().toLowerCase();
      if (Number.isInteger(idx) && idx >= 0 && idx < headers.length && needle.length > 0) {
        activeColFilters.push([idx, needle]);
      }
    }
  }

  const matched: FilteredTableRow[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const cells = rows[i]!;
    if (query.length > 0 && !cells.some((c) => c.toLowerCase().includes(query))) continue;
    if (
      activeColFilters.length > 0 &&
      activeColFilters.some(([idx, needle]) => !(cells[idx] ?? "").toLowerCase().includes(needle))
    ) {
      continue;
    }
    matched.push({ originalIndex: i, cells });
  }

  const { sortCol, sortDir } = options;
  if (sortCol == null || sortDir == null || sortCol < 0 || sortCol >= headers.length) {
    return matched;
  }

  const dir = sortDir === "asc" ? 1 : -1;
  const numericCol = isNumericColumn(rows, sortCol);
  const decorated = matched.map((row) => {
    const raw = (row.cells[sortCol] ?? "").trim();
    return {
      row,
      raw,
      empty: raw.length === 0,
      num: numericCol ? parseNumericCellValue(raw) : null,
    };
  });

  decorated.sort((a, b) => {
    if (a.empty || b.empty)
      return a.empty && b.empty ? a.row.originalIndex - b.row.originalIndex : a.empty ? 1 : -1;
    if (a.num !== null && b.num !== null) {
      return a.num !== b.num ? (a.num - b.num) * dir : a.row.originalIndex - b.row.originalIndex;
    }
    if (a.num !== null || b.num !== null) return a.num !== null ? -1 : 1;
    const cmp = a.raw.localeCompare(b.raw, undefined, { numeric: true, sensitivity: "base" });
    return cmp !== 0 ? cmp * dir : a.row.originalIndex - b.row.originalIndex;
  });

  return decorated.map((d) => d.row);
}

export function computeNumericColumnStats(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): readonly NumericColumnStat[] {
  const stats: NumericColumnStat[] = [];
  for (let colIndex = 0; colIndex < headers.length; colIndex += 1) {
    let nonEmpty = 0;
    let count = 0;
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (let r = 0; r < rows.length; r += 1) {
      const cell = rows[r]?.[colIndex] ?? "";
      if (cell.trim().length === 0) continue;
      nonEmpty += 1;
      const value = parseNumericCellValue(cell);
      if (value === null) continue;
      count += 1;
      if (value < min) min = value;
      if (value > max) max = value;
      sum += value;
    }
    if (nonEmpty > 0 && count > 0 && count / nonEmpty >= 0.8) {
      stats.push({
        colIndex,
        header: headers[colIndex] ?? `Col ${String(colIndex + 1)}`,
        count,
        min,
        max,
        avg: sum / count,
        sum,
      });
    }
  }
  return stats;
}

export function formatStatNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Number.isInteger(value)) return value.toLocaleString("en-US");
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 1 : abs >= 1 ? 2 : 4;
  return Number(value.toFixed(digits)).toLocaleString("en-US", { maximumFractionDigits: digits });
}

/* ==================== Shared Parser Utilities & JSON ==================== */

function offsetToLineColumn(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lastNewline = -1;
  const bounded = Math.min(Math.max(0, offset), text.length);
  for (let i = 0; i < bounded; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: bounded - lastNewline };
}

class ParseSyntaxError extends Error {
  constructor(
    message: string,
    readonly line: number,
    readonly column: number,
  ) {
    super(message);
    this.name = "ParseSyntaxError";
  }
}

function runStructuredParser(fn: () => unknown, fallback: string): StructuredParseResult {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    if (error instanceof ParseSyntaxError) {
      return { ok: false, error: error.message, line: error.line, column: error.column };
    }
    return { ok: false, error: error instanceof Error ? error.message : fallback };
  }
}

function unescapeDoubleQuoted(raw: string, lineNo: number): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) throw new ParseSyntaxError("Unterminated escape sequence", lineNo, i + 1);
    const esc = raw[i]!;
    if (esc in SIMPLE_ESCAPES) {
      out += SIMPLE_ESCAPES[esc]!;
    } else if (esc === "u" || esc === "U") {
      const len = esc === "u" ? 4 : 8;
      const hex = raw.slice(i + 1, i + 1 + len);
      if (hex.length !== len || !/^[0-9a-fA-F]+$/u.test(hex)) {
        throw new ParseSyntaxError(`Invalid \\${esc} escape`, lineNo, i + 1);
      }
      out += String.fromCodePoint(Number.parseInt(hex, 16));
      i += len;
    } else {
      out += esc;
    }
  }
  return out;
}

/** Strip `//` line comments, block comments, and trailing commas for JSONC/HuJSON. */
function stripJsonCommentsAndTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }

    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < text.length) {
        const next = text[j]!;
        if (next === " " || next === "\t" || next === "\r" || next === "\n") {
          j += 1;
          continue;
        }
        if (next === "/" && text[j + 1] === "/") {
          j += 2;
          while (j < text.length && text[j] !== "\n" && text[j] !== "\r") j += 1;
          continue;
        }
        if (next === "/" && text[j + 1] === "*") {
          j += 2;
          while (j < text.length && !(text[j] === "*" && text[j + 1] === "/")) j += 1;
          j += 2;
          continue;
        }
        break;
      }
      const nextNonWs = text[j];
      if (nextNonWs === "}" || nextNonWs === "]") {
        i += 1;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function parseJsonTree(text: string): StructuredParseResult {
  const input = stripBom(text);
  try {
    return { ok: true, value: JSON.parse(input) as unknown };
  } catch (error) {
    const stripped = stripJsonCommentsAndTrailingCommas(input);
    if (stripped !== input) {
      try {
        return { ok: true, value: JSON.parse(stripped) as unknown };
      } catch {
        // Fall through to report the original JSON parse error location.
      }
    }
    const message = error instanceof Error ? error.message : "Invalid JSON";
    const lc = /line\s+(\d+)\s+column\s+(\d+)/iu.exec(message);
    if (lc !== null)
      return { ok: false, error: message, line: Number(lc[1]), column: Number(lc[2]) };
    const pos = /position\s+(\d+)/iu.exec(message);
    if (pos !== null) {
      const loc = offsetToLineColumn(input, Number(pos[1]));
      return { ok: false, error: message, line: loc.line, column: loc.column };
    }
    return { ok: false, error: message };
  }
}

/* ==================== Pure TS YAML Parser ==================== */

interface YamlLine {
  readonly indent: number;
  readonly content: string;
  readonly lineNo: number;
}

function scanYamlText(
  text: string,
  onUnquoted: (
    ch: string,
    index: number,
    depth: { bracket: number; brace: number },
  ) => boolean | void,
): { inSingle: boolean; inDouble: boolean; bracket: number; brace: number } {
  let inSingle = false;
  let inDouble = false;
  const depth = { bracket: 0, brace: 0 };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inDouble) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else {
      if (ch === "[") depth.bracket += 1;
      else if (ch === "]") depth.bracket = Math.max(0, depth.bracket - 1);
      else if (ch === "{") depth.brace += 1;
      else if (ch === "}") depth.brace = Math.max(0, depth.brace - 1);
      if (onUnquoted(ch, i, depth) === true) break;
    }
  }
  return { inSingle, inDouble, ...depth };
}

function stripYamlInlineComment(text: string): string {
  let cut = text.length;
  scanYamlText(text, (ch, i) => {
    if (ch === "#" && (i === 0 || /\s/u.test(text[i - 1]!))) {
      cut = i;
      return true;
    }
  });
  return text.slice(0, cut).trimEnd();
}

function findYamlMappingColon(text: string): number {
  let found = -1;
  scanYamlText(text, (ch, i, depth) => {
    if (ch === ":" && depth.bracket === 0 && depth.brace === 0) {
      const next = text[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        found = i;
        return true;
      }
    }
  });
  return found;
}

function isFlowBalanced(text: string): boolean {
  const state = scanYamlText(text, () => undefined);
  return !state.inSingle && !state.inDouble && state.bracket <= 0 && state.brace <= 0;
}

function parseYamlScalar(raw: string, lineNo: number): unknown {
  const s = raw.trim();
  if (!s || s === "null" || s === "Null" || s === "NULL" || s === "~") return null;
  if (s === "true" || s === "True" || s === "TRUE") return true;
  if (s === "false" || s === "False" || s === "FALSE") return false;
  if (/^[+]?\.inf$/iu.test(s)) return Infinity;
  if (/^-\.inf$/iu.test(s)) return -Infinity;
  if (/^\.nan$/iu.test(s)) return Number.NaN;
  if (s.startsWith('"') || s.startsWith("'")) {
    const q = s[0]!;
    if (s.length < 2 || !s.endsWith(q))
      throw new ParseSyntaxError("Unterminated YAML quote", lineNo, 1);
    return q === '"'
      ? unescapeDoubleQuoted(s.slice(1, -1), lineNo)
      : s.slice(1, -1).replace(/''/gu, "'");
  }
  const radixMatch = /^([-+]?)0([xo])([0-9a-fA-F_]+)$/u.exec(s);
  if (radixMatch !== null) {
    const val = Number.parseInt(radixMatch[3]!.replace(/_/gu, ""), radixMatch[2] === "x" ? 16 : 8);
    if (Number.isFinite(val)) return radixMatch[1] === "-" ? -val : val;
  }
  if (
    /^[-+]?(?:0|[1-9][0-9_]*)$/u.test(s) ||
    (/^[-+]?(?:\d[\d_]*\.\d[\d_]*|\.\d[\d_]*|\d[\d_]*)(?:[eE][-+]?\d[\d_]*)?$/u.test(s) &&
      /[.eE]/u.test(s))
  ) {
    const num = Number(s.replace(/_/gu, ""));
    if (Number.isFinite(num)) return num;
  }
  return s;
}

function parseYamlFlowValue(text: string, lineNo: number): unknown {
  let pos = 0;
  const skipWs = (): void => {
    while (pos < text.length && /\s/u.test(text[pos]!)) pos += 1;
  };
  const parseQuoted = (q: '"' | "'"): string => {
    pos += 1;
    let body = "";
    while (pos < text.length) {
      const ch = text[pos]!;
      if (q === '"' && ch === "\\") {
        body += ch + (text[pos + 1] ?? "");
        pos += 2;
      } else if (ch === q) {
        if (q === "'" && text[pos + 1] === "'") {
          body += "'";
          pos += 2;
        } else {
          pos += 1;
          return q === '"' ? unescapeDoubleQuoted(body, lineNo) : body;
        }
      } else {
        body += ch;
        pos += 1;
      }
    }
    throw new ParseSyntaxError("Unterminated quoted string in YAML flow", lineNo, pos + 1);
  };
  const parseCollection = (closeChar: "]" | "}"): unknown => {
    pos += 1;
    const isArr = closeChar === "]";
    const arr: unknown[] = [];
    const obj: Record<string, unknown> = {};
    while (pos < text.length) {
      skipWs();
      if (text[pos] === closeChar) {
        pos += 1;
        return isArr ? arr : obj;
      }
      if (isArr) {
        arr.push(parseNode());
      } else {
        let key: string;
        if (text[pos] === '"' || text[pos] === "'") key = parseQuoted(text[pos] as '"' | "'");
        else {
          const s = pos;
          while (pos < text.length && !":},".includes(text[pos]!)) pos += 1;
          key = text.slice(s, pos).trim();
        }
        skipWs();
        if (text[pos] !== ":")
          throw new ParseSyntaxError("Expected ':' in YAML flow", lineNo, pos + 1);
        pos += 1;
        obj[key] = parseNode();
      }
      skipWs();
      if (text[pos] === ",") pos += 1;
      else if (text[pos] !== closeChar) {
        throw new ParseSyntaxError(`Expected ',' or '${closeChar}' in YAML flow`, lineNo, pos + 1);
      }
    }
    throw new ParseSyntaxError(`Unterminated YAML flow '${closeChar}'`, lineNo, pos + 1);
  };
  const parseNode = (): unknown => {
    skipWs();
    const ch = text[pos];
    if (ch === undefined) return null;
    if (ch === "[") return parseCollection("]");
    if (ch === "{") return parseCollection("}");
    if (ch === '"' || ch === "'") return parseQuoted(ch);
    const start = pos;
    while (pos < text.length && !",]}".includes(text[pos]!)) pos += 1;
    return parseYamlScalar(text.slice(start, pos), lineNo);
  };
  const result = parseNode();
  skipWs();
  if (pos < text.length)
    throw new ParseSyntaxError("Unexpected trailing YAML flow token", lineNo, pos + 1);
  return result;
}

const isSeqLine = (content: string): boolean =>
  content === "-" || content.startsWith("- ") || content.startsWith("-\t");

function parseYamlTree(text: string): StructuredParseResult {
  const rawLines = stripBom(text).replace(/\r\n?/gu, "\n").split("\n");
  const lines: YamlLine[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed === "---" || trimmed === "...") {
      continue;
    }
    let indent = 0;
    while (indent < raw.length && raw[indent] === " ") indent += 1;
    lines.push({ indent, content: raw.slice(indent), lineNo: i + 1 });
  }
  if (lines.length === 0) return { ok: true, value: null };

  const parseBlockScalar = (
    header: string,
    parentIndent: number,
    afterIdx: number,
  ): { value: string; nextIndex: number } => {
    const folded = header.startsWith(">");
    const chomp = header.includes("-") ? "strip" : header.includes("+") ? "keep" : "clip";
    const startRawLine = lines[afterIdx - 1]!.lineNo;
    let blockIndent = -1;
    let endRawIdx = startRawLine;
    for (let r = startRawLine; r < rawLines.length; r += 1) {
      const lineText = rawLines[r]!;
      if (lineText.trim().length === 0) {
        endRawIdx = r + 1;
        continue;
      }
      let ind = 0;
      while (ind < lineText.length && lineText[ind] === " ") ind += 1;
      if (ind <= parentIndent) break;
      if (blockIndent < 0) blockIndent = ind;
      endRawIdx = r + 1;
    }
    if (blockIndent < 0) return { value: "", nextIndex: afterIdx };

    const collected = rawLines
      .slice(startRawLine, endRawIdx)
      .map((l) => (l.trim().length === 0 ? "" : l.slice(Math.min(blockIndent, l.length))));
    let trailingBlanks = 0;
    while (collected.length > 0 && collected[collected.length - 1] === "") {
      collected.pop();
      trailingBlanks += 1;
    }
    let result = folded
      ? collected.reduce(
          (acc, cur, i) =>
            i === 0
              ? cur
              : cur === ""
                ? `${acc}\n`
                : collected[i - 1] === ""
                  ? acc + cur
                  : `${acc} ${cur}`,
          "",
        )
      : collected.join("\n");
    if (chomp === "clip" && result.length > 0) result += "\n";
    else if (chomp === "keep") result += "\n".repeat(trailingBlanks + (result.length > 0 ? 1 : 0));

    let nextIndex = afterIdx;
    while (nextIndex < lines.length && lines[nextIndex]!.lineNo <= endRawIdx) nextIndex += 1;
    return { value: result, nextIndex };
  };

  const parseValueExpr = (
    expr: string,
    parentIndent: number,
    nextIdx: number,
    lineNo: number,
  ): { value: unknown; nextIndex: number } => {
    const cleaned = stripYamlInlineComment(expr).trim();
    if (/^[|>][+-]?\d?$/u.test(cleaned)) return parseBlockScalar(cleaned, parentIndent, nextIdx);
    if (cleaned.startsWith("[") || cleaned.startsWith("{")) {
      let combined = cleaned;
      let idx = nextIdx;
      while (!isFlowBalanced(combined) && idx < lines.length) {
        combined += ` ${stripYamlInlineComment(lines[idx]!.content)}`;
        idx += 1;
      }
      return { value: parseYamlFlowValue(combined, lineNo), nextIndex: idx };
    }
    return { value: parseYamlScalar(cleaned, lineNo), nextIndex: nextIdx };
  };

  const parseNestedAfterKey = (
    parentIndent: number,
    idx: number,
  ): { value: unknown; nextIndex: number } => {
    if (idx < lines.length && lines[idx]!.indent > parentIndent) {
      return parseBlock(idx, lines[idx]!.indent);
    }
    if (
      idx < lines.length &&
      lines[idx]!.indent === parentIndent &&
      isSeqLine(lines[idx]!.content)
    ) {
      return parseSequence(idx, parentIndent);
    }
    return { value: null, nextIndex: idx };
  };

  const parseKeyName = (rawKey: string, lineNo: number): string => {
    const t = rawKey.trim();
    return t.startsWith('"') || t.startsWith("'") ? String(parseYamlScalar(t, lineNo)) : t;
  };

  const parseBlock = (startIdx: number, indent: number): { value: unknown; nextIndex: number } => {
    const first = lines[startIdx]!;
    if (isSeqLine(first.content)) return parseSequence(startIdx, indent);
    if (findYamlMappingColon(first.content) >= 0) return parseMapping(startIdx, indent);
    return parseValueExpr(first.content, indent, startIdx + 1, first.lineNo);
  };

  const parseSequence = (
    startIdx: number,
    seqIndent: number,
  ): { value: unknown[]; nextIndex: number } => {
    const items: unknown[] = [];
    let idx = startIdx;
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) {
        throw new ParseSyntaxError(
          "Unexpected indentation in YAML sequence",
          line.lineNo,
          line.indent + 1,
        );
      }
      if (!isSeqLine(line.content)) break;
      const restRaw = line.content.slice(1);
      const rest = restRaw.trimStart();
      const itemIndent = seqIndent + 1 + (restRaw.length - rest.length);
      idx += 1;

      if (rest.length === 0 || rest.startsWith("#")) {
        const nested =
          idx < lines.length && lines[idx]!.indent > seqIndent
            ? parseBlock(idx, lines[idx]!.indent)
            : { value: null, nextIndex: idx };
        items.push(nested.value);
        idx = nested.nextIndex;
        continue;
      }
      if (isSeqLine(rest)) {
        lines.splice(idx, 0, { indent: itemIndent, content: rest, lineNo: line.lineNo });
        const nested = parseSequence(idx, itemIndent);
        items.push(nested.value);
        idx = nested.nextIndex;
        continue;
      }
      const colonIdx = findYamlMappingColon(rest);
      if (colonIdx >= 0 && !rest.startsWith("{") && !rest.startsWith("[")) {
        const obj: Record<string, unknown> = {};
        const key = parseKeyName(rest.slice(0, colonIdx), line.lineNo);
        const valExpr = rest.slice(colonIdx + 1).trim();
        const parsed =
          valExpr.length === 0 || valExpr.startsWith("#")
            ? parseNestedAfterKey(itemIndent, idx)
            : parseValueExpr(valExpr, itemIndent, idx, line.lineNo);
        obj[key] = parsed.value;
        idx = parsed.nextIndex;
        if (
          idx < lines.length &&
          lines[idx]!.indent >= itemIndent &&
          !isSeqLine(lines[idx]!.content)
        ) {
          const tail = parseMapping(idx, lines[idx]!.indent);
          Object.assign(obj, tail.value);
          idx = tail.nextIndex;
        }
        items.push(obj);
        continue;
      }
      const parsedVal = parseValueExpr(rest, seqIndent, idx, line.lineNo);
      items.push(parsedVal.value);
      idx = parsedVal.nextIndex;
    }
    return { value: items, nextIndex: idx };
  };

  const parseMapping = (
    startIdx: number,
    mapIndent: number,
  ): { value: Record<string, unknown>; nextIndex: number } => {
    const obj: Record<string, unknown> = {};
    let idx = startIdx;
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        throw new ParseSyntaxError(
          "Unexpected indentation in YAML mapping",
          line.lineNo,
          line.indent + 1,
        );
      }
      if (isSeqLine(line.content)) break;
      const colonIdx = findYamlMappingColon(line.content);
      if (colonIdx < 0) {
        throw new ParseSyntaxError(
          "Expected ':' in YAML mapping entry",
          line.lineNo,
          line.indent + 1,
        );
      }
      const key = parseKeyName(line.content.slice(0, colonIdx), line.lineNo);
      const valExpr = line.content.slice(colonIdx + 1).trim();
      idx += 1;
      const parsed =
        valExpr.length === 0 || valExpr.startsWith("#")
          ? parseNestedAfterKey(mapIndent, idx)
          : parseValueExpr(valExpr, mapIndent, idx, line.lineNo);
      obj[key] = parsed.value;
      idx = parsed.nextIndex;
    }
    return { value: obj, nextIndex: idx };
  };

  return runStructuredParser(() => parseBlock(0, lines[0]!.indent).value, "Invalid YAML");
}

/* ==================== Pure TS TOML Parser ==================== */

const isPlainRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === "object" && val !== null && !Array.isArray(val);

function parseTomlTree(text: string): StructuredParseResult {
  const input = stripBom(text).replace(/\r\n?/gu, "\n");
  let pos = 0;

  const fail = (message: string, at: number = pos): never => {
    const loc = offsetToLineColumn(input, at);
    throw new ParseSyntaxError(message, loc.line, loc.column);
  };
  const skipHws = (): void => {
    while (pos < input.length && (input[pos] === " " || input[pos] === "\t")) pos += 1;
  };
  const skipComment = (): void => {
    if (input[pos] === "#") while (pos < input.length && input[pos] !== "\n") pos += 1;
  };
  const skipWsAndComments = (): void => {
    while (pos < input.length) {
      const ch = input[pos]!;
      if (ch === " " || ch === "\t" || ch === "\n") pos += 1;
      else if (ch === "#") skipComment();
      else break;
    }
  };

  const parseString = (quote: '"' | "'", multiline: boolean): string => {
    const start = pos;
    const delim = multiline ? quote.repeat(3) : quote;
    pos += delim.length;
    if (multiline && input[pos] === "\n") pos += 1;
    let buf = "";
    while (pos < input.length) {
      if (input.startsWith(delim, pos)) {
        pos += delim.length;
        return quote === '"'
          ? unescapeDoubleQuoted(buf, offsetToLineColumn(input, start).line)
          : buf;
      }
      const ch = input[pos]!;
      if (!multiline && ch === "\n") fail("Unterminated TOML string", start);
      if (quote === '"' && ch === "\\") {
        if (multiline && /[ \t\n]/u.test(input[pos + 1] ?? "")) {
          pos += 1;
          while (pos < input.length && /[ \t\n]/u.test(input[pos]!)) pos += 1;
          continue;
        }
        buf += ch + (input[pos + 1] ?? "");
        pos += 2;
        continue;
      }
      buf += ch;
      pos += 1;
    }
    return fail("Unterminated TOML string", start);
  };

  const parseKeySegment = (): string => {
    skipHws();
    if (input[pos] === '"') return parseString('"', false);
    if (input[pos] === "'") return parseString("'", false);
    const start = pos;
    while (pos < input.length && /[A-Za-z0-9_-]/u.test(input[pos]!)) pos += 1;
    if (pos === start) fail("Expected TOML key");
    return input.slice(start, pos);
  };

  const parseDottedKey = (): string[] => {
    const segments = [parseKeySegment()];
    while (true) {
      skipHws();
      if (input[pos] !== ".") break;
      pos += 1;
      segments.push(parseKeySegment());
    }
    return segments;
  };

  const assignPath = (
    target: Record<string, unknown>,
    segments: readonly string[],
    value: unknown,
  ): void => {
    let cursor = target;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      const next = Object.hasOwn(cursor, seg) ? cursor[seg] : undefined;
      if (next === undefined) {
        const sub = Object.create(null) as Record<string, unknown>;
        cursor[seg] = sub;
        cursor = sub;
      } else if (isPlainRecord(next)) cursor = next;
      else fail(`Cannot nest key "${seg}" under non-table value`);
    }
    cursor[segments[segments.length - 1]!] = value;
  };

  const parseArray = (): unknown[] => {
    const start = pos;
    pos += 1;
    const items: unknown[] = [];
    while (pos < input.length) {
      skipWsAndComments();
      if (input[pos] === "]") {
        pos += 1;
        return items;
      }
      items.push(parseValue());
      skipWsAndComments();
      if (input[pos] === ",") pos += 1;
      else if (input[pos] !== "]") fail("Expected ',' or ']' in TOML array");
    }
    return fail("Unterminated TOML array", start);
  };

  const parseInlineTable = (): Record<string, unknown> => {
    const start = pos;
    pos += 1;
    const table = Object.create(null) as Record<string, unknown>;
    while (pos < input.length) {
      skipHws();
      if (input[pos] === "}") {
        pos += 1;
        return table;
      }
      const keyPath = parseDottedKey();
      skipHws();
      if (input[pos] !== "=") fail("Expected '=' in TOML inline table");
      pos += 1;
      assignPath(table, keyPath, parseValue());
      skipHws();
      if (input[pos] === ",") pos += 1;
      else if (input[pos] !== "}") fail("Expected ',' or '}' in TOML inline table");
    }
    return fail("Unterminated TOML inline table", start);
  };

  const parseValue = (): unknown => {
    skipHws();
    if (pos >= input.length) fail("Expected TOML value");
    if (input.startsWith('"""', pos)) return parseString('"', true);
    if (input.startsWith("'''", pos)) return parseString("'", true);
    if (input[pos] === '"') return parseString('"', false);
    if (input[pos] === "'") return parseString("'", false);
    if (input[pos] === "[") return parseArray();
    if (input[pos] === "{") return parseInlineTable();

    const start = pos;
    while (pos < input.length && !"\n#,]}".includes(input[pos]!)) pos += 1;
    const token = input.slice(start, pos).trim();
    if (token.length === 0) fail("Empty TOML value", start);
    if (token === "true") return true;
    if (token === "false") return false;
    if (token === "inf" || token === "+inf") return Infinity;
    if (token === "-inf") return -Infinity;
    if (token === "nan" || token === "+nan" || token === "-nan") return Number.NaN;
    if (/^0x[0-9a-fA-F_]+$/u.test(token))
      return Number.parseInt(token.slice(2).replace(/_/gu, ""), 16);
    if (/^0o[0-7_]+$/u.test(token)) return Number.parseInt(token.slice(2).replace(/_/gu, ""), 8);
    if (/^0b[01_]+$/u.test(token)) return Number.parseInt(token.slice(2).replace(/_/gu, ""), 2);
    if (/^[-+]?\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][-+]?\d[\d_]*)?$/u.test(token)) {
      const parsed = Number(token.replace(/_/gu, ""));
      if (Number.isFinite(parsed)) return parsed;
    }
    if (
      /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/u.test(
        token,
      ) ||
      /^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(token)
    ) {
      return token;
    }
    return fail(`Invalid TOML value "${token}"`, start);
  };

  return runStructuredParser(() => {
    const root = Object.create(null) as Record<string, unknown>;
    let current = root;
    while (pos < input.length) {
      skipWsAndComments();
      if (pos >= input.length) break;
      if (input[pos] === "[") {
        const isArrayTable = input[pos + 1] === "[";
        pos += isArrayTable ? 2 : 1;
        const segments = parseDottedKey();
        skipHws();
        if (isArrayTable ? !input.startsWith("]]", pos) : input[pos] !== "]") {
          fail("Expected closing bracket in TOML table header");
        }
        pos += isArrayTable ? 2 : 1;
        let cursor = root;
        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i]!;
          const existing = Object.hasOwn(cursor, seg) ? cursor[seg] : undefined;
          if (i === segments.length - 1 && isArrayTable) {
            const entry = Object.create(null) as Record<string, unknown>;
            if (existing === undefined) cursor[seg] = [entry];
            else if (Array.isArray(existing)) existing.push(entry);
            else fail(`Key "${seg}" already defined as non-array table`);
            cursor = entry;
          } else if (existing === undefined) {
            const sub = Object.create(null) as Record<string, unknown>;
            cursor[seg] = sub;
            cursor = sub;
          } else if (Array.isArray(existing) && isPlainRecord(existing[existing.length - 1])) {
            cursor = existing[existing.length - 1] as Record<string, unknown>;
          } else if (isPlainRecord(existing)) {
            cursor = existing;
          } else {
            fail(`Key "${seg}" conflicts with existing value`);
          }
        }
        current = cursor;
      } else {
        const keyPath = parseDottedKey();
        skipHws();
        if (input[pos] !== "=") fail("Expected '=' after TOML key");
        pos += 1;
        assignPath(current, keyPath, parseValue());
      }
      skipHws();
      skipComment();
      if (pos < input.length && input[pos] !== "\n")
        fail("Unexpected trailing content on TOML line");
      if (input[pos] === "\n") pos += 1;
    }
    return root;
  }, "Invalid TOML");
}

/* ==================== Pure TS XML Parser ==================== */

const XML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/gu,
    (m, hex, dec, named) => {
      if (hex !== undefined) return String.fromCodePoint(Number.parseInt(hex, 16));
      if (dec !== undefined) return String.fromCodePoint(Number.parseInt(dec, 10));
      return named !== undefined ? (XML_NAMED_ENTITIES[named] ?? m) : m;
    },
  );
}

function parseXmlTree(text: string): StructuredParseResult {
  const input = stripBom(text).replace(/\r\n?/gu, "\n");
  let pos = 0;

  const fail = (message: string, at: number = pos): never => {
    const loc = offsetToLineColumn(input, at);
    throw new ParseSyntaxError(message, loc.line, loc.column);
  };
  const skipWs = (): void => {
    while (pos < input.length && /\s/u.test(input[pos]!)) pos += 1;
  };
  const skipUntil = (marker: string, errMsg: string): void => {
    const end = input.indexOf(marker, pos);
    if (end < 0) fail(errMsg);
    pos = end + marker.length;
  };

  const skipProlog = (): void => {
    while (pos < input.length) {
      skipWs();
      if (input.startsWith("<!--", pos)) {
        pos += 4;
        skipUntil("-->", "Unterminated XML comment");
      } else if (input.startsWith("<?", pos)) {
        pos += 2;
        skipUntil("?>", "Unterminated XML processing instruction");
      } else if (/^<!doctype\b/iu.test(input.slice(pos, pos + 10))) {
        let depth = 0;
        let inBracket = false;
        while (pos < input.length) {
          const ch = input[pos++]!;
          if (ch === "[") inBracket = true;
          else if (ch === "]") inBracket = false;
          else if (!inBracket && ch === "<") depth += 1;
          else if (!inBracket && ch === ">" && (depth -= 1) <= 0) break;
        }
      } else break;
    }
  };

  const parseName = (): string => {
    const start = pos;
    while (pos < input.length && /[A-Za-z0-9_.:-]/u.test(input[pos]!)) pos += 1;
    if (pos === start) fail("Expected XML identifier");
    return input.slice(start, pos);
  };

  const parseElement = (): { name: string; value: unknown } => {
    const openPos = pos;
    if (input[pos] !== "<") fail("Expected '<'");
    pos += 1;
    const tagName = parseName();
    const attrs: Record<string, string> = {};
    let hasAttrs = false;

    while (pos < input.length) {
      skipWs();
      if (input.startsWith("/>", pos)) {
        pos += 2;
        return { name: tagName, value: hasAttrs ? attrs : "" };
      }
      if (input[pos] === ">") {
        pos += 1;
        break;
      }
      const attrName = parseName();
      skipWs();
      if (input[pos] !== "=") fail(`Expected '=' after attribute "${attrName}"`);
      pos += 1;
      skipWs();
      const quote = input[pos];
      if (quote !== '"' && quote !== "'") fail(`Expected quote for attribute "${attrName}"`);
      pos += 1;
      const closeIdx = input.indexOf(quote, pos);
      if (closeIdx < 0) fail(`Unterminated attribute "${attrName}"`);
      attrs[`@${attrName}`] = decodeXmlEntities(input.slice(pos, closeIdx));
      pos = closeIdx + 1;
      hasAttrs = true;
    }

    const children: Record<string, unknown> = {};
    let hasChildren = false;
    const textChunks: string[] = [];

    while (pos < input.length) {
      if (input.startsWith("<!--", pos)) {
        pos += 4;
        skipUntil("-->", "Unterminated XML comment");
      } else if (input.startsWith("<![CDATA[", pos)) {
        const end = input.indexOf("]]>", pos + 9);
        if (end < 0) fail("Unterminated XML CDATA section");
        textChunks.push(input.slice(pos + 9, end));
        pos = end + 3;
      } else if (input.startsWith("<?", pos)) {
        pos += 2;
        skipUntil("?>", "Unterminated XML processing instruction");
      } else if (input.startsWith("</", pos)) {
        pos += 2;
        const closeName = parseName();
        skipWs();
        if (input[pos] !== ">") fail(`Expected '>' closing </${closeName}>`);
        pos += 1;
        if (closeName !== tagName)
          fail(`Mismatched closing tag </${closeName}>, expected </${tagName}>`);
        const mergedText = textChunks.join("").trim();
        if (!hasChildren && !hasAttrs) return { name: tagName, value: mergedText };
        const node: Record<string, unknown> = { ...attrs, ...children };
        if (mergedText.length > 0) node["#text"] = mergedText;
        return { name: tagName, value: node };
      } else if (input[pos] === "<") {
        const child = parseElement();
        hasChildren = true;
        if (Object.hasOwn(children, child.name)) {
          const prev = children[child.name];
          if (Array.isArray(prev)) prev.push(child.value);
          else children[child.name] = [prev, child.value];
        } else {
          children[child.name] = child.value;
        }
      } else {
        const nextTag = input.indexOf("<", pos);
        if (nextTag < 0) fail(`Unclosed XML tag <${tagName}>`, openPos);
        textChunks.push(decodeXmlEntities(input.slice(pos, nextTag)));
        pos = nextTag;
      }
    }
    return fail(`Unclosed XML tag <${tagName}>`, openPos);
  };

  return runStructuredParser(() => {
    skipProlog();
    if (pos >= input.length) fail("Empty XML document", 0);
    const root = parseElement();
    skipProlog();
    if (pos < input.length) fail("Unexpected content after root XML element");
    return { [root.name]: root.value };
  }, "Invalid XML");
}

export function parseStructuredTree(
  text: string,
  format: HierarchicalDataFormat,
): StructuredParseResult {
  switch (format) {
    case "json":
      return parseJsonTree(text);
    case "yaml":
      return parseYamlTree(text);
    case "toml":
      return parseTomlTree(text);
    case "xml":
      return parseXmlTree(text);
  }
}

/* ==================== JSONPath & Field-Level Diff ==================== */

const SIMPLE_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

export function formatJsonPath(segments: readonly (string | number)[]): string {
  let path = "$";
  for (const segment of segments) {
    if (typeof segment === "number") path += `[${String(segment)}]`;
    else if (SIMPLE_IDENTIFIER_RE.test(segment)) path += `.${segment}`;
    else path += `[${JSON.stringify(segment)}]`;
  }
  return path;
}

export function diffStructuredValues(
  before: unknown,
  after: unknown,
  maxEntries: number = DEFAULT_MAX_DIFF_ENTRIES,
): StructuredDiffResult {
  const safeLimit = Math.max(1, maxEntries);
  const entries: StructuredDiffEntry[] = [];
  let added = 0;
  let removed = 0;
  let changed = 0;
  let truncated = false;

  const pushEntry = (entry: StructuredDiffEntry): void => {
    if (entries.length >= safeLimit) {
      truncated = true;
      return;
    }
    entries.push(entry);
    if (entry.kind === "added") added += 1;
    else if (entry.kind === "removed") removed += 1;
    else changed += 1;
  };

  const walk = (left: unknown, right: unknown, path: (string | number)[]): void => {
    if (truncated || Object.is(left, right)) return;
    if (Array.isArray(left) && Array.isArray(right)) {
      for (let i = 0, len = Math.max(left.length, right.length); i < len && !truncated; i += 1) {
        path.push(i);
        if (i >= left.length)
          pushEntry({ path: formatJsonPath(path), kind: "added", after: right[i] });
        else if (i >= right.length)
          pushEntry({ path: formatJsonPath(path), kind: "removed", before: left[i] });
        else walk(left[i], right[i], path);
        path.pop();
      }
      return;
    }
    if (isPlainRecord(left) && isPlainRecord(right)) {
      for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
        if (truncated) return;
        path.push(key);
        if (!Object.hasOwn(right, key))
          pushEntry({ path: formatJsonPath(path), kind: "removed", before: left[key] });
        else if (!Object.hasOwn(left, key))
          pushEntry({ path: formatJsonPath(path), kind: "added", after: right[key] });
        else walk(left[key], right[key], path);
        path.pop();
      }
      return;
    }
    pushEntry({ path: formatJsonPath(path), kind: "changed", before: left, after: right });
  };

  walk(before, after, []);
  return { entries, counts: { added, removed, changed, total: entries.length }, truncated };
}
