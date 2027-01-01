import { describe, expect, it } from "vitest";
import {
  classifyDataEntry,
  computeNumericColumnStats,
  convertExcelSheetsToTables,
  diffStructuredValues,
  filterAndSortRows,
  formatJsonPath,
  parseDelimitedTable,
  parseStructuredTree,
  serializeTableToCsv,
} from "../src/client/artifacts/viewer/structured-data-parser.ts";

describe("classifyDataEntry", () => {
  it.each([
    ["report.csv", undefined, "csv"],
    ["exports/METRICS.CSV?v=2", undefined, "csv"],
    ["logs/events.tsv", undefined, "tsv"],
    ["budget/q4.xlsx", undefined, "xlsx"],
    ["legacy/sheet.xls", undefined, "xls"],
    ["config/app.json", undefined, "json"],
    ["deploy/service.yaml", undefined, "yaml"],
    ["deploy/service.yml", undefined, "yaml"],
    ["Cargo.toml", undefined, "toml"],
    ["feeds/catalog.xml", undefined, "xml"],
    ["blob", "text/csv; charset=utf-8", "csv"],
    ["blob", "text/tab-separated-values", "tsv"],
    ["blob", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
    ["blob", "application/vnd.ms-excel", "xls"],
    ["blob", "application/yaml", "yaml"],
    ["blob", "application/toml", "toml"],
    ["blob", "application/atom+xml", "xml"],
    ["blob", "application/problem+json", "json"],
  ] as const)("classifies %s (%s) as %s", (entryPath, mediaType, expected) => {
    expect(classifyDataEntry(entryPath, mediaType)).toBe(expected);
  });
});

describe("parseDelimitedTable & Excel sheet conversion", () => {
  it("parses RFC-4180 CSV with BOM, quoted commas, escaped quotes, embedded newlines, and ragged rows", () => {
    const csv = [
      "\uFEFFname,note,amount",
      '"Acme, Inc.","Line 1\n""Quoted"" Line 2",1200',
      'Beta,"Simple note"',
      "Gamma,Plain,45.5,extra-cell",
    ].join("\r\n");

    const parsed = parseDelimitedTable(csv, ",");
    expect(parsed.truncated).toBe(false);
    expect(parsed.totalRows).toBe(3);
    expect(parsed.totalCols).toBe(4);
    expect(parsed.headers).toEqual(["name", "note", "amount", "Col 4"]);
    expect(parsed.rows).toEqual([
      ["Acme, Inc.", 'Line 1\n"Quoted" Line 2', "1200", ""],
      ["Beta", "Simple note", "", ""],
      ["Gamma", "Plain", "45.5", "extra-cell"],
    ]);
  });

  it("auto-generates Col 1..N headers when first row is blank and enforces row cap", () => {
    const tsv = "\t\t\nalpha\t10\ttrue\nbeta\t20\tfalse\ngamma\t30\ttrue\n";
    const parsed = parseDelimitedTable(tsv, "\t", 2);
    expect(parsed.headers).toEqual(["Col 1", "Col 2", "Col 3"]);
    expect(parsed.totalRows).toBe(3);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.truncated).toBe(true);
    expect(serializeTableToCsv(["a,b", "c"], [['x"y', "1"]])).toBe('"a,b",c\n"x""y",1');
  });

  it("converts Excel celldata sheets cleanly including empty sheets", () => {
    const sheets = convertExcelSheetsToTables([
      {
        name: "Summary",
        celldata: [
          { r: 0, c: 0, v: { m: "Region", v: "Region" } },
          { r: 0, c: 1, v: { m: "Revenue", v: "Revenue" } },
          { r: 1, c: 0, v: { v: "APAC" } },
          { r: 1, c: 1, v: { m: "$1,250", v: 1250 } },
        ],
      },
      { name: "Empty", celldata: [] },
    ]);

    expect(sheets).toEqual([
      {
        name: "Summary",
        headers: ["Region", "Revenue"],
        rows: [["APAC", "$1,250"]],
        totalRows: 1,
        totalCols: 2,
        truncated: false,
      },
      {
        name: "Empty",
        headers: [],
        rows: [],
        totalRows: 0,
        totalCols: 0,
        truncated: false,
      },
    ]);
  });
});

describe("filterAndSortRows & computeNumericColumnStats", () => {
  const headers = ["service", "latency_ms", "region"];
  const rows = [
    ["gateway", "120", "us-east"],
    ["auth", "18.5", "eu-west"],
    ["billing", "-5", "us-east"],
    ["search", "", "ap-south"],
    ["worker", "1,020", "eu-west"],
  ];

  it("sorts numeric columns numerically with empty cells at the bottom", () => {
    const asc = filterAndSortRows(headers, rows, { sortCol: 1, sortDir: "asc" });
    expect(asc.map((r) => r.cells[0])).toEqual(["billing", "auth", "gateway", "worker", "search"]);
    expect(asc.map((r) => r.originalIndex)).toEqual([2, 1, 0, 4, 3]);

    const desc = filterAndSortRows(headers, rows, { sortCol: 1, sortDir: "desc" });
    expect(desc.map((r) => r.cells[0])).toEqual(["worker", "gateway", "auth", "billing", "search"]);
  });

  it("supports global search, per-column filters, and text sorting", () => {
    const filtered = filterAndSortRows(headers, rows, {
      query: "eu",
      columnFilters: { 0: "a" },
    });
    expect(filtered.map((r) => r.cells[0])).toEqual(["auth"]);

    const sortedText = filterAndSortRows(headers, rows, { sortCol: 0, sortDir: "asc" });
    expect(sortedText.map((r) => r.cells[0])).toEqual([
      "auth",
      "billing",
      "gateway",
      "search",
      "worker",
    ]);
  });

  it("computes min/max/avg statistics for predominantly numeric columns only", () => {
    const stats = computeNumericColumnStats(headers, rows);
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({
      colIndex: 1,
      header: "latency_ms",
      count: 4,
      min: -5,
      max: 1020,
      sum: 1153.5,
    });
    expect(stats[0]!.avg).toBeCloseTo(288.375, 5);
  });
});

describe("parseStructuredTree", () => {
  it("parses JSON and reports error details for invalid JSON", () => {
    const ok = parseStructuredTree('{"port": 8080, "ok": true}', "json");
    expect(ok).toEqual({ ok: true, value: { port: 8080, ok: true } });

    const bad = parseStructuredTree('{\n  "port": \n}', "json");
    expect(bad.ok).toBe(false);
  });

  it("classifies and parses JSONC and HuJSON with comments and trailing commas", () => {
    expect(classifyDataEntry("tsconfig.jsonc")).toBe("json");
    expect(classifyDataEntry("tailscale-policy.hujson")).toBe("json");

    const hujson = `{
      // Tailscale ACL policy
      "tagOwners": {
        "tag:server": ["autogroup:admin",], /* trailing comma */
      },
      "url": "https://example.com//not-a-comment",
    }`;
    const parsed = parseStructuredTree(hujson, "json");
    expect(parsed).toEqual({
      ok: true,
      value: {
        tagOwners: {
          "tag:server": ["autogroup:admin"],
        },
        url: "https://example.com//not-a-comment",
      },
    });
  });

  it("parses YAML with nested objects, sequences, comments, flow collections, and block scalars", () => {
    const yaml = `
# Service configuration
name: codexhost-api
enabled: true
retries: 3
ratio: 0.75
empty: null
tags: [core, "edge-v2"]
summary: |
  first line
  second line
services:
  - name: gateway
    port: 8080
    meta: { tls: true, timeout: 30 }
  - name: worker
    port: 9090
`;
    const parsed = parseStructuredTree(yaml, "yaml");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toEqual({
      name: "codexhost-api",
      enabled: true,
      retries: 3,
      ratio: 0.75,
      empty: null,
      tags: ["core", "edge-v2"],
      summary: "first line\nsecond line\n",
      services: [
        { name: "gateway", port: 8080, meta: { tls: true, timeout: 30 } },
        { name: "worker", port: 9090 },
      ],
    });
  });

  it("parses TOML with sections, dotted keys, arrays of tables, inline tables, and comments", () => {
    const toml = `
# Workspace manifest
title = "Artifacts"
version = 2
published = true

[server]
host = "127.0.0.1"
limits.max_bytes = 1_048_576
ports = [8080, 8443]
tls = { enabled = true, cert = "cert.pem" }

[[services]]
name = "api"
port = 3000

[[services]]
name = "web"
port = 5173
`;
    const parsed = parseStructuredTree(toml, "toml");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toEqual({
      title: "Artifacts",
      version: 2,
      published: true,
      server: {
        host: "127.0.0.1",
        limits: { max_bytes: 1048576 },
        ports: [8080, 8443],
        tls: { enabled: true, cert: "cert.pem" },
      },
      services: [
        { name: "api", port: 3000 },
        { name: "web", port: 5173 },
      ],
    });
  });

  it("parses XML with attributes, repeated sibling nodes, CDATA, and entities", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Catalog -->
<catalog version="1.0">
  <item id="a1">
    <title>Alpha &amp; Beta</title>
    <note><![CDATA[raw <tag> text]]></note>
  </item>
  <item id="a2">
    <title>Gamma</title>
  </item>
</catalog>`;

    const parsed = parseStructuredTree(xml, "xml");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value).toEqual({
      catalog: {
        "@version": "1.0",
        item: [
          { "@id": "a1", title: "Alpha & Beta", note: "raw <tag> text" },
          { "@id": "a2", title: "Gamma" },
        ],
      },
    });

    const broken = parseStructuredTree("<root><child></other></root>", "xml");
    expect(broken.ok).toBe(false);
  });
});

describe("diffStructuredValues & formatJsonPath", () => {
  it("formats JSONPath with bracket notation for array indices and special keys", () => {
    expect(formatJsonPath(["services", 0, "port"])).toBe("$.services[0].port");
    expect(formatJsonPath(["http-headers", "content-type"])).toBe(
      '$["http-headers"]["content-type"]',
    );
  });

  it("identifies added, removed, and changed nested paths accurately", () => {
    const before = {
      version: 1,
      deprecated: true,
      services: [
        { name: "api", port: 8080 },
        { name: "legacy", port: 7000 },
      ],
    };
    const after = {
      version: 2,
      services: [{ name: "api", port: 9090 }],
      region: "us-west",
    };

    const diff = diffStructuredValues(before, after);
    expect(diff.truncated).toBe(false);
    expect(diff.counts).toEqual({ added: 1, removed: 2, changed: 2, total: 5 });
    expect(diff.entries).toEqual([
      { path: "$.version", kind: "changed", before: 1, after: 2 },
      { path: "$.deprecated", kind: "removed", before: true },
      { path: "$.services[0].port", kind: "changed", before: 8080, after: 9090 },
      { path: "$.services[1]", kind: "removed", before: { name: "legacy", port: 7000 } },
      { path: "$.region", kind: "added", after: "us-west" },
    ]);
  });

  it("truncates diff output when maxEntries limit is reached", () => {
    const before = { a: 1, b: 2, c: 3, d: 4 };
    const after = { a: 10, b: 20, c: 30, d: 40 };
    const diff = diffStructuredValues(before, after, 2);
    expect(diff.truncated).toBe(true);
    expect(diff.entries).toHaveLength(2);
    expect(diff.counts.total).toBe(2);
  });

  it("blocks TOML prototype pollution and parses large repeated XML children in linear time", () => {
    const tomlRes = parseStructuredTree(
      '__proto__.polluted = 1\n[__proto__]\nheaderPolluted = 2\n[safe]\nkey = "ok"\n',
      "toml",
    );
    expect(tomlRes.ok).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).headerPolluted).toBeUndefined();

    const repeatedXml = `<r>${"<i/>".repeat(5000)}</r>`;
    const started = Date.now();
    const xmlRes = parseStructuredTree(repeatedXml, "xml");
    const elapsed = Date.now() - started;
    expect(xmlRes.ok).toBe(true);
    if (xmlRes.ok) {
      const root = (xmlRes.value as { r: { i: unknown[] } }).r;
      expect(root.i).toHaveLength(5000);
    }
    expect(elapsed).toBeLessThan(1000);
  });
});
