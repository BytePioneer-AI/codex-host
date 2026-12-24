import {
  mkdtempSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, open, opendir, readdir, readlink, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject, JsonRpcRequest } from "@codexhost/protocol-core";
import {
  WORKSPACE_FILES_CONTRACT_VERSION,
  WORKSPACE_FILES_LIST_METHOD,
  WORKSPACE_FILES_MAX_IMAGE_BYTES,
  WORKSPACE_FILES_MAX_IMAGE_PIXELS,
  WORKSPACE_FILES_MAX_TEXT_BYTES,
  WORKSPACE_FILES_READ_METHOD,
  WORKSPACE_FILES_RPC_METHODS,
  WORKSPACE_FILES_STAT_METHOD,
  isUnsupportedWorkspaceFilesRpcError,
  workspaceFilesErrorReasonOf,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { DesktopControlRequests } from "../src/desktop-control-requests.js";
import { isExternalOnlyDesktopMethod } from "../src/external-only-desktop-methods.js";
import type { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import {
  isPathWithinRoot,
  listWorkspaceDirectory,
  normalizeWorkspaceRelativePath,
  readWorkspaceFile,
  type WorkspaceFilesFsOps,
} from "../src/workspace-files.js";
import {
  dispatchAppServerWorkspaceFilesRequest,
  handleWorkspaceFilesRequest,
  type WorkspaceFilesScopeResolver,
  type WorkspaceThreadScopeResolution,
} from "../src/workspace-files-requests.js";
import { groupMember, groupRoom } from "./group-chat-fixture.js";

// Valid 1x1 PNG (67 bytes)
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const PNG_1X1_BYTES = Buffer.from(PNG_1X1_BASE64, "base64");

// Minimal valid 2x3 baseline JPEG
const JPEG_2X3_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x03, 0x00, 0x02, 0x01, 0x01, 0x11,
  0x00, 0xff, 0xd9,
]);

// Minimal valid 4x5 GIF89a
const GIF_4X5_BYTES = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x04, 0x00, 0x05, 0x00, 0x00, 0x00, 0x00, 0x3b,
]);

// Minimal valid 6x7 WebP VP8X
const WEBP_6X7_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x16, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58,
  0x0a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x00, 0x00, 0x06, 0x00, 0x00,
]);

function hugePixelPngBytes(): Buffer {
  const buf = Buffer.from(PNG_1X1_BYTES);
  buf.writeUInt32BE(10_000, 16);
  buf.writeUInt32BE(10_000, 20);
  return buf;
}

function createSymlinkOrSkip(target: string, linkPath: string, type: "file" | "dir"): boolean {
  try {
    symlinkSync(
      target,
      linkPath,
      process.platform === "win32" ? (type === "dir" ? "junction" : "file") : undefined,
    );
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      return false;
    }
    throw error;
  }
}

describe("confined read-only workspace file RPCs", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createRpcFixture(options?: {
    rooms?: GroupRoom[];
    threads?: Map<string, WorkspaceThreadScopeResolution>;
    fsOps?: WorkspaceFilesFsOps;
  }) {
    const rooms = new Map(
      (options?.rooms ?? []).map((room) => [room.roomId, structuredClone(room)]),
    );
    const threads = options?.threads ?? new Map<string, WorkspaceThreadScopeResolution>();
    const resolver: WorkspaceFilesScopeResolver = {
      getGroupRoom: async (roomId) => {
        const found = rooms.get(roomId);
        return found ? structuredClone(found) : null;
      },
      resolveThreadScope: async (threadId) => threads.get(threadId) ?? { kind: "not-found" },
    };
    let nextId = 1;
    const rpc = async (method: string, params: JsonObject) =>
      handleWorkspaceFilesRequest(
        { jsonrpc: "2.0", id: nextId++, method, params },
        { resolver, fsOps: options?.fsOps },
      );
    return { rooms, threads, resolver, rpc };
  }

  it("lists, stats, and reads confined text/code/markdown files including #2765 dot-prefixed entries", async () => {
    const root = makeTempDir("codexhost-ws-files-");
    mkdirSync(path.join(root, "src"));
    mkdirSync(path.join(root, "..dir"));
    mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(path.join(root, "README.md"), "# Hello\nLine 2\nLine 3\n", "utf8");
    writeFileSync(path.join(root, "empty.txt"), "", "utf8");
    writeFileSync(
      path.join(root, "src", "App.tsx"),
      "export const Icon = () => <svg />;\n",
      "utf8",
    );
    writeFileSync(path.join(root, "..dir", "..notes.md"), "dot-prefixed content\n", "utf8");
    writeFileSync(path.join(root, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");

    const room = groupRoom([], { defaultCwd: root });
    const { rpc } = createRpcFixture({ rooms: [room] });
    const scope = { kind: "groupRoom", roomId: room.roomId };

    // Root listing with stable ordering and truncation
    const listAll = await rpc(WORKSPACE_FILES_LIST_METHOD, { scope });
    expect("result" in listAll).toBe(true);
    const listResult = (listAll as { result: Record<string, unknown> }).result;
    expect(listResult.contractVersion).toBe(WORKSPACE_FILES_CONTRACT_VERSION);
    expect(listResult.path).toBe("");
    expect(listResult.truncated).toBe(false);
    expect(
      (listResult.entries as Array<{ name: string; path: string; type: string }>).map((e) => [
        e.name,
        e.path,
        e.type,
      ]),
    ).toEqual([
      ["..dir", "..dir", "directory"],
      [".github", ".github", "directory"],
      ["README.md", "README.md", "file"],
      ["empty.txt", "empty.txt", "file"],
      ["src", "src", "directory"],
    ]);

    const listTruncated = await rpc(WORKSPACE_FILES_LIST_METHOD, { scope, limit: 2 });
    expect(
      (listTruncated as { result: { entries: unknown[]; truncated: boolean } }).result,
    ).toMatchObject({
      truncated: true,
    });
    expect((listTruncated as { result: { entries: unknown[] } }).result.entries).toHaveLength(2);

    // #2765 dot-prefixed directory listing, stat, and read
    const dotList = await rpc(WORKSPACE_FILES_LIST_METHOD, { scope, path: "..dir" });
    expect((dotList as { result: Record<string, unknown> }).result).toMatchObject({
      path: "..dir",
      entries: [{ name: "..notes.md", path: "..dir/..notes.md", type: "file" }],
      truncated: false,
    });
    const dotRead = await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "..dir/..notes.md" });
    expect((dotRead as { result: Record<string, unknown> }).result).toMatchObject({
      kind: "text",
      path: "..dir/..notes.md",
      text: "dot-prefixed content",
      lines: 1,
      eof: true,
    });

    // Stat root, directory, and file without leaking host absolute paths
    const rootStat = await rpc(WORKSPACE_FILES_STAT_METHOD, { scope, path: "." });
    expect((rootStat as { result: Record<string, unknown> }).result).toMatchObject({
      contractVersion: 1,
      path: "",
      type: "directory",
    });
    expect("absolutePath" in (rootStat as { result: Record<string, unknown> }).result).toBe(false);

    const fileStat = await rpc(WORKSPACE_FILES_STAT_METHOD, { scope, path: "README.md" });
    expect((fileStat as { result: Record<string, unknown> }).result).toMatchObject({
      contractVersion: 1,
      path: "README.md",
      name: "README.md",
      type: "file",
      size: Buffer.byteLength("# Hello\nLine 2\nLine 3\n", "utf8"),
    });

    // Text line paging and empty file handling
    const page1 = await rpc(WORKSPACE_FILES_READ_METHOD, {
      scope,
      path: "README.md",
      offset: 1,
      limit: 2,
    });
    expect((page1 as { result: Record<string, unknown> }).result).toMatchObject({
      kind: "text",
      offset: 1,
      text: "# Hello\nLine 2",
      lines: 2,
      eof: false,
    });

    const page2 = await rpc(WORKSPACE_FILES_READ_METHOD, {
      scope,
      path: "README.md",
      offset: 3,
      limit: 2,
    });
    expect((page2 as { result: Record<string, unknown> }).result).toMatchObject({
      kind: "text",
      offset: 3,
      text: "Line 3",
      lines: 1,
      eof: true,
    });

    const pastEof = await rpc(WORKSPACE_FILES_READ_METHOD, {
      scope,
      path: "README.md",
      offset: 10,
      limit: 5,
    });
    expect((pastEof as { result: Record<string, unknown> }).result).toMatchObject({
      kind: "text",
      offset: 10,
      text: "",
      lines: 0,
      eof: true,
    });

    const emptyRead = await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "empty.txt" });
    expect((emptyRead as { result: Record<string, unknown> }).result).toMatchObject({
      kind: "text",
      size: 0,
      offset: 1,
      text: "",
      lines: 0,
      eof: true,
    });

    // TSX source file containing <svg /> still reads cleanly as text (no false positive)
    const tsxRead = await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "src/App.tsx" });
    expect((tsxRead as { result: Record<string, unknown> }).result).toMatchObject({
      kind: "text",
      text: "export const Icon = () => <svg />;",
    });
  });

  it("enforces separate text (2 MiB) and raster image (10 MiB / 64M px) caps and safe degradation for binary and SVG/HTML", async () => {
    const root = makeTempDir("codexhost-ws-caps-");
    writeFileSync(path.join(root, "pic.png"), PNG_1X1_BYTES);
    writeFileSync(path.join(root, "photo.jpg"), JPEG_2X3_BYTES);
    writeFileSync(path.join(root, "anim.gif"), GIF_4X5_BYTES);
    writeFileSync(path.join(root, "modern.webp"), WEBP_6X7_BYTES);

    // Valid PNG > 2 MiB text cap but <= 10 MiB image cap succeeds as image
    const midPng = Buffer.concat([
      PNG_1X1_BYTES,
      Buffer.alloc(WORKSPACE_FILES_MAX_TEXT_BYTES + 4096),
    ]);
    writeFileSync(path.join(root, "mid.png"), midPng);

    // Oversized text (> 2 MiB) including multibyte CJK spanning the 4 KiB probe boundary degrades as too-large, not binary
    writeFileSync(
      path.join(root, "big.txt"),
      "a".repeat(WORKSPACE_FILES_MAX_TEXT_BYTES + 64),
      "utf8",
    );
    writeFileSync(
      path.join(root, "big-utf8.txt"),
      `${"a".repeat(4095)}${"中".repeat(Math.ceil(WORKSPACE_FILES_MAX_TEXT_BYTES / 3))}`,
      "utf8",
    );
    // SVG carrying prepended PNG magic bytes must still be blocked as unsafe-inline-format
    writeFileSync(
      path.join(root, "polyglot.svg"),
      Buffer.concat([PNG_1X1_BYTES, Buffer.from("<svg/>")]),
    );

    // Oversized image (> 10 MiB) and > 64M pixel bomb degrade safely
    const hugePng = Buffer.concat([
      PNG_1X1_BYTES,
      Buffer.alloc(WORKSPACE_FILES_MAX_IMAGE_BYTES - PNG_1X1_BYTES.length + 1),
    ]);
    writeFileSync(path.join(root, "huge.png"), hugePng);
    writeFileSync(path.join(root, "bomb.png"), hugePixelPngBytes());

    // Binary, invalid UTF-8, forged raster extension, and SVG/HTML variants
    writeFileSync(path.join(root, "data.bin"), Buffer.from([0x68, 0x69, 0x00, 0x7f]));
    writeFileSync(
      path.join(root, "big.bin"),
      Buffer.concat([Buffer.from([0x00, 0xff]), Buffer.alloc(WORKSPACE_FILES_MAX_TEXT_BYTES + 32)]),
    );
    writeFileSync(path.join(root, "bad-utf8.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
    writeFileSync(path.join(root, "forged.png"), "not really a png", "utf8");
    writeFileSync(
      path.join(root, "logo.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      "utf8",
    );
    writeFileSync(
      path.join(root, "page.html"),
      "<!DOCTYPE html><html><body><script>alert(1)</script></body></html>",
      "utf8",
    );
    writeFileSync(
      path.join(root, "disguised.png"),
      '<?xml version="1.0"?><!-- c --><svg xmlns="http://www.w3.org/2000/svg"></svg>',
      "utf8",
    );
    writeFileSync(
      path.join(root, "vector.xml"),
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>',
      "utf8",
    );
    writeFileSync(path.join(root, "raw-html"), "\uFEFF<!DOCTYPE html><html></html>", "utf8");
    writeFileSync(path.join(root, "plain.txt"), "just text", "utf8");

    const room = groupRoom([], { defaultCwd: root });
    const { rpc } = createRpcFixture({ rooms: [room] });
    const scope = { kind: "groupRoom", roomId: room.roomId };

    // Supported raster images
    expect(
      ((await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "pic.png" })) as { result: unknown })
        .result,
    ).toMatchObject({
      kind: "image",
      mediaType: "image/png",
      dataBase64: PNG_1X1_BASE64,
      width: 1,
      height: 1,
    });
    expect(
      (
        (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "photo.jpg" })) as {
          result: unknown;
        }
      ).result,
    ).toMatchObject({
      kind: "image",
      mediaType: "image/jpeg",
      width: 2,
      height: 3,
    });
    expect(
      ((await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "anim.gif" })) as { result: unknown })
        .result,
    ).toMatchObject({
      kind: "image",
      mediaType: "image/gif",
      width: 4,
      height: 5,
    });
    expect(
      (
        (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "modern.webp" })) as {
          result: unknown;
        }
      ).result,
    ).toMatchObject({
      kind: "image",
      mediaType: "image/webp",
      width: 6,
      height: 7,
    });

    // 2 MiB+ PNG passes image cap (10 MiB)
    const midRes = (
      (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "mid.png" })) as {
        result: Record<string, unknown>;
      }
    ).result;
    expect(midRes.kind).toBe("image");
    expect(midRes.mediaType).toBe("image/png");
    expect(midRes.size).toBe(midPng.byteLength);

    // Oversized text (ASCII and multibyte UTF-8 spanning the 4 KiB probe boundary) -> too-large (2 MiB cap), no text returned
    for (const file of ["big.txt", "big-utf8.txt"]) {
      const bigText = (
        (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: file })) as {
          result: Record<string, unknown>;
        }
      ).result;
      expect(bigText).toMatchObject({
        kind: "too-large",
        reason: "text-too-large",
        limitBytes: WORKSPACE_FILES_MAX_TEXT_BYTES,
        fallbackAction: "open-external",
      });
      expect("text" in bigText).toBe(false);
    }
    expect(
      (
        (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "polyglot.svg" })) as {
          result: Record<string, unknown>;
        }
      ).result,
    ).toMatchObject({
      kind: "unsupported",
      reason: "unsafe-inline-format",
      format: "svg",
      fallbackAction: "open-external",
    });

    // Oversized image -> too-large (10 MiB cap), no base64 returned
    const hugeImg = (
      (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "huge.png" })) as {
        result: Record<string, unknown>;
      }
    ).result;
    expect(hugeImg).toMatchObject({
      kind: "too-large",
      reason: "image-too-large",
      limitBytes: WORKSPACE_FILES_MAX_IMAGE_BYTES,
      fallbackAction: "open-external",
    });
    expect("dataBase64" in hugeImg).toBe(false);

    // Pixel-bomb PNG -> too-large (64M pixel cap), no base64 returned
    const bombImg = (
      (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "bomb.png" })) as {
        result: Record<string, unknown>;
      }
    ).result;
    expect(bombImg).toMatchObject({
      kind: "too-large",
      reason: "image-too-many-pixels",
      limitPixels: WORKSPACE_FILES_MAX_IMAGE_PIXELS,
      fallbackAction: "open-external",
    });
    expect("dataBase64" in bombImg).toBe(false);

    // Binary & invalid UTF-8 & forged raster extension -> binary degradation
    for (const file of ["data.bin", "big.bin", "bad-utf8.txt"]) {
      const res = (
        (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: file })) as {
          result: Record<string, unknown>;
        }
      ).result;
      expect(res).toMatchObject({
        kind: "binary",
        reason: "binary-content",
        fallbackAction: "open-external",
      });
      expect("text" in res || "dataBase64" in res).toBe(false);
    }
    const forgedPng = (
      (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "forged.png" })) as {
        result: Record<string, unknown>;
      }
    ).result;
    expect(forgedPng).toMatchObject({
      kind: "binary",
      reason: "invalid-image",
      fallbackAction: "open-external",
    });

    // SVG and HTML (by extension, disguised extension, XML, extensionless, and explicit text/image modes)
    for (const [file, format] of [
      ["logo.svg", "svg"],
      ["page.html", "html"],
      ["disguised.png", "svg"],
      ["vector.xml", "svg"],
      ["raw-html", "html"],
    ] as const) {
      for (const mode of ["auto", "text", "image"] as const) {
        if (
          mode === "image" &&
          (file === "disguised.png" || file === "vector.xml" || file === "raw-html")
        ) {
          // Even in image mode, disguised SVG/HTML degrades as unsafe-inline-format
        }
        const res = (
          (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: file, mode })) as {
            result: Record<string, unknown>;
          }
        ).result;
        expect(res).toMatchObject({
          kind: "unsupported",
          reason: "unsafe-inline-format",
          format,
          fallbackAction: "open-external",
        });
        expect("text" in res || "dataBase64" in res).toBe(false);
      }
    }

    // Explicit mode mismatches degrade cleanly
    expect(
      (
        (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "pic.png", mode: "text" })) as {
          result: Record<string, unknown>;
        }
      ).result,
    ).toMatchObject({ kind: "binary", reason: "binary-content", fallbackAction: "open-external" });
    expect(
      (
        (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "plain.txt", mode: "image" })) as {
          result: Record<string, unknown>;
        }
      ).result,
    ).toMatchObject({
      kind: "unsupported",
      reason: "not-raster-image",
      fallbackAction: "open-external",
    });

    // Indeterminate prefix (4096+ spaces, boundary-split tag, or >16 XML comments) must still be sniffed on full bounded content
    writeFileSync(path.join(root, "padded-svg"), `${" ".repeat(4096)}<svg/>`, "utf8");
    writeFileSync(path.join(root, "split-svg"), `${" ".repeat(4094)}<svg/>`, "utf8");
    writeFileSync(
      path.join(root, "many-comments.xml"),
      `${"<!-- c -->".repeat(20)}<svg><rect/></svg>`,
      "utf8",
    );
    writeFileSync(path.join(root, "padded-text"), `${" ".repeat(4096)}plain text body`, "utf8");
    writeFileSync(path.join(root, "Component.tsx"), "export const Icon = () => <svg/>;\n", "utf8");

    for (const file of ["padded-svg", "split-svg", "many-comments.xml"]) {
      const res = (
        (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: file, mode: "auto" })) as {
          result: Record<string, unknown>;
        }
      ).result;
      expect(res, `expected unsafe-inline-format for ${file}`).toMatchObject({
        kind: "unsupported",
        reason: "unsafe-inline-format",
        format: "svg",
        fallbackAction: "open-external",
      });
      expect("text" in res).toBe(false);
    }
    expect(
      (
        (await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "padded-text", mode: "auto" })) as {
          result: Record<string, unknown>;
        }
      ).result,
    ).toMatchObject({ kind: "text", text: `${" ".repeat(4096)}plain text body` });
    expect(
      (
        (await rpc(WORKSPACE_FILES_READ_METHOD, {
          scope,
          path: "Component.tsx",
          mode: "auto",
        })) as {
          result: Record<string, unknown>;
        }
      ).result,
    ).toMatchObject({ kind: "text", text: "export const Icon = () => <svg/>;" });
  });

  it("rejects path traversal, arbitrary absolute paths, UNC/device paths, control chars, ADS, and kind mismatches", async () => {
    const root = makeTempDir("codexhost-ws-reject-");
    mkdirSync(path.join(root, "sub"));
    writeFileSync(path.join(root, "file.txt"), "ok", "utf8");

    const room = groupRoom([], { defaultCwd: root });
    const { rpc } = createRpcFixture({ rooms: [room] });
    const scope = { kind: "groupRoom", roomId: room.roomId };

    const badPaths = [
      "..",
      "../outside.txt",
      "sub/../../outside.txt",
      "sub\\..\\..\\outside.txt",
      "/etc/passwd",
      "\\Windows\\win.ini",
      "C:\\Windows\\win.ini",
      "/C:/Windows/win.ini",
      "//server/share/a.txt",
      "\\\\server\\share\\a.txt",
      "\\\\?\\C:\\temp\\a.txt",
      "\\\\.\\COM1",
      "\\??\\C:\\temp\\a.txt",
      "file:///etc/passwd",
      "http://example.com/a.txt",
      "bad\u0000.txt",
      "bad\n.txt",
      "bad\r.txt",
      "bad\u007f.txt",
      ".",
      "sub/",
    ];
    for (const badPath of badPaths) {
      const reply = await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: badPath });
      expect("error" in reply, `expected rejection for ${JSON.stringify(badPath)}`).toBe(true);
      expect(workspaceFilesErrorReasonOf(reply)).toBe("INVALID_PATH");
    }

    // Cross-platform verification of Windows reserved device names, trailing dots/spaces, ADS, and #2765 dot-prefix containment
    for (const winBad of [
      "CON",
      "NUL",
      "CON .txt",
      "NUL .txt",
      "aux.txt",
      "sub/COM1",
      "sub/LPT9.log",
      "notes.txt:Zone.Identifier",
      "evil.svg.",
      "index.html ",
      ".. ",
      "sub/.. ",
      "   ",
    ]) {
      expect(
        () => normalizeWorkspaceRelativePath(winBad, "win32", { allowRoot: false }),
        `expected win32 rejection for ${JSON.stringify(winBad)}`,
      ).toThrow();
    }
    expect(isPathWithinRoot("C:\\repo\\..dir\\..notes.md", "C:\\repo", "win32", false)).toBe(true);
    expect(isPathWithinRoot("/repo/..dir/..notes.md", "/repo", "linux", false)).toBe(true);
    expect(isPathWithinRoot("/repo/../outside", "/repo", "linux", false)).toBe(false);
    expect(isPathWithinRoot("C:\\work\\repo-secret\\a.txt", "C:\\work\\repo", "win32", false)).toBe(
      false,
    );

    // ENAMETOOLONG / EACCES / EBUSY are mapped to structured errors without leaking host absolute paths
    const expectNoHostPathLeak = (reply: unknown) => {
      const serialized = JSON.stringify(reply);
      expect(serialized).not.toContain(root);
      expect(serialized).not.toContain(JSON.stringify(root).slice(1, -1));
      expect(serialized).not.toContain(path.basename(root));
    };
    const longSegmentReply = await rpc(WORKSPACE_FILES_STAT_METHOD, {
      scope,
      path: "a".repeat(300),
    });
    expect("error" in longSegmentReply).toBe(true);
    expectNoHostPathLeak(longSegmentReply);
    expect(["INVALID_PATH", "NOT_FOUND"]).toContain(workspaceFilesErrorReasonOf(longSegmentReply));

    const busyFsOps: WorkspaceFilesFsOps = {
      lstat,
      stat,
      open: (async () => {
        const err = Object.assign(
          new Error(`EBUSY: resource busy or locked, open '${root}/file.txt'`),
          { code: "EBUSY" },
        );
        throw err;
      }) as typeof open,
      realpath,
      readdir,
      readlink,
      platform: process.platform,
    };
    const { rpc: busyRpc } = createRpcFixture({ rooms: [room], fsOps: busyFsOps });
    const busyReply = await busyRpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "file.txt" });
    expect("error" in busyReply).toBe(true);
    expect(workspaceFilesErrorReasonOf(busyReply)).toBe("ACCESS_DENIED");
    expectNoHostPathLeak(busyReply);

    // Kind mismatches
    const listOnFile = await rpc(WORKSPACE_FILES_LIST_METHOD, { scope, path: "file.txt" });
    expect(workspaceFilesErrorReasonOf(listOnFile)).toBe("NOT_DIRECTORY");

    const readOnDir = await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "sub" });
    expect(workspaceFilesErrorReasonOf(readOnDir)).toBe("NOT_REGULAR_FILE");
  });

  it("blocks symlink escapes without leaking outside metadata in listings and allows intra-workspace symlinks", async () => {
    const parent = makeTempDir("codexhost-ws-sym-");
    const root = path.join(parent, "workspace");
    const outside = path.join(parent, "outside");
    mkdirSync(path.join(root, "inner"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(root, "inner", "safe.txt"), "inside", "utf8");
    writeFileSync(path.join(outside, "secret.txt"), "top-secret-payload", "utf8");

    const escapedDir = path.join(root, "escape-dir");
    const escapedFile = path.join(root, "escape-file.txt");
    const intraFile = path.join(root, "safe-link.txt");
    const brokenLink = path.join(root, "broken-link.txt");

    const dirLinked = createSymlinkOrSkip(outside, escapedDir, "dir");
    const fileLinked = createSymlinkOrSkip(path.join(outside, "secret.txt"), escapedFile, "file");
    const intraLinked = createSymlinkOrSkip(
      path.join(root, "inner", "safe.txt"),
      intraFile,
      "file",
    );
    const brokenLinked = createSymlinkOrSkip(path.join(root, "missing.txt"), brokenLink, "file");

    const room = groupRoom([], { defaultCwd: root });
    const { rpc } = createRpcFixture({ rooms: [room] });
    const scope = { kind: "groupRoom", roomId: room.roomId };

    if (dirLinked) {
      const listEscape = await rpc(WORKSPACE_FILES_LIST_METHOD, { scope, path: "escape-dir" });
      expect(workspaceFilesErrorReasonOf(listEscape)).toBe("OUTSIDE_WORKSPACE");
      const readThroughEscapeDir = await rpc(WORKSPACE_FILES_READ_METHOD, {
        scope,
        path: "escape-dir/secret.txt",
      });
      expect(workspaceFilesErrorReasonOf(readThroughEscapeDir)).toBe("OUTSIDE_WORKSPACE");
    }

    if (fileLinked) {
      const statEscape = await rpc(WORKSPACE_FILES_STAT_METHOD, { scope, path: "escape-file.txt" });
      expect(workspaceFilesErrorReasonOf(statEscape)).toBe("OUTSIDE_WORKSPACE");
      const readEscape = await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "escape-file.txt" });
      expect(workspaceFilesErrorReasonOf(readEscape)).toBe("OUTSIDE_WORKSPACE");
    }

    // Listing root must not leak outside symlink target type or size
    const rootList = (
      (await rpc(WORKSPACE_FILES_LIST_METHOD, { scope })) as {
        result: { entries: Array<{ name: string; type: string; size?: number }> };
      }
    ).result;
    if (dirLinked) {
      expect(rootList.entries.find((e) => e.name === "escape-dir")).toEqual({
        name: "escape-dir",
        path: "escape-dir",
        type: "other",
      });
    }
    if (fileLinked) {
      expect(rootList.entries.find((e) => e.name === "escape-file.txt")).toEqual({
        name: "escape-file.txt",
        path: "escape-file.txt",
        type: "other",
      });
    }

    if (intraLinked) {
      expect(rootList.entries.find((e) => e.name === "safe-link.txt")).toMatchObject({
        name: "safe-link.txt",
        type: "file",
        size: 6,
      });
      const readIntra = await rpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "safe-link.txt" });
      expect((readIntra as { result: Record<string, unknown> }).result).toMatchObject({
        kind: "text",
        text: "inside",
      });
    }

    if (brokenLinked) {
      const statBroken = await rpc(WORKSPACE_FILES_STAT_METHOD, { scope, path: "broken-link.txt" });
      expect(workspaceFilesErrorReasonOf(statBroken)).toBe("NOT_FOUND");
      expect(rootList.entries.find((e) => e.name === "broken-link.txt")).toEqual({
        name: "broken-link.txt",
        path: "broken-link.txt",
        type: "other",
      });
    }

    // Deterministic fsOps symlink-escape, outside-existence-oracle, and symlink-extension-spoof regression
    writeFileSync(path.join(root, "evil.svg"), "<svg><script>alert(1)</script></svg>", "utf8");
    const realRoot = await realpath(root);
    const realOutsideDir = await realpath(outside);
    const realOutsideFile = await realpath(path.join(outside, "secret.txt"));
    const realEvilSvg = await realpath(path.join(root, "evil.svg"));
    const virtualEscape = path.join(realRoot, "virtual-escape.txt");
    const virtualEscapeDir = path.join(realRoot, "virtual-escape-dir");
    const virtualDanglingOutside = path.join(realRoot, "dangling-outside");
    const virtualSvgAlias = path.join(realRoot, "notes-alias.txt");
    const outsideLstatCalls: string[] = [];
    const mockFsOps: WorkspaceFilesFsOps = {
      lstat: (async (
        targetPath: Parameters<typeof lstat>[0],
        opts?: Parameters<typeof lstat>[1],
      ) => {
        const str = String(targetPath);
        if (str.startsWith(realOutsideDir)) outsideLstatCalls.push(str);
        if (
          str === virtualEscape ||
          str === virtualEscapeDir ||
          str === virtualDanglingOutside ||
          str === virtualSvgAlias
        ) {
          return {
            isSymbolicLink: () => true,
            isDirectory: () => false,
            isFile: () => false,
          } as never;
        }
        return lstat(targetPath, opts as never);
      }) as typeof lstat,
      stat,
      open,
      realpath: (async (targetPath: Parameters<typeof realpath>[0]) => {
        const str = String(targetPath);
        if (str === virtualEscape) return realOutsideFile;
        if (str === virtualEscapeDir) return realOutsideDir;
        if (str === virtualDanglingOutside) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        if (str === virtualSvgAlias) return realEvilSvg;
        return realpath(targetPath);
      }) as typeof realpath,
      readlink: (async (targetPath: Parameters<typeof readlink>[0]) => {
        if (String(targetPath) === virtualDanglingOutside) {
          return path.join(realOutsideDir, "does-not-exist") as never;
        }
        return readlink(targetPath) as never;
      }) as typeof readlink,
      readdir: (async (
        targetPath: Parameters<typeof readdir>[0],
        opts?: Parameters<typeof readdir>[1],
      ) => {
        const realEntries = await readdir(targetPath, opts as never);
        if (String(targetPath) === realRoot) {
          return [
            ...realEntries,
            {
              name: "virtual-escape.txt",
              isDirectory: () => false,
              isFile: () => false,
              isSymbolicLink: () => true,
            },
          ] as never;
        }
        return realEntries;
      }) as typeof readdir,
      platform: process.platform,
    };
    const { rpc: mockRpc } = createRpcFixture({ rooms: [room], fsOps: mockFsOps });
    expect(
      workspaceFilesErrorReasonOf(
        await mockRpc(WORKSPACE_FILES_STAT_METHOD, { scope, path: "virtual-escape.txt" }),
      ),
    ).toBe("OUTSIDE_WORKSPACE");
    expect(
      workspaceFilesErrorReasonOf(
        await mockRpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "virtual-escape.txt" }),
      ),
    ).toBe("OUTSIDE_WORKSPACE");
    // Prefix-level confinement rejects all paths under escaping symlinks identically without probing outside targets
    for (const oraclePath of [
      "virtual-escape-dir/secret.txt",
      "virtual-escape-dir/nonexistent.txt",
      "virtual-escape-dir/restricted/key",
      "dangling-outside",
    ]) {
      expect(
        workspaceFilesErrorReasonOf(
          await mockRpc(WORKSPACE_FILES_STAT_METHOD, { scope, path: oraclePath }),
        ),
        `expected OUTSIDE_WORKSPACE for ${oraclePath}`,
      ).toBe("OUTSIDE_WORKSPACE");
    }
    expect(outsideLstatCalls).toEqual([]);
    const mockList = (
      (await mockRpc(WORKSPACE_FILES_LIST_METHOD, { scope })) as {
        result: { entries: Array<{ name: string; path: string; type: string; size?: number }> };
      }
    ).result;
    expect(mockList.entries.find((e) => e.name === "virtual-escape.txt")).toEqual({
      name: "virtual-escape.txt",
      path: "virtual-escape.txt",
      type: "other",
    });
    // Intra-workspace symlink notes-alias.txt -> evil.svg must still be blocked as unsafe-inline-format
    const spoofedSvgRead = (
      (await mockRpc(WORKSPACE_FILES_READ_METHOD, { scope, path: "notes-alias.txt" })) as {
        result: Record<string, unknown>;
      }
    ).result;
    expect(spoofedSvgRead).toMatchObject({
      kind: "unsupported",
      reason: "unsafe-inline-format",
      format: "svg",
      fallbackAction: "open-external",
    });
    expect("text" in spoofedSvgRead).toBe(false);
  });

  it("defends against TOCTOU file/directory swaps, in-place mtime overwrites, and mid-read growth", async () => {
    const parent = makeTempDir("codexhost-ws-toctou-");
    const root = path.join(parent, "workspace");
    const outside = path.join(parent, "outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const targetFile = path.join(root, "swap.txt");
    const outsideSecret = path.join(outside, "secret.txt");
    writeFileSync(targetFile, "original", "utf8");
    writeFileSync(outsideSecret, "stolen", "utf8");

    const fsOps: WorkspaceFilesFsOps = {
      lstat,
      stat,
      open,
      realpath,
      readdir,
      readlink,
      platform: process.platform,
      beforeOpen: () => {
        unlinkSync(targetFile);
        if (!createSymlinkOrSkip(outsideSecret, targetFile, "file")) {
          writeFileSync(targetFile, "replaced-different-inode", "utf8");
        }
      },
    };

    await expect(
      readWorkspaceFile({ workspaceRoot: root, path: "swap.txt", fsOps }),
    ).rejects.toSatisfy((error: unknown) => {
      const reason = workspaceFilesErrorReasonOf(error);
      return (
        reason === "OUTSIDE_WORKSPACE" ||
        reason === "CONCURRENT_CHANGE" ||
        reason === "NOT_REGULAR_FILE"
      );
    });

    // Directory TOCTOU replacement with an outside symlink/junction before readdir
    const subDir = path.join(root, "sub");
    mkdirSync(subDir);
    const dirFsOps: WorkspaceFilesFsOps = {
      lstat,
      stat,
      open,
      realpath,
      readdir,
      readlink,
      platform: process.platform,
      beforeOpen: () => {
        rmSync(subDir, { recursive: true, force: true });
        expect(createSymlinkOrSkip(outside, subDir, "dir")).toBe(true);
      },
    };
    await expect(
      listWorkspaceDirectory({ workspaceRoot: root, path: "sub", fsOps: dirFsOps }),
    ).rejects.toSatisfy((error: unknown) => {
      const reason = workspaceFilesErrorReasonOf(error);
      return reason === "OUTSIDE_WORKSPACE" || reason === "CONCURRENT_CHANGE";
    });

    // Same-length in-place overwrite (mtimeNs/version change) is rejected as CONCURRENT_CHANGE
    const inplaceFile = path.join(root, "inplace.txt");
    writeFileSync(inplaceFile, "aaaa", "utf8");
    const inplaceFsOps: WorkspaceFilesFsOps = {
      lstat,
      stat,
      open: (async (targetPath: Parameters<typeof open>[0], flags?: Parameters<typeof open>[1]) => {
        const realHandle = await open(targetPath, flags);
        let statCount = 0;
        const wrapped = {
          stat: async (opts?: Parameters<typeof realHandle.stat>[0]) => {
            const info = await realHandle.stat(opts as never);
            statCount += 1;
            if (statCount >= 2 && "mtimeNs" in info) {
              return new Proxy(info, {
                get(target, prop, receiver) {
                  if (prop === "mtimeNs") return info.mtimeNs + 1_000_000n;
                  const value = Reflect.get(target, prop, receiver);
                  return typeof value === "function" ? value.bind(target) : value;
                },
              });
            }
            return info;
          },
          read: realHandle.read.bind(realHandle),
          close: realHandle.close.bind(realHandle),
        };
        return wrapped as unknown as typeof realHandle;
      }) as typeof open,
      realpath,
      readdir,
      readlink,
      platform: process.platform,
    };
    await expect(
      readWorkspaceFile({ workspaceRoot: root, path: "inplace.txt", fsOps: inplaceFsOps }),
    ).rejects.toSatisfy(
      (error: unknown) => workspaceFilesErrorReasonOf(error) === "CONCURRENT_CHANGE",
    );

    // Mid-read concurrent growth past the 2 MiB text cap fails as CONCURRENT_CHANGE (not contradictory too-large)
    const growingFile = path.join(root, "growing.txt");
    writeFileSync(growingFile, "a".repeat(8192), "utf8");
    let grew = false;
    const growingFsOps: WorkspaceFilesFsOps = {
      lstat,
      stat,
      open: (async (targetPath: Parameters<typeof open>[0], flags?: Parameters<typeof open>[1]) => {
        const realHandle = await open(targetPath, flags);
        const wrapped = {
          stat: realHandle.stat.bind(realHandle),
          read: async (
            buf: Parameters<typeof realHandle.read>[0],
            offset?: Parameters<typeof realHandle.read>[1],
            length?: Parameters<typeof realHandle.read>[2],
            position?: Parameters<typeof realHandle.read>[3],
          ) => {
            if (!grew && typeof position === "number" && position > 0) {
              grew = true;
              writeFileSync(growingFile, "a".repeat(WORKSPACE_FILES_MAX_TEXT_BYTES + 1024), "utf8");
            }
            return realHandle.read(buf, offset, length, position);
          },
          close: realHandle.close.bind(realHandle),
        };
        return wrapped as unknown as typeof realHandle;
      }) as typeof open,
      realpath,
      readdir,
      readlink,
      platform: process.platform,
    };
    await expect(
      readWorkspaceFile({ workspaceRoot: root, path: "growing.txt", fsOps: growingFsOps }),
    ).rejects.toSatisfy(
      (error: unknown) => workspaceFilesErrorReasonOf(error) === "CONCURRENT_CHANGE",
    );

    // Ancestor directory swap after intermediate lstat and restore after open must never return outside content
    const swapSub = path.join(root, "swap-sub");
    const swapSubBackup = path.join(parent, "swap-sub-backup");
    mkdirSync(swapSub);
    writeFileSync(path.join(swapSub, "note.txt"), "inside", "utf8");
    writeFileSync(path.join(outside, "note.txt"), "outside", "utf8");

    expect(
      await readWorkspaceFile({ workspaceRoot: root, path: "swap-sub/note.txt" }),
    ).toMatchObject({ kind: "text", text: "inside" });

    const realSwapSub = await realpath(swapSub);
    let swappedSub = false;
    let restoredSub = false;
    const swapAndRestoreFsOps: WorkspaceFilesFsOps = {
      lstat: (async (
        targetPath: Parameters<typeof lstat>[0],
        opts?: Parameters<typeof lstat>[1],
      ) => {
        const result = await lstat(targetPath, opts as never);
        if (!swappedSub && String(targetPath) === realSwapSub) {
          swappedSub = true;
          renameSync(swapSub, swapSubBackup);
          expect(createSymlinkOrSkip(outside, swapSub, "dir")).toBe(true);
        }
        return result;
      }) as typeof lstat,
      stat,
      open: (async (targetPath: Parameters<typeof open>[0], flags?: Parameters<typeof open>[1]) => {
        const handle = await open(targetPath, flags);
        if (swappedSub && !restoredSub) {
          restoredSub = true;
          rmSync(swapSub, { recursive: true, force: true });
          renameSync(swapSubBackup, swapSub);
        }
        return handle;
      }) as typeof open,
      opendir,
      realpath,
      readdir,
      readlink,
      platform: process.platform,
    };
    try {
      await expect(
        readWorkspaceFile({
          workspaceRoot: root,
          path: "swap-sub/note.txt",
          fsOps: swapAndRestoreFsOps,
        }),
      ).rejects.toSatisfy((error: unknown) => {
        const reason = workspaceFilesErrorReasonOf(error);
        return reason === "OUTSIDE_WORKSPACE" || reason === "CONCURRENT_CHANGE";
      });
    } finally {
      if (swappedSub && !restoredSub) {
        rmSync(swapSub, { recursive: true, force: true });
        renameSync(swapSubBackup, swapSub);
      }
    }

    // Bounded opendir scan cap stops scanning oversized directories early and marks truncated: true
    const scanDir = path.join(root, "many-files");
    mkdirSync(scanDir);
    for (let index = 0; index < 12; index++) {
      writeFileSync(path.join(scanDir, `f-${String(index).padStart(2, "0")}.txt`), "x", "utf8");
    }
    let readCalls = 0;
    const countingFsOps: WorkspaceFilesFsOps = {
      lstat,
      stat,
      open,
      opendir: (async (targetPath: Parameters<typeof opendir>[0]) => {
        const dir = await opendir(targetPath);
        return {
          read: async () => {
            readCalls += 1;
            return dir.read();
          },
          close: () => dir.close(),
        } as unknown as Awaited<ReturnType<typeof opendir>>;
      }) as typeof opendir,
      realpath,
      readdir,
      readlink,
      platform: process.platform,
    };
    const cappedList = await listWorkspaceDirectory({
      workspaceRoot: root,
      path: "many-files",
      limit: 3,
      maxScanEntries: 5,
      fsOps: countingFsOps,
    });
    expect(cappedList.entries).toHaveLength(3);
    expect(cappedList.truncated).toBe(true);
    expect(readCalls).toBeLessThanOrEqual(6);
  });

  it("enforces scope authorization across multi-worktree members, room switches, revocation, empty workspaces, and remote rejection", async () => {
    const mainDir = makeTempDir("codexhost-ws-main-");
    const wtADir = makeTempDir("codexhost-ws-wta-");
    const wtBDir = makeTempDir("codexhost-ws-wtb-");
    const emptyDir = makeTempDir("codexhost-ws-empty-");
    const room2Dir = makeTempDir("codexhost-ws-room2-");

    writeFileSync(path.join(mainDir, "main.txt"), "from-main", "utf8");
    writeFileSync(path.join(wtADir, "wta.txt"), "from-wt-a", "utf8");
    writeFileSync(path.join(wtBDir, "wtb.txt"), "from-wt-b", "utf8");
    writeFileSync(path.join(room2Dir, "room2.txt"), "from-room2", "utf8");

    const memberA = groupMember("wta", {
      memberId: "22222222-2222-4222-8222-222222222221",
      threadId: "thread-wta" as never,
      displayName: "WTA",
      cwd: wtADir,
    });
    const memberB = groupMember("wtb", {
      memberId: "22222222-2222-4222-8222-222222222222",
      threadId: "thread-wtb" as never,
      displayName: "WTB",
      cwd: wtBDir,
    });
    const remoteMember = groupMember("remote", {
      memberId: "22222222-2222-4222-8222-222222222223",
      threadId: "thread-remote" as never,
      displayName: "Remote",
      hostId: "remote-peer:peer-1",
      cwd: wtADir,
    });

    const room1 = groupRoom([memberA, memberB, remoteMember], {
      roomId: "11111111-1111-4111-8111-111111111111",
      defaultCwd: mainDir,
    });
    const room2 = groupRoom([], {
      roomId: "11111111-1111-4111-8111-111111111112",
      defaultCwd: room2Dir,
    });
    const emptyRoom = groupRoom([], {
      roomId: "11111111-1111-4111-8111-111111111113",
      defaultCwd: emptyDir,
    });
    const missingRootRoom = groupRoom([], {
      roomId: "11111111-1111-4111-8111-111111111114",
      defaultCwd: "projectless",
    });
    const remoteRoom = groupRoom([], {
      roomId: "11111111-1111-4111-8111-111111111115",
      defaultCwd: mainDir,
      remote: { hostId: "remote-peer:peer-1", displayName: "Peer 1" },
    });

    const threads = new Map<string, WorkspaceThreadScopeResolution>([
      ["thread-local-1", { kind: "local", cwd: mainDir }],
      ["thread-empty-cwd", { kind: "local", cwd: "" }],
      ["thread-remote-1", { kind: "remote" }],
    ]);

    const { rooms, rpc } = createRpcFixture({
      rooms: [room1, room2, emptyRoom, missingRootRoom, remoteRoom],
      threads,
    });

    // Multi-worktree isolation inside room1
    expect(
      (
        (await rpc(WORKSPACE_FILES_READ_METHOD, {
          scope: { kind: "groupRoom", roomId: room1.roomId },
          path: "main.txt",
        })) as { result: Record<string, unknown> }
      ).result.text,
    ).toBe("from-main");
    expect(
      (
        (await rpc(WORKSPACE_FILES_READ_METHOD, {
          scope: { kind: "groupRoom", roomId: room1.roomId, memberId: memberA.memberId },
          path: "wta.txt",
        })) as { result: Record<string, unknown> }
      ).result.text,
    ).toBe("from-wt-a");
    expect(
      (
        (await rpc(WORKSPACE_FILES_READ_METHOD, {
          scope: { kind: "groupRoom", roomId: room1.roomId, memberId: memberB.memberId },
          path: "wtb.txt",
        })) as { result: Record<string, unknown> }
      ).result.text,
    ).toBe("from-wt-b");
    expect(
      workspaceFilesErrorReasonOf(
        await rpc(WORKSPACE_FILES_READ_METHOD, {
          scope: { kind: "groupRoom", roomId: room1.roomId, memberId: memberA.memberId },
          path: "wtb.txt",
        }),
      ),
    ).toBe("NOT_FOUND");

    // Room switching isolation
    expect(
      workspaceFilesErrorReasonOf(
        await rpc(WORKSPACE_FILES_READ_METHOD, {
          scope: { kind: "groupRoom", roomId: room2.roomId },
          path: "main.txt",
        }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      (
        (await rpc(WORKSPACE_FILES_READ_METHOD, {
          scope: { kind: "groupRoom", roomId: room2.roomId },
          path: "room2.txt",
        })) as { result: Record<string, unknown> }
      ).result.text,
    ).toBe("from-room2");

    // Empty directory workspace vs unallocated projectless workspace
    expect(
      (
        (await rpc(WORKSPACE_FILES_LIST_METHOD, {
          scope: { kind: "groupRoom", roomId: emptyRoom.roomId },
        })) as { result: Record<string, unknown> }
      ).result,
    ).toEqual({
      contractVersion: 1,
      path: "",
      entries: [],
      truncated: false,
    });
    expect(
      workspaceFilesErrorReasonOf(
        await rpc(WORKSPACE_FILES_LIST_METHOD, {
          scope: { kind: "groupRoom", roomId: missingRootRoom.roomId },
        }),
      ),
    ).toBe("WORKSPACE_UNAVAILABLE");

    // Remote rooms, remote members, and remote threads are rejected as UNSUPPORTED
    expect(
      workspaceFilesErrorReasonOf(
        await rpc(WORKSPACE_FILES_LIST_METHOD, {
          scope: { kind: "groupRoom", roomId: remoteRoom.roomId },
        }),
      ),
    ).toBe("UNSUPPORTED");
    expect(
      workspaceFilesErrorReasonOf(
        await rpc(WORKSPACE_FILES_LIST_METHOD, {
          scope: { kind: "groupRoom", roomId: "remote:peer1_room_abcdef01" },
        }),
      ),
    ).toBe("UNSUPPORTED");
    expect(
      workspaceFilesErrorReasonOf(
        await rpc(WORKSPACE_FILES_LIST_METHOD, {
          scope: { kind: "groupRoom", roomId: room1.roomId, memberId: remoteMember.memberId },
        }),
      ),
    ).toBe("UNSUPPORTED");
    expect(
      workspaceFilesErrorReasonOf(
        await rpc(WORKSPACE_FILES_LIST_METHOD, {
          scope: { kind: "thread", threadId: "remote-peer:peer-1:thread-1" },
        }),
      ),
    ).toBe("UNSUPPORTED");
    expect(
      workspaceFilesErrorReasonOf(
        await rpc(WORKSPACE_FILES_LIST_METHOD, {
          scope: { kind: "thread", threadId: "thread-remote-1" },
        }),
      ),
    ).toBe("UNSUPPORTED");

    // Local thread scope and empty thread cwd
    expect(
      (
        (await rpc(WORKSPACE_FILES_READ_METHOD, {
          scope: { kind: "thread", threadId: "thread-local-1" },
          path: "main.txt",
        })) as { result: Record<string, unknown> }
      ).result.text,
    ).toBe("from-main");
    expect(
      workspaceFilesErrorReasonOf(
        await rpc(WORKSPACE_FILES_LIST_METHOD, {
          scope: { kind: "thread", threadId: "thread-empty-cwd" },
        }),
      ),
    ).toBe("WORKSPACE_UNAVAILABLE");

    // Revocation: removing memberA immediately revokes access to wtA
    const existingRoom1 = rooms.get(room1.roomId);
    const firstMember = existingRoom1?.members[0];
    if (!existingRoom1 || !firstMember) throw new Error("Expected room1 and memberA in fixture");
    const updatedRoom1 = structuredClone(existingRoom1);
    updatedRoom1.members[0] = { ...firstMember, status: "removed" };
    rooms.set(room1.roomId, updatedRoom1);
    expect(
      workspaceFilesErrorReasonOf(
        await rpc(WORKSPACE_FILES_READ_METHOD, {
          scope: { kind: "groupRoom", roomId: room1.roomId, memberId: memberA.memberId },
          path: "wta.txt",
        }),
      ),
    ).toBe("SCOPE_NOT_FOUND");

    // Revocation: deleting room1 immediately revokes access
    rooms.delete(room1.roomId);
    expect(
      workspaceFilesErrorReasonOf(
        await rpc(WORKSPACE_FILES_LIST_METHOD, {
          scope: { kind: "groupRoom", roomId: room1.roomId },
        }),
      ),
    ).toBe("SCOPE_NOT_FOUND");

    // Revocation: deleting thread immediately revokes access
    threads.delete("thread-local-1");
    expect(
      workspaceFilesErrorReasonOf(
        await rpc(WORKSPACE_FILES_LIST_METHOD, {
          scope: { kind: "thread", threadId: "thread-local-1" },
        }),
      ),
    ).toBe("SCOPE_NOT_FOUND");
  });

  it("wires externalOnly allowlist, shared-Host proxy routing, and explicit -32601 on legacy Hosts", async () => {
    for (const method of WORKSPACE_FILES_RPC_METHODS) {
      expect(isExternalOnlyDesktopMethod(method)).toBe(true);
    }
    expect(isExternalOnlyDesktopMethod("codexhost/workspace/files/write")).toBe(false);

    // Legacy DesktopControlRequests without handleWorkspaceFilesRequest returns explicit -32601
    const written: JsonObject[] = [];
    const control = new DesktopControlRequests({
      writeJson: async (value) => {
        written.push(value as JsonObject);
      },
      dispatchReply: (_req, run) => {
        void run();
      },
    } as never);
    const handled = await control.handle({
      jsonrpc: "2.0",
      id: 99,
      method: WORKSPACE_FILES_LIST_METHOD,
      params: { scope: { kind: "thread", threadId: "t-1" } },
    });
    expect(handled).toBe(true);
    await Promise.resolve();
    expect(written[0]).toMatchObject({
      id: 99,
      error: { code: -32601 },
    });
    expect(isUnsupportedWorkspaceFilesRpcError(written[0])).toBe(true);

    // Shared-Host proxy forwards groupRoom and shared external threads, but serves native threads locally
    const nativeDir = makeTempDir("codexhost-ws-native-");
    writeFileSync(path.join(nativeDir, "native.txt"), "native-ok", "utf8");
    const proxyRequest = vi
      .fn()
      .mockResolvedValueOnce({
        error: { code: -32601, message: "Method is unavailable on the shared Thread service" },
      })
      .mockResolvedValueOnce({
        result: { contractVersion: 1, path: "", entries: [], truncated: false },
      });
    const proxy = {
      ownership: vi.fn(
        async (ids: string[]) =>
          new Map(ids.filter((id) => id === "shared-ext-1").map((id) => [id, "pi"])),
      ),
      request: proxyRequest,
    } as unknown as SharedThreadBridge;

    const replies: JsonObject[] = [];
    const dispatch = (request: JsonRpcRequest) =>
      dispatchAppServerWorkspaceFilesRequest(request, {
        proxy,
        requestParams: (req) => (req.params as JsonObject) ?? {},
        externalOnly: false,
        getGroupRoom: async () => null,
        locateExternalThread: async () => ({ kind: "official" }),
        readLocalNativeThread: async (id) =>
          id === "native-1" ? { id: "native-1", cwd: nativeDir } : null,
        writeJson: async (value) => {
          replies.push(value);
        },
      });

    // Group room forwards to older shared Host -> surfaces -32601 clearly
    await dispatch({
      jsonrpc: "2.0",
      id: 1,
      method: WORKSPACE_FILES_LIST_METHOD,
      params: { scope: { kind: "groupRoom", roomId: "11111111-1111-4111-8111-111111111111" } },
    });
    expect(isUnsupportedWorkspaceFilesRpcError(replies[0])).toBe(true);

    // Shared external thread forwards to proxy
    await dispatch({
      jsonrpc: "2.0",
      id: 2,
      method: WORKSPACE_FILES_LIST_METHOD,
      params: { scope: { kind: "thread", threadId: "shared-ext-1" } },
    });
    expect(replies[1]).toMatchObject({
      id: 2,
      result: { contractVersion: 1, path: "", entries: [], truncated: false },
    });

    // Native Codex thread stays local and reads local nativeDir
    await dispatch({
      jsonrpc: "2.0",
      id: 3,
      method: WORKSPACE_FILES_READ_METHOD,
      params: { scope: { kind: "thread", threadId: "native-1" }, path: "native.txt" },
    });
    expect(replies[2]).toMatchObject({
      id: 3,
      result: { kind: "text", path: "native.txt", text: "native-ok" },
    });
    expect(proxyRequest).toHaveBeenCalledTimes(2);

    // externalOnly shared-Host server serves groupRoom locally without touching native Codex
    const readLocalNativeThread = vi.fn(async () => null);
    const sharedRoom = groupRoom([], {
      roomId: "11111111-1111-4111-8111-111111111119",
      defaultCwd: nativeDir,
    });
    const externalOnlyReplies: JsonObject[] = [];
    await dispatchAppServerWorkspaceFilesRequest(
      {
        jsonrpc: "2.0",
        id: 4,
        method: WORKSPACE_FILES_READ_METHOD,
        params: { scope: { kind: "groupRoom", roomId: sharedRoom.roomId }, path: "native.txt" },
      },
      {
        proxy: undefined,
        requestParams: (req) => (req.params as JsonObject) ?? {},
        externalOnly: true,
        getGroupRoom: async (id) => (id === sharedRoom.roomId ? sharedRoom : null),
        locateExternalThread: async () => ({ kind: "official" }),
        readLocalNativeThread,
        writeJson: async (value) => {
          externalOnlyReplies.push(value);
        },
      },
    );
    expect(externalOnlyReplies[0]).toMatchObject({
      id: 4,
      result: { kind: "text", path: "native.txt", text: "native-ok" },
    });
    expect(readLocalNativeThread).not.toHaveBeenCalled();
  });
});
