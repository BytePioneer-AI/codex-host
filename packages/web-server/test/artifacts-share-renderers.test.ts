import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ARTIFACTS_GET_MANIFEST_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACTS_SHARES_LIST_METHOD,
  ARTIFACTS_SHARES_UPSERT_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD,
  ARTIFACTS_SHARE_PUBLISH_METHOD,
  ARTIFACT_SHARE_RENDERED_SVG_MAX_CHARS,
  type ArtifactDetail,
  type ArtifactKind,
  type ArtifactManifest,
  type ArtifactShareRecord,
} from "@codexhost/shared-contracts";
import { packArtifactForShare } from "../src/artifacts/bundle-pack.ts";
import { buildZipArchive } from "../src/artifacts/export-http.ts";
import type { ArtifactsHostClient } from "../src/artifacts/rpc.ts";
import {
  MAX_INLINE_TABLE_ROWS,
  parseDelimitedTable,
  parseXlsxWorkbook,
  sanitizeRenderedSvg,
} from "../src/artifacts/share-renderers.ts";
import { createWebArtifactsSharing } from "../src/artifacts/sharing-service.ts";
import type { RequestAuth } from "../src/auth.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry } from "../src/transport.ts";

const NOW_ISO = "2026-12-29T12:00:00.000Z";
const ART_ID_BASE = "art_01ARZ3NDEKTSV4RRFFQ69G5F";

interface MockArtifactEntry {
  kind: ArtifactKind;
  title: string;
  version: number;
  entryPath: string;
  files: Record<string, { mediaType: string; content: string | Buffer }>;
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function createMockHost(artifacts: Record<string, MockArtifactEntry>): ArtifactsHostClient {
  const shares = new Map<string, ArtifactShareRecord>();
  return {
    request: (async (method: string, rawParams: unknown) => {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      if (method === ARTIFACTS_GET_METHOD) {
        const art = artifacts[String(params.artifactId)];
        if (!art) throw new Error("not found");
        const fileEntries = Object.entries(art.files).map(([path, f]) => {
          const buf = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, "utf8");
          return {
            path,
            sha256: sha256Hex(buf),
            mediaType: f.mediaType,
            byteLength: buf.byteLength,
          };
        });
        const totalBytes = fileEntries.reduce((sum, f) => sum + f.byteLength, 0);
        const detail: ArtifactDetail = {
          artifact: {
            id: String(params.artifactId),
            kind: art.kind,
            title: art.title,
            excerpt: art.title,
            entryPath: art.entryPath,
            projectPath: null,
            originThreadId: null,
            originRoomId: null,
            sourceUiCardId: null,
            workspaceSyncPath: null,
            headVersion: art.version,
            fileCount: fileEntries.length,
            totalBytes,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
          version: {
            version: typeof params.version === "number" ? params.version : art.version,
            authorKind: "agent",
            authorId: null,
            note: null,
            restoredFromVersion: null,
            fileCount: fileEntries.length,
            totalBytes,
            createdAt: NOW_ISO,
          },
          files: fileEntries,
        };
        return detail;
      }

      if (method === ARTIFACTS_GET_MANIFEST_METHOD) {
        const art = artifacts[String(params.artifactId)];
        if (!art) throw new Error("not found");
        const fileEntries = Object.entries(art.files).map(([path, f]) => {
          const buf = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, "utf8");
          return {
            path,
            sha256: sha256Hex(buf),
            mediaType: f.mediaType,
            byteLength: buf.byteLength,
          };
        });
        const manifest: ArtifactManifest = {
          artifactId: String(params.artifactId),
          version: typeof params.version === "number" ? params.version : art.version,
          entryPath: art.entryPath,
          files: fileEntries,
          totalBytes: fileEntries.reduce((sum, f) => sum + f.byteLength, 0),
        };
        return manifest;
      }

      if (method === ARTIFACTS_READ_FILE_METHOD) {
        const art = artifacts[String(params.artifactId)];
        if (!art) throw new Error("not found");
        const relPath = typeof params.path === "string" ? params.path : art.entryPath;
        const file = art.files[relPath];
        if (!file) throw new Error(`missing file ${relPath}`);
        const buf = Buffer.isBuffer(file.content)
          ? file.content
          : Buffer.from(file.content, "utf8");
        const encoding = params.encoding === "base64" ? "base64" : "utf8";
        return {
          artifactId: String(params.artifactId),
          version: typeof params.version === "number" ? params.version : art.version,
          path: relPath,
          sha256: sha256Hex(buf),
          mediaType: file.mediaType,
          byteLength: buf.byteLength,
          encoding,
          content: encoding === "base64" ? buf.toString("base64") : buf.toString("utf8"),
          truncated: false,
        };
      }

      if (method === ARTIFACTS_SHARES_LIST_METHOD) {
        return { shares: [...shares.values()] };
      }

      if (method === ARTIFACTS_SHARES_UPSERT_METHOD) {
        const share = params.share as ArtifactShareRecord;
        shares.set(`${share.artifactId}\0${share.provider}`, share);
        return { share };
      }

      throw new Error(`Unexpected host method: ${method}`);
    }) as ArtifactsHostClient["request"],
  };
}

function assertOfflineCspSafe(html: string): void {
  assert.equal(/\bhttps?:\/\//iu.test(html), false, "HTML must not reference external URLs");
  assert.equal(/\beval\s*\(/u.test(html), false, "HTML must not call eval()");
  assert.equal(/\bnew\s+Function\s*\(/u.test(html), false, "HTML must not call new Function()");
  assert.equal(/\bfetch\s*\(/u.test(html), false, "HTML must not call fetch()");
  assert.equal(/\.innerHTML\b/u.test(html), false, "HTML must not use innerHTML");
}

function buildMultiSheetXlsx(): Buffer {
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Overview" sheetId="1" r:id="rId1"/>
    <sheet name="Details &amp; Notes" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/>
</Relationships>`;

  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="5" uniqueCount="5">
  <si><t>Region</t></si>
  <si><t>Revenue</t></si>
  <si><t>Active</t></si>
  <si><t>APAC &amp; EU</t></si>
  <si><t>&lt;/script&gt;&lt;img onerror=1&gt;</t></si>
</sst>`;

  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>3</v></c>
      <c r="B2"><v>4200</v></c>
      <c r="C2" t="b"><v>1</v></c>
    </row>
    <row r="3">
      <c r="A3" t="s"><v>4</v></c>
      <c r="B3"><v>980.5</v></c>
      <c r="C3" t="b"><v>0</v></c>
    </row>
  </sheetData>
</worksheet>`;

  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Item</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Note</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>Alpha</t></is></c>
      <c r="C2" t="inlineStr"><is><t>Sparse column C</t></is></c>
    </row>
  </sheetData>
</worksheet>`;

  return buildZipArchive([
    { path: "xl/workbook.xml", data: Buffer.from(workbookXml, "utf8") },
    { path: "xl/_rels/workbook.xml.rels", data: Buffer.from(relsXml, "utf8") },
    { path: "xl/sharedStrings.xml", data: Buffer.from(sharedStringsXml, "utf8") },
    { path: "xl/worksheets/sheet1.xml", data: Buffer.from(sheet1Xml, "utf8") },
    { path: "xl/worksheets/sheet2.xml", data: Buffer.from(sheet2Xml, "utf8") },
  ]);
}

describe("share-renderers: SVG sanitization & diagram packaging", () => {
  it("sanitizes valid SVG by stripping script tags, event handlers, and javascript URIs, and rejects invalid/oversized inputs", () => {
    const dirtySvg = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg [<!ENTITY xxe "evil">]>
<!-- leading comment -->
<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" onload="alert(1)">
  <script>alert("xss")</script>
  <a href="javascript:alert(2)" onclick="steal()">
    <rect x="0" y="0" width="200" height="100" fill="#fff" onmouseover="bad()"/>
    <text x="10" y="20">onclick label preserved</text>
  </a>
</svg>`;

    const cleaned = sanitizeRenderedSvg(dirtySvg);
    assert.ok(cleaned !== null);
    assert.ok(cleaned.startsWith("<svg "));
    assert.ok(cleaned.endsWith("</svg>"));
    assert.equal(cleaned.includes("<script"), false);
    assert.equal(cleaned.includes("onload="), false);
    assert.equal(cleaned.includes("onclick="), false);
    assert.equal(cleaned.includes("onmouseover="), false);
    assert.equal(cleaned.includes("javascript:"), false);
    assert.equal(cleaned.includes("<!DOCTYPE"), false);
    assert.ok(cleaned.includes("onclick label preserved"));

    assert.equal(sanitizeRenderedSvg(""), null);
    assert.equal(sanitizeRenderedSvg("<div>not svg</div>"), null);
    assert.equal(sanitizeRenderedSvg("<svg><rect/></svg> trailing"), null);
    assert.equal(
      sanitizeRenderedSvg(`<svg>${"a".repeat(ARTIFACT_SHARE_RENDERED_SVG_MAX_CHARS)}</svg>`),
      null,
    );
  });

  it("blocks foreignObject, SMIL animation tags, nested script recombination, entity-encoded URIs, > inside attributes, and external <use> hrefs", () => {
    const complexAttack = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100">
  <foreignObject width="100" height="100"><body xmlns="http://www.w3.org/1999/xhtml"><script>alert('fo')</script></body></foreignObject>
  <animate attributeName="href" to="javascript:alert(1)"/>
  <animateTransform attributeName="transform" type="rotate" from="0" to="360"/>
  <animateMotion path="M0,0 L10,10"/>
  <set attributeName="onmouseover" to="alert(1)"/>
  <handler type="application/ecmascript">alert(1)</handler>
  <listener event="load" handler="#h"/>
  <scr<script></script>ipt>alert('nested')</scr<script></script>ipt>
  <a title="a>b" href="&#x6a;avascript:alert(2)" xlink:href="&#106;ava&tab;script&newline;&colon;alert(3)">link</a>
  <a href="data:image/svg+xml,&lt;svg onload=alert(4)&gt;">svgdata</a>
  <rect title=">" onload="alert(5)" from="vbscript:msgbox(1)" values="0; &#x6a;avascript:alert(6)"/>
  <use href="#safe-symbol"/>
  <use xlink:href="https://evil.example/sprite.svg#x"/>
  <use href="data:image/svg+xml,<svg id=x/>#x"/>
</svg>`;

    const cleaned = sanitizeRenderedSvg(complexAttack);
    assert.ok(cleaned !== null);
    const lower = cleaned.toLowerCase();
    assert.equal(lower.includes("foreignobject"), false);
    assert.equal(lower.includes("<animate"), false);
    assert.equal(lower.includes("<set"), false);
    assert.equal(lower.includes("<handler"), false);
    assert.equal(lower.includes("<listener"), false);
    assert.equal(lower.includes("<script"), false);
    assert.equal(lower.includes("alert("), false);
    assert.equal(lower.includes("onload"), false);
    assert.equal(lower.includes("javascript"), false);
    assert.equal(lower.includes("vbscript"), false);
    assert.equal(lower.includes("data:image/svg+xml"), false);
    assert.equal(lower.includes("evil.example"), false);
    assert.ok(cleaned.includes('title=">"'));
    assert.ok(cleaned.includes('title="a>b"'));
    assert.ok(cleaned.includes('href="#safe-symbol"'));

    // Malformed nested script fragment that leaves broken `<scr` is rejected cleanly
    assert.equal(sanitizeRenderedSvg("<svg><scr<script>ipt>alert(1)</script><rect/></svg>"), null);
  });

  it("never publishes raw bytes as image/svg+xml when .svg sanitization fails and falls back", async () => {
    const badSvgId = `${ART_ID_BASE}99`;
    const maliciousBrokenSvg = "<div><script>alert('xss')</script></div>";
    const host = createMockHost({
      [badSvgId]: {
        kind: "diagram",
        title: "Broken SVG",
        version: 1,
        entryPath: "broken.svg",
        files: {
          "broken.svg": {
            mediaType: "image/svg+xml",
            content: maliciousBrokenSvg,
          },
        },
      },
    });

    const bundle = await packArtifactForShare(host, { artifactId: badSvgId });
    assert.deepEqual(
      bundle.files.map((f) => f.path),
      ["index.html", "broken.svg"],
    );
    const asset = bundle.files[1]!;
    assert.equal(asset.mediaType.toLowerCase().includes("svg"), false);
    assert.equal(asset.mediaType, "application/octet-stream");
    assertOfflineCspSafe(bundle.files[0]!.bytes.toString("utf8"));
  });

  it("packs .excalidraw and .mmd with renderedSvg into interactive viewer + diagram.svg + downloadable source", async () => {
    const excalidrawId = `${ART_ID_BASE}01`;
    const mermaidId = `${ART_ID_BASE}02`;
    const svgId = `${ART_ID_BASE}03`;
    const excalidrawJson = JSON.stringify({
      type: "excalidraw",
      version: 2,
      elements: [{ id: "r1", type: "rectangle", x: 0, y: 0, width: 100, height: 60 }],
    });
    const mermaidSrc = "graph TD\n  A[Client] --> B[Server]\n";
    const dirtyRenderedSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80" onload="evil()"><script>bad()</script><rect width="120" height="80"/></svg>';

    const host = createMockHost({
      [excalidrawId]: {
        kind: "diagram",
        title: "Architecture Board",
        version: 1,
        entryPath: "whiteboard.excalidraw",
        files: {
          "whiteboard.excalidraw": {
            mediaType: "application/vnd.excalidraw+json",
            content: excalidrawJson,
          },
        },
      },
      [mermaidId]: {
        kind: "diagram",
        title: "Request Flow",
        version: 1,
        entryPath: "flow.mmd",
        files: {
          "flow.mmd": { mediaType: "text/plain", content: mermaidSrc },
        },
      },
      [svgId]: {
        kind: "diagram",
        title: "Logo Vector",
        version: 1,
        entryPath: "logo.svg",
        files: {
          "logo.svg": { mediaType: "image/svg+xml", content: dirtyRenderedSvg },
        },
      },
    });

    const excalBundle = await packArtifactForShare(host, {
      artifactId: excalidrawId,
      renderedSvg: dirtyRenderedSvg,
    });
    assert.deepEqual(
      excalBundle.files.map((f) => f.path),
      ["index.html", "diagram.svg", "whiteboard.excalidraw"],
    );
    const excalHtml = excalBundle.files[0]!.bytes.toString("utf8");
    const excalSvg = excalBundle.files[1]!.bytes.toString("utf8");
    assertOfflineCspSafe(excalHtml);
    assert.ok(excalHtml.includes('<img id="diagram-img" src="./diagram.svg"'));
    assert.ok(excalHtml.includes('href="./diagram.svg"'));
    assert.ok(excalHtml.includes('href="./whiteboard.excalidraw"'));
    assert.equal(excalSvg.includes("<script"), false);
    assert.equal(excalSvg.includes("onload="), false);
    assert.equal(excalBundle.files[2]!.bytes.toString("utf8"), excalidrawJson);

    const mmdBundle = await packArtifactForShare(host, {
      artifactId: mermaidId,
      renderedSvg: dirtyRenderedSvg,
    });
    assert.deepEqual(
      mmdBundle.files.map((f) => f.path),
      ["index.html", "diagram.svg", "flow.mmd"],
    );
    assertOfflineCspSafe(mmdBundle.files[0]!.bytes.toString("utf8"));
    assert.ok(mmdBundle.files[0]!.bytes.toString("utf8").includes('href="./flow.mmd"'));

    const svgBundle = await packArtifactForShare(host, { artifactId: svgId });
    assert.deepEqual(
      svgBundle.files.map((f) => f.path),
      ["index.html", "diagram.svg"],
    );
    assertOfflineCspSafe(svgBundle.files[0]!.bytes.toString("utf8"));
    assert.equal(svgBundle.files[1]!.bytes.toString("utf8").includes("<script"), false);
  });

  it("gracefully degrades .excalidraw and .mmd when renderedSvg is omitted or invalid", async () => {
    const excalidrawId = `${ART_ID_BASE}04`;
    const mermaidId = `${ART_ID_BASE}05`;
    const host = createMockHost({
      [excalidrawId]: {
        kind: "diagram",
        title: "Offline Board",
        version: 1,
        entryPath: "board.excalidraw",
        files: {
          "board.excalidraw": {
            mediaType: "application/vnd.excalidraw+json",
            content: '{"type":"excalidraw","version":2,"elements":[]}',
          },
        },
      },
      [mermaidId]: {
        kind: "diagram",
        title: "Fallback Flow",
        version: 1,
        entryPath: "flow.mermaid",
        files: {
          "flow.mermaid": {
            mediaType: "text/plain",
            content: "sequenceDiagram\n  Alice->>Bob: Hi",
          },
        },
      },
    });

    const excalFallback = await packArtifactForShare(host, { artifactId: excalidrawId });
    assert.deepEqual(
      excalFallback.files.map((f) => f.path),
      ["index.html", "board.excalidraw"],
    );
    const excalHtml = excalFallback.files[0]!.bytes.toString("utf8");
    assertOfflineCspSafe(excalHtml);
    assert.ok(excalHtml.includes('href="./board.excalidraw"'));
    assert.equal(excalHtml.includes("./diagram.svg"), false);

    const invalidSvgFallback = await packArtifactForShare(host, {
      artifactId: mermaidId,
      renderedSvg: "<script>not-an-svg</script>",
    });
    assert.deepEqual(
      invalidSvgFallback.files.map((f) => f.path),
      ["index.html", "flow.mermaid"],
    );
    const mmdHtml = invalidSvgFallback.files[0]!.bytes.toString("utf8");
    assertOfflineCspSafe(mmdHtml);
    assert.ok(mmdHtml.includes("sequenceDiagram"));
    assert.ok(mmdHtml.includes('href="./flow.mermaid"'));
  });

  it("allows renderedSvg on Cloudflare BYO publish without triggering V1 option rejection", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "codexhost-wave21-cf-"));
    const cfAccountId = "cf_acct_wave21";
    const recordedManifests: Array<Record<string, { hash: string; size: number }>> = [];

    const readBody = async (req: IncomingMessage): Promise<Buffer> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks);
    };
    const sendJson = (res: ServerResponse, status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    const server = createServer(async (req, res) => {
      const url = req.url ?? "/";
      const body = await readBody(req);
      if (req.method === "POST" && url.endsWith("/assets-upload-session")) {
        const parsed = JSON.parse(body.toString("utf8")) as {
          manifest: Record<string, { hash: string; size: number }>;
        };
        recordedManifests.push(parsed.manifest);
        sendJson(res, 200, { success: true, result: { jwt: "cf-jwt", buckets: [] } });
        return;
      }
      if (req.method === "PUT" && url.includes("/workers/scripts/")) {
        sendJson(res, 200, { success: true, result: { id: "chost-art-test" } });
        return;
      }
      if (req.method === "POST" && url.endsWith("/subdomain")) {
        sendJson(res, 200, { success: true, result: { enabled: true } });
        return;
      }
      sendJson(res, 404, { success: false });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const cfApiBase = `http://127.0.0.1:${String(port)}`;

    try {
      const boardId = `${ART_ID_BASE}06`;
      const host = createMockHost({
        [boardId]: {
          kind: "diagram",
          title: "CF Board",
          version: 1,
          entryPath: "arch.excalidraw",
          files: {
            "arch.excalidraw": {
              mediaType: "application/vnd.excalidraw+json",
              content: '{"type":"excalidraw","version":2,"elements":[]}',
            },
          },
        },
      });
      const rpc = new RpcRegistry();
      const sharing = createWebArtifactsSharing({
        host,
        events: { emit: () => undefined },
        data: new DataDir(tmpDir),
        cloudflareApiBaseUrl: cfApiBase,
      });
      sharing.register(rpc);
      const auth: RequestAuth = { credential: "local", local: true, release: () => undefined };

      await rpc.dispatch(
        ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD,
        {
          args: {
            provider: "cloudflare_byo",
            accountId: cfAccountId,
            apiToken: "cf_tok_wave21",
            subdomain: "wave21",
          },
        },
        auth,
      );

      const pubRes = await rpc.dispatch(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        {
          args: {
            artifactId: boardId,
            provider: "cloudflare_byo",
            renderedSvg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
          },
        },
        auth,
      );
      assert.equal(pubRes.ok, true);
      assert.deepEqual(Object.keys(recordedManifests[0]!).sort(), [
        "/arch.excalidraw",
        "/diagram.svg",
        "/index.html",
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("share-renderers: structured data artifacts (CSV, TSV, XLSX, XLS, JSON, YAML, TOML, XML)", () => {
  it("parses CSV/TSV with RFC-4180 quotes, enforces 3,000-row inline cap, and escapes XSS payloads", async () => {
    const xssPayload = "</script><img src=x onerror=alert(1)>";
    const csvLines = ["name,score,note", `"Acme, Inc.",120,"${xssPayload}"`];
    for (let i = 0; i < MAX_INLINE_TABLE_ROWS + 5; i += 1) {
      csvLines.push(`row-${String(i)},${String(i)},ok`);
    }
    const csvText = `\uFEFF${csvLines.join("\r\n")}`;

    const parsed = parseDelimitedTable(csvText, ",");
    assert.equal(parsed.totalRows, MAX_INLINE_TABLE_ROWS + 6);
    assert.equal(parsed.rows.length, MAX_INLINE_TABLE_ROWS);
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.rows[0]![0], "Acme, Inc.");
    assert.equal(parsed.rows[0]![2], xssPayload);

    const csvId = `${ART_ID_BASE}07`;
    const tsvId = `${ART_ID_BASE}08`;
    const host = createMockHost({
      [csvId]: {
        kind: "data",
        title: `Metrics ${xssPayload}`,
        version: 1,
        entryPath: "metrics.csv",
        files: { "metrics.csv": { mediaType: "text/csv", content: csvText } },
      },
      [tsvId]: {
        kind: "data",
        title: "Events TSV",
        version: 1,
        entryPath: "events.tsv",
        files: {
          "events.tsv": {
            mediaType: "text/tab-separated-values",
            content: "service\tlatency_ms\ngateway\t12.5\nauth\t8.2\n",
          },
        },
      },
    });

    const csvBundle = await packArtifactForShare(host, { artifactId: csvId });
    assert.deepEqual(
      csvBundle.files.map((f) => f.path),
      ["index.html", "metrics.csv"],
    );
    const csvHtml = csvBundle.files[0]!.bytes.toString("utf8");
    assertOfflineCspSafe(csvHtml);
    assert.equal(csvHtml.includes(xssPayload), false, "Raw XSS payload must be escaped");
    assert.ok(csvHtml.includes("\\u003c/script\\u003e\\u003cimg src=x onerror=alert(1)\\u003e"));
    assert.ok(csvHtml.includes('"truncated":true'));
    assert.ok(csvHtml.includes('href="./metrics.csv"'));

    const tsvBundle = await packArtifactForShare(host, { artifactId: tsvId });
    const tsvHtml = tsvBundle.files[0]!.bytes.toString("utf8");
    assertOfflineCspSafe(tsvHtml);
    assert.ok(tsvHtml.includes(">TSV<"));
    assert.ok(tsvHtml.includes('"gateway"'));
  });

  it("parses multi-sheet .xlsx via node:zlib and renders sheet tabs with XSS-safe JSON data", async () => {
    const xlsxBuf = buildMultiSheetXlsx();
    const sheets = parseXlsxWorkbook(xlsxBuf);
    assert.equal(sheets.length, 2);
    assert.equal(sheets[0]!.name, "Overview");
    assert.deepEqual(sheets[0]!.headers, ["Region", "Revenue", "Active"]);
    assert.deepEqual(sheets[0]!.rows, [
      ["APAC & EU", "4200", "TRUE"],
      ["</script><img onerror=1>", "980.5", "FALSE"],
    ]);
    assert.equal(sheets[1]!.name, "Details & Notes");
    assert.deepEqual(sheets[1]!.headers, ["Item", "Col 2", "Note"]);
    assert.deepEqual(sheets[1]!.rows, [["Alpha", "", "Sparse column C"]]);

    const xlsxId = `${ART_ID_BASE}09`;
    const xlsId = `${ART_ID_BASE}10`;
    const host = createMockHost({
      [xlsxId]: {
        kind: "data",
        title: "Q4 Report",
        version: 1,
        entryPath: "q4.xlsx",
        files: {
          "q4.xlsx": {
            mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            content: xlsxBuf,
          },
        },
      },
      [xlsId]: {
        kind: "data",
        title: "Legacy Workbook",
        version: 1,
        entryPath: "legacy.xls",
        files: {
          "legacy.xls": {
            mediaType: "application/vnd.ms-excel",
            content: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
          },
        },
      },
    });

    const xlsxBundle = await packArtifactForShare(host, { artifactId: xlsxId });
    assert.deepEqual(
      xlsxBundle.files.map((f) => f.path),
      ["index.html", "q4.xlsx"],
    );
    const xlsxHtml = xlsxBundle.files[0]!.bytes.toString("utf8");
    assertOfflineCspSafe(xlsxHtml);
    assert.ok(xlsxHtml.includes(">XLSX<"));
    assert.ok(xlsxHtml.includes('"Overview"'));
    assert.ok(xlsxHtml.includes('"Details \\u0026 Notes"'));
    assert.equal(xlsxHtml.includes("</script><img onerror=1>"), false);

    const xlsBundle = await packArtifactForShare(host, { artifactId: xlsId });
    assert.deepEqual(
      xlsBundle.files.map((f) => f.path),
      ["index.html", "legacy.xls"],
    );
    const xlsHtml = xlsBundle.files[0]!.bytes.toString("utf8");
    assertOfflineCspSafe(xlsHtml);
    assert.ok(xlsHtml.includes(">XLS<"));
    assert.ok(xlsHtml.includes('href="./legacy.xls"'));
  });

  it("renders interactive JSON tree and YAML/TOML/XML inspectors with strict XSS escaping", async () => {
    const xss = "</script><img onerror=1>";
    const jsonId = `${ART_ID_BASE}11`;
    const yamlId = `${ART_ID_BASE}12`;
    const tomlId = `${ART_ID_BASE}13`;
    const xmlId = `${ART_ID_BASE}14`;

    const host = createMockHost({
      [jsonId]: {
        kind: "data",
        title: "App Config",
        version: 1,
        entryPath: "config.json",
        files: {
          "config.json": {
            mediaType: "application/json",
            content: JSON.stringify({ service: "codexhost", xss, nested: { retries: 3 } }),
          },
        },
      },
      [yamlId]: {
        kind: "data",
        title: "Deploy Manifest",
        version: 1,
        entryPath: "deploy.yaml",
        files: {
          "deploy.yaml": {
            mediaType: "application/yaml",
            content: `name: edge\nnote: "${xss}"\nreplicas: 2\n`,
          },
        },
      },
      [tomlId]: {
        kind: "data",
        title: "Cargo Config",
        version: 1,
        entryPath: "settings.toml",
        files: {
          "settings.toml": {
            mediaType: "application/toml",
            content: `[server]\nhost = "127.0.0.1"\nbanner = "${xss}"\n`,
          },
        },
      },
      [xmlId]: {
        kind: "data",
        title: "Catalog Feed",
        version: 1,
        entryPath: "catalog.xml",
        files: {
          "catalog.xml": {
            mediaType: "application/xml",
            content: `<catalog><item>${xss}</item></catalog>`,
          },
        },
      },
    });

    const jsonBundle = await packArtifactForShare(host, { artifactId: jsonId });
    const jsonHtml = jsonBundle.files[0]!.bytes.toString("utf8");
    assertOfflineCspSafe(jsonHtml);
    assert.ok(jsonHtml.includes("btn-expand"));
    assert.ok(jsonHtml.includes("btn-collapse"));
    assert.ok(jsonHtml.includes("btn-copy"));
    assert.equal(jsonHtml.includes(xss), false);
    assert.ok(jsonHtml.includes("\\u003c/script\\u003e\\u003cimg onerror=1\\u003e"));
    assert.equal(jsonBundle.files[1]!.path, "config.json");

    for (const [id, badge, filePath] of [
      [yamlId, "YAML", "deploy.yaml"],
      [tomlId, "TOML", "settings.toml"],
      [xmlId, "XML", "catalog.xml"],
    ] as const) {
      const bundle = await packArtifactForShare(host, { artifactId: id });
      assert.deepEqual(
        bundle.files.map((f) => f.path),
        ["index.html", filePath],
      );
      const html = bundle.files[0]!.bytes.toString("utf8");
      assertOfflineCspSafe(html);
      assert.ok(html.includes(`>${badge}<`));
      assert.ok(html.includes("search-box"));
      assert.ok(html.includes("btn-copy"));
      assert.equal(html.includes(xss), false);
    }
  });
});
