import assert from "node:assert/strict";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { test } from "node:test";
import type { BigIntStats, Stats } from "node:fs";
import type { OfficeToPdfResult } from "../src/dsh-web-services.ts";
import { listConfinedWorkspaceDirectory } from "../src/peer-confined-fs.ts";
import {
  MAX_PEER_SEARCH_QUERY_LENGTH,
  PEER_WORKSPACE_FILES_HEADER,
  servePeerWorkspaceFiles,
  validatePeerWorkspacePath,
  type PeerWorkspaceFilesDeps,
  type PeerWorkspaceFsOps,
} from "../src/peer-workspace-files-http.ts";
import { WorkspaceFileSearchCache } from "../src/workspace-file-search.ts";

async function withServer(
  deps: PeerWorkspaceFilesDeps,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((request, response) => {
    const pathname = (request.url ?? "/").split("?")[0] ?? "/";
    if (pathname === "/api/peer/v1/workspace-files/rpc") {
      void servePeerWorkspaceFiles(request, response, "rpc", deps);
      return;
    }
    if (pathname === "/api/peer/v1/workspace-files/download") {
      void servePeerWorkspaceFiles(request, response, "download", deps);
      return;
    }
    if (pathname === "/api/peer/v1/workspace-files/search") {
      void servePeerWorkspaceFiles(request, response, "search", deps);
      return;
    }
    response.writeHead(404).end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test("Peer workspace-files RPC serves confined read, stat, list, baseFile readBytes multipart, Office convert, and download", async () => {
  const outer = await mkdtemp(join(tmpdir(), "codexhost-peer-ws-files-"));
  const workspace = join(outer, "workspace");
  const outsideFile = join(outer, "secret.txt");
  const fakePdf = Buffer.from("%PDF-1.4\nconfined-office\n%%EOF\n");
  let officeInputBytes: Buffer | undefined;

  try {
    await mkdir(join(workspace, "docs", "assets"), { recursive: true });
    await writeFile(join(workspace, "README.md"), "hello\nworld\n");
    await writeFile(
      join(workspace, "docs", "page.html"),
      "<html><img src='assets/logo.bin'></html>",
    );
    const binaryBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
    await writeFile(join(workspace, "docs", "assets", "logo.bin"), binaryBytes);
    await writeFile(join(workspace, "报告.docx"), Buffer.from("PK\x03\x04fake-docx"));
    await writeFile(outsideFile, "top-secret");

    await withServer(
      {
        resolveWorkspaceRoot: (threadId) => (threadId === "thread-1" ? workspace : undefined),
        dsh: {
          async convertOffice(request, signal) {
            const read = await request.source.read(signal, 10 * 1024 * 1024);
            officeInputBytes = Buffer.from(read.bytes);
            return {
              pdf: fakePdf,
              missingFonts: ["PingFang SC"],
              cacheKey: "k1" as OfficeToPdfResult["cacheKey"],
              generation: "peer-gen-1" as OfficeToPdfResult["generation"],
            };
          },
        },
      },
      async (baseUrl) => {
        const rpcCall = (rpcId: string, method: string, args: Record<string, unknown>) =>
          fetch(`${baseUrl}/api/peer/v1/workspace-files/rpc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "client-request",
              rpcId,
              method,
              payload: { args },
            }),
          });

        // 1. workspaceFiles/read
        const readRes = await rpcCall("rpc-read-1", "workspaceFiles/read", {
          workspaceFileScopeId: "thread-1",
          path: "README.md",
          range: {},
        });
        assert.equal(readRes.status, 200);
        assert.equal(readRes.headers.get(PEER_WORKSPACE_FILES_HEADER), "1");
        const readJson = (await readRes.json()) as {
          type: string;
          rpcId: string;
          result: { ok: boolean; value?: { text: string; lines: number; eof: boolean } };
        };
        assert.equal(readJson.rpcId, "rpc-read-1");
        assert.equal(readJson.result.ok, true);
        assert.equal(readJson.result.value?.text, "hello\nworld");
        assert.equal(readJson.result.value?.lines, 2);
        assert.equal(readJson.result.value?.eof, true);

        // 2. workspaceFiles/stat
        const statRes = await rpcCall("rpc-stat-1", "workspaceFiles/stat", {
          workspaceFileScopeId: "thread-1",
          path: "README.md",
        });
        const statJson = (await statRes.json()) as {
          rpcId: string;
          result: { ok: boolean; value?: { bytes: number; version: string } };
        };
        assert.equal(statJson.rpcId, "rpc-stat-1");
        assert.equal(statJson.result.ok, true);
        assert.equal(statJson.result.value?.bytes, 12);
        assert.ok(statJson.result.value?.version);

        // 3. workspaceFiles/list
        const listRes = await rpcCall("rpc-list-1", "workspaceFiles/list", {
          workspaceFileScopeId: "thread-1",
          path: ".",
        });
        const listJson = (await listRes.json()) as {
          rpcId: string;
          result: { ok: boolean; value?: { entries: Array<{ name: string; type: string }> } };
        };
        assert.equal(listJson.result.ok, true);
        assert.ok(listJson.result.value?.entries.some((e) => e.name === "README.md"));
        assert.ok(
          listJson.result.value?.entries.some((e) => e.name === "docs" && e.type === "directory"),
        );

        // 4. workspaceFiles/readBytes returns real multipart/form-data with binary bytes + metadata rpcId
        const bytesRes = await rpcCall("rpc-bytes-1", "workspaceFiles/readBytes", {
          workspaceFileScopeId: "thread-1",
          path: "assets/logo.bin",
          options: { baseFile: "docs/page.html" },
        });
        assert.equal(bytesRes.status, 200);
        assert.match(bytesRes.headers.get("content-type") ?? "", /^multipart\/form-data;/u);
        const form = await bytesRes.formData();
        const metadata = JSON.parse(String(form.get("metadata"))) as {
          type: string;
          rpcId: string;
          result: { ok: boolean; value: Record<string, unknown> };
          attachments: Array<{ path: string[]; codec: string; part: string }>;
        };
        assert.equal(metadata.type, "server-response");
        assert.equal(metadata.rpcId, "rpc-bytes-1");
        assert.equal(metadata.result.ok, true);
        assert.equal(Object.hasOwn(metadata.result.value, "data"), true);
        assert.equal(metadata.result.value.data, null);
        const attachment = metadata.attachments[0];
        assert.ok(attachment);
        assert.deepEqual(attachment.path, ["data"]);
        assert.equal(attachment.codec, "bytes");
        const part = form.get(attachment.part);
        assert.ok(part instanceof Blob);
        assert.deepEqual(Buffer.from(await part.arrayBuffer()), binaryBytes);

        // 5. officeToPdf/render reads bytes via confined fd reader and returns multipart PDF
        const officeRes = await rpcCall("rpc-office-1", "officeToPdf/render", {
          workspaceFileScopeId: "thread-1",
          path: "报告.docx",
          priority: "foreground",
        });
        assert.equal(officeRes.status, 200);
        assert.match(officeRes.headers.get("content-type") ?? "", /^multipart\/form-data;/u);
        const officeForm = await officeRes.formData();
        const officeMeta = JSON.parse(String(officeForm.get("metadata"))) as {
          rpcId: string;
          result: {
            ok: boolean;
            value: { data: unknown; generation: string; missingFonts: string[] };
          };
          attachments: Array<{ path: string[]; codec: string; part: string }>;
        };
        assert.equal(officeMeta.rpcId, "rpc-office-1");
        assert.equal(officeMeta.result.ok, true);
        assert.equal(Object.hasOwn(officeMeta.result.value, "data"), true);
        assert.equal(officeMeta.result.value.data, null);
        assert.equal(officeMeta.result.value.generation, "peer-gen-1");
        assert.deepEqual(officeMeta.result.value.missingFonts, ["PingFang SC"]);
        assert.deepEqual(officeInputBytes, Buffer.from("PK\x03\x04fake-docx"));
        const pdfAttachment = officeMeta.attachments[0];
        assert.ok(pdfAttachment);
        assert.deepEqual(pdfAttachment.path, ["data"]);
        assert.equal(pdfAttachment.codec, "bytes");
        const pdfPart = officeForm.get(pdfAttachment.part);
        assert.ok(pdfPart instanceof Blob);
        assert.deepEqual(Buffer.from(await pdfPart.arrayBuffer()), fakePdf);

        // 6. Rejects non-allowlisted / write methods
        for (const blocked of ["terminal/shells", "workspaceFiles/changes", "session/prompt"]) {
          const blockedRes = await rpcCall("rpc-blocked", blocked, {
            workspaceFileScopeId: "thread-1",
            path: "README.md",
          });
          const blockedJson = (await blockedRes.json()) as {
            rpcId: string;
            result: { ok: boolean; error?: { code: string } };
          };
          assert.equal(blockedJson.rpcId, "rpc-blocked");
          assert.equal(blockedJson.result.ok, false);
          assert.equal(blockedJson.result.error?.code, "gateway/bad-request");
        }

        // 7. Rejects unknown threadId
        const unknownRes = await rpcCall("rpc-unknown", "workspaceFiles/stat", {
          workspaceFileScopeId: "unknown-thread",
          path: "README.md",
        });
        const unknownJson = (await unknownRes.json()) as {
          result: { ok: boolean; error?: { code: string } };
        };
        assert.equal(unknownJson.result.ok, false);
        assert.equal(unknownJson.result.error?.code, "gateway/lookup-not-found");

        // 8. Allows regular files and directories outside workspaceRoot, while rejecting UNC paths
        for (const args of [
          { workspaceFileScopeId: "thread-1", path: outsideFile },
          { workspaceFileScopeId: "thread-1", path: "../secret.txt" },
        ]) {
          const res = await rpcCall("rpc-outside-file", "workspaceFiles/read", {
            ...args,
            range: {},
          });
          const json = (await res.json()) as {
            result: { ok: boolean; value?: { text: string } };
          };
          assert.equal(json.result.ok, true);
          assert.equal(json.result.value?.text, "top-secret");
        }

        const outsideList = await rpcCall("rpc-outside-list", "workspaceFiles/list", {
          workspaceFileScopeId: "thread-1",
          path: "..",
        });
        const outsideListJson = (await outsideList.json()) as {
          result: {
            ok: boolean;
            value?: { path: string; entries: Array<{ name: string; type: string }> };
          };
        };
        assert.equal(outsideListJson.result.ok, true);
        assert.equal(
          outsideListJson.result.value?.path,
          process.platform === "win32"
            ? (await realpath(outer)).replaceAll("\\", "/")
            : await realpath(outer),
        );
        assert.ok(
          outsideListJson.result.value?.entries.some(
            (entry) => entry.name === "secret.txt" && entry.type === "file",
          ),
        );

        for (const args of [
          { workspaceFileScopeId: "thread-1", path: "\\\\server\\share\\file.txt" },
          { workspaceFileScopeId: "thread-1", path: "//server/share/file.txt" },
        ]) {
          const res = await rpcCall("rpc-unc", "workspaceFiles/stat", args);
          const json = (await res.json()) as { result: { ok: boolean; error?: { code: string } } };
          assert.equal(json.result.ok, false);
          assert.equal(json.result.error?.code, "gateway/bad-request");
        }

        // 9. Allows baseFile outside workspaceRoot & relative reads from it (e.g. artifact HTML assets)
        const baseOutsideRead = await rpcCall("rpc-base-outside", "workspaceFiles/readBytes", {
          workspaceFileScopeId: "thread-1",
          path: "../../secret.txt",
          options: { baseFile: "docs/page.html" },
        });
        assert.equal(baseOutsideRead.status, 200);
        const baseOutsideForm = await baseOutsideRead.formData();
        const baseOutsideBlob = baseOutsideForm.get("bytes-0");
        assert.ok(baseOutsideBlob instanceof Blob);
        assert.equal(await baseOutsideBlob.text(), "top-secret");

        const outsideBaseFile = await rpcCall("rpc-outside-base", "workspaceFiles/readBytes", {
          workspaceFileScopeId: "thread-1",
          path: "secret.txt",
          options: { baseFile: outsideFile },
        });
        assert.equal(outsideBaseFile.status, 200);
        const outsideBaseForm = await outsideBaseFile.formData();
        const outsideBaseBlob = outsideBaseForm.get("bytes-0");
        assert.ok(outsideBaseBlob instanceof Blob);
        assert.equal(await outsideBaseBlob.text(), "top-secret");

        // 10. Rejects control characters / NUL
        const nulRes = await rpcCall("rpc-nul", "workspaceFiles/stat", {
          workspaceFileScopeId: "thread-1",
          path: "README.md\0.txt",
        });
        assert.equal(
          ((await nulRes.json()) as { result: { error?: { code: string } } }).result.error?.code,
          "gateway/bad-request",
        );

        // 11. Download GET & HEAD with UTF-8 filename + allows regular files outside workspace
        const dlQuery = new URLSearchParams({ threadId: "thread-1", path: "报告.docx" });
        const headRes = await fetch(
          `${baseUrl}/api/peer/v1/workspace-files/download?${dlQuery.toString()}`,
          { method: "HEAD" },
        );
        assert.equal(headRes.status, 200);
        assert.equal(headRes.headers.get(PEER_WORKSPACE_FILES_HEADER), "1");
        assert.equal(headRes.headers.get("content-length"), "13");
        assert.equal((await headRes.arrayBuffer()).byteLength, 0);

        const getRes = await fetch(
          `${baseUrl}/api/peer/v1/workspace-files/download?${dlQuery.toString()}`,
        );
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get("content-type"), "application/octet-stream");
        assert.ok(
          (getRes.headers.get("content-disposition") ?? "").includes(
            encodeURIComponent("报告.docx"),
          ),
        );
        assert.deepEqual(
          Buffer.from(await getRes.arrayBuffer()),
          Buffer.from("PK\x03\x04fake-docx"),
        );

        const outsideDl = await fetch(
          `${baseUrl}/api/peer/v1/workspace-files/download?${new URLSearchParams({ threadId: "thread-1", path: "../secret.txt" })}`,
        );
        assert.equal(outsideDl.status, 200);
        assert.equal(await outsideDl.text(), "top-secret");
      },
    );
  } finally {
    await rm(outer, { recursive: true, force: true });
  }
});

test(
  "directory replaced by a regular file between validation and list returns not-directory",
  { skip: process.platform === "win32" },
  async () => {
    const outer = await mkdtemp(join(tmpdir(), "codexhost-peer-swap-"));
    const workspace = join(outer, "workspace");
    const subDir = join(workspace, "sub");
    const backupDir = join(outer, "sub-backup");
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, "doc.docx"), "safe-inside-content");

    let swapped = false;
    const fsOps: PeerWorkspaceFsOps = {
      lstat,
      stat,
      open,
      realpath,
      readdir,
      platform: process.platform,
      async beforeOpen() {
        if (!swapped) {
          await rename(subDir, backupDir);
          await writeFile(subDir, "now-a-regular-file");
          swapped = true;
        }
      },
    };

    try {
      await withServer(
        {
          resolveWorkspaceRoot: () => workspace,
          fsOps,
        },
        async (baseUrl) => {
          const listRes = await fetch(`${baseUrl}/api/peer/v1/workspace-files/rpc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "client-request",
              rpcId: "swap-list",
              method: "workspaceFiles/list",
              payload: { args: { workspaceFileScopeId: "thread-1", path: "sub" } },
            }),
          });
          const listJson = (await listRes.json()) as {
            result: { ok: boolean; error?: { code: string } };
          };
          assert.equal(listJson.result.ok, false);
          assert.equal(listJson.result.error?.code, "workspace-file/not-directory");
        },
      );
    } finally {
      await rm(outer, { recursive: true, force: true });
    }
  },
);

test("Peer early abort cancels resolveWorkspaceRoot before starting Office conversion and aborts active convertOffice", async () => {
  const outer = await mkdtemp(join(tmpdir(), "codexhost-peer-abort-"));
  const workspace = join(outer, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "slides.pptx"), "pptx-bytes");

  let resolveStarted!: () => void;
  const resolveStartedPromise = new Promise<void>((r) => {
    resolveStarted = r;
  });
  let resolveSignalAborted = false;
  let releaseResolve!: () => void;
  let officeStarted = 0;

  try {
    // Case 1: client disconnects while resolveWorkspaceRoot is pending -> Office conversion never starts
    await withServer(
      {
        async resolveWorkspaceRoot(_threadId, signal) {
          resolveStarted();
          signal?.addEventListener(
            "abort",
            () => {
              resolveSignalAborted = true;
              releaseResolve();
            },
            { once: true },
          );
          await new Promise<void>((r) => {
            releaseResolve = r;
          });
          return workspace;
        },
        dsh: {
          async convertOffice() {
            officeStarted += 1;
            throw new Error("must not start after client disconnect");
          },
        },
      },
      async (baseUrl) => {
        const clientAbort = new AbortController();
        const reqPromise = fetch(`${baseUrl}/api/peer/v1/workspace-files/rpc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: clientAbort.signal,
          body: JSON.stringify({
            type: "client-request",
            rpcId: "abort-before-office",
            method: "officeToPdf/render",
            payload: {
              args: { workspaceFileScopeId: "t1", path: "slides.pptx", priority: "foreground" },
            },
          }),
        }).catch(() => undefined);

        await resolveStartedPromise;
        clientAbort.abort();
        await reqPromise;
        for (let i = 0; i < 30 && !resolveSignalAborted; i += 1) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(resolveSignalAborted, true, "resolveWorkspaceRoot signal must abort early");
        assert.equal(officeStarted, 0, "Office conversion must never start after early abort");
      },
    );

    // Case 2: client disconnects during active convertOffice -> convertOffice signal aborts
    let convertStarted!: () => void;
    const convertStartedPromise = new Promise<void>((r) => {
      convertStarted = r;
    });
    let convertSignalAborted = false;
    await withServer(
      {
        resolveWorkspaceRoot: () => workspace,
        dsh: {
          async convertOffice(_request, signal) {
            convertStarted();
            await new Promise<void>((resolve) => {
              if (signal.aborted) {
                convertSignalAborted = true;
                resolve();
                return;
              }
              signal.addEventListener(
                "abort",
                () => {
                  convertSignalAborted = true;
                  resolve();
                },
                { once: true },
              );
            });
            throw new Error("aborted");
          },
        },
      },
      async (baseUrl) => {
        const clientAbort = new AbortController();
        const reqPromise = fetch(`${baseUrl}/api/peer/v1/workspace-files/rpc`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: clientAbort.signal,
          body: JSON.stringify({
            type: "client-request",
            rpcId: "abort-during-office",
            method: "officeToPdf/render",
            payload: {
              args: { workspaceFileScopeId: "t1", path: "slides.pptx", priority: "foreground" },
            },
          }),
        }).catch(() => undefined);

        await convertStartedPromise;
        clientAbort.abort();
        await reqPromise;
        for (let i = 0; i < 30 && !convertSignalAborted; i += 1) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(convertSignalAborted, true, "convertOffice signal must abort on disconnect");
      },
    );
  } finally {
    await rm(outer, { recursive: true, force: true });
  }
});

test(
  "Peer workspace-files resolves symlinks to regular files and outside directories while rejecting broken links",
  { skip: process.platform === "win32" },
  async () => {
    const outer = await mkdtemp(join(tmpdir(), "codexhost-peer-symlink-"));
    const workspace = join(outer, "workspace");
    const outsideDir = join(outer, "outside");
    let officeCalled = 0;
    try {
      await mkdir(workspace, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await writeFile(join(outsideDir, "leak.docx"), "secret-docx");
      await writeFile(join(workspace, "real.txt"), "safe");
      await symlink(join(outsideDir, "leak.docx"), join(workspace, "file-escape.docx"));
      await symlink(outsideDir, join(workspace, "dir-escape"));
      await symlink(join(workspace, "real.txt"), join(workspace, "internal-link.txt"));
      await symlink(join(outsideDir, "missing.txt"), join(workspace, "broken-link.txt"));

      await withServer(
        {
          resolveWorkspaceRoot: (id) => (id === "thread-1" ? workspace : undefined),
          dsh: {
            async convertOffice(request, signal) {
              officeCalled += 1;
              await request.source.read(signal, 1024);
              return {
                pdf: Buffer.from("%PDF-1.4\nsymlink"),
                missingFonts: [],
                generation: "gen-symlink",
              };
            },
          },
        },
        async (baseUrl) => {
          // Symlinks resolving to regular files succeed for stat, read, download, and Office conversion
          for (const target of ["file-escape.docx", "internal-link.txt"] as const) {
            const res = await fetch(`${baseUrl}/api/peer/v1/workspace-files/rpc`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                type: "client-request",
                rpcId: "sym-file",
                method: "workspaceFiles/stat",
                payload: {
                  args: {
                    workspaceFileScopeId: "thread-1",
                    path: target,
                  },
                },
              }),
            });
            const json = (await res.json()) as { result: { ok: boolean } };
            assert.equal(json.result.ok, true);
          }

          const officeRes = await fetch(`${baseUrl}/api/peer/v1/workspace-files/rpc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "client-request",
              rpcId: "sym-office",
              method: "officeToPdf/render",
              payload: {
                args: {
                  workspaceFileScopeId: "thread-1",
                  path: "file-escape.docx",
                  priority: "foreground",
                },
              },
            }),
          });
          assert.equal(officeRes.status, 200);
          assert.equal(officeCalled, 1);
          assert.match(officeRes.headers.get("content-type") ?? "", /^multipart\/form-data;/u);
          const officeForm = await officeRes.formData();
          const officeMeta = JSON.parse(String(officeForm.get("metadata"))) as {
            result: { ok: boolean; value?: { generation: string } };
            attachments: Array<{ path: string[]; codec: string; part: string }>;
          };
          assert.equal(officeMeta.result.ok, true);
          assert.equal(officeMeta.result.value?.generation, "gen-symlink");
          const officePart = officeMeta.attachments[0];
          assert.ok(officePart);
          assert.deepEqual(officePart.path, ["data"]);
          assert.equal(officePart.codec, "bytes");
          const officePdf = officeForm.get(officePart.part);
          assert.ok(officePdf instanceof Blob);
          assert.equal(await officePdf.text(), "%PDF-1.4\nsymlink");

          // Listing workspace root reports symlinked entries by resolved target type
          const rootList = await fetch(`${baseUrl}/api/peer/v1/workspace-files/rpc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "client-request",
              rpcId: "sym-root",
              method: "workspaceFiles/list",
              payload: { args: { workspaceFileScopeId: "thread-1", path: "." } },
            }),
          });
          const rootListJson = (await rootList.json()) as {
            result: { ok: boolean; value?: { entries: Array<{ name: string; type: string }> } };
          };
          assert.equal(rootListJson.result.ok, true);
          const byName = new Map(
            (rootListJson.result.value?.entries ?? []).map((e) => [e.name, e.type]),
          );
          assert.equal(byName.get("file-escape.docx"), "file");
          assert.equal(byName.get("dir-escape"), "directory");
          assert.equal(byName.get("broken-link.txt"), "other");

          // Listing a symlinked directory pointing outside workspace succeeds with canonical absolute path
          const escapedList = await fetch(`${baseUrl}/api/peer/v1/workspace-files/rpc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "client-request",
              rpcId: "sym-dir",
              method: "workspaceFiles/list",
              payload: { args: { workspaceFileScopeId: "thread-1", path: "dir-escape" } },
            }),
          });
          const escapedListJson = (await escapedList.json()) as {
            result: {
              ok: boolean;
              value?: { path: string; entries: Array<{ name: string; type: string }> };
            };
          };
          assert.equal(escapedListJson.result.ok, true);
          assert.equal(escapedListJson.result.value?.path, await realpath(outsideDir));
          assert.deepEqual(escapedListJson.result.value?.entries, [
            { name: "leak.docx", type: "file", size: 11 },
          ]);

          // Stat on a symlinked directory reports not-regular-file with kind: "directory"
          const dirStat = await fetch(`${baseUrl}/api/peer/v1/workspace-files/rpc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "client-request",
              rpcId: "sym-dir-stat",
              method: "workspaceFiles/stat",
              payload: { args: { workspaceFileScopeId: "thread-1", path: "dir-escape" } },
            }),
          });
          const dirStatJson = (await dirStat.json()) as {
            result: { ok: boolean; error?: { code: string; details?: { kind?: string } } };
          };
          assert.equal(dirStatJson.result.ok, false);
          assert.equal(dirStatJson.result.error?.code, "workspace-file/not-regular-file");
          assert.equal(dirStatJson.result.error?.details?.kind, "directory");

          // Broken symlink returns not-found
          const brokenStat = await fetch(`${baseUrl}/api/peer/v1/workspace-files/rpc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "client-request",
              rpcId: "sym-broken",
              method: "workspaceFiles/stat",
              payload: { args: { workspaceFileScopeId: "thread-1", path: "broken-link.txt" } },
            }),
          });
          assert.equal(
            ((await brokenStat.json()) as { result: { error?: { code: string } } }).result.error
              ?.code,
            "workspace-file/not-found",
          );

          const internalDl = await fetch(
            `${baseUrl}/api/peer/v1/workspace-files/download?${new URLSearchParams({ threadId: "thread-1", path: "internal-link.txt" })}`,
          );
          assert.equal(internalDl.status, 200);
          assert.equal(await internalDl.text(), "safe");
        },
      );
    } finally {
      await rm(outer, { recursive: true, force: true });
    }
  },
);

test("validatePeerWorkspacePath handles Windows /D:/... drive prefix, allows cross-drive files and directories, and rejects UNC and drive-relative paths", async () => {
  const dirs = new Set([
    "D:\\",
    "D:\\work",
    "D:\\work\\docs",
    "D:\\work\\..dir",
    "D:\\outside",
    "C:\\Windows",
  ]);
  const files = new Set([
    "D:\\work\\docs\\report.docx",
    "D:\\work\\docs\\img.png",
    "D:\\work\\..notes.md",
    "D:\\work\\...draft.txt",
    "D:\\work\\..dir\\file.ts",
    "C:\\Windows\\win.ini",
  ]);
  const fakeStat = (kind: "dir" | "file", bigint = false): Stats | BigIntStats =>
    ({
      isSymbolicLink: () => false,
      isDirectory: () => kind === "dir",
      isFile: () => kind === "file",
      dev: bigint ? 1n : 1,
      ino: bigint ? 1n : 1,
    }) as unknown as Stats | BigIntStats;

  const fsOps: PeerWorkspaceFsOps = {
    platform: "win32",
    realpath: (async (p, options) => {
      const normalized = win32.resolve(String(p));
      if (dirs.has(normalized) || files.has(normalized)) {
        const encoding = typeof options === "object" ? options?.encoding : options;
        return encoding === "buffer" ? Buffer.from(normalized) : normalized;
      }
      const err = new Error("ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }) as typeof realpath,
    lstat: (async (p, options) => {
      const normalized = win32.resolve(String(p));
      if (dirs.has(normalized)) return fakeStat("dir", options?.bigint);
      if (files.has(normalized)) return fakeStat("file", options?.bigint);
      const err = new Error("ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }) as typeof lstat,
    stat: ((p, options) => fsOps.lstat(p, options)) as typeof stat,
    async open() {
      throw new Error("unused");
    },
  };

  const okDrive = await validatePeerWorkspacePath({
    workspaceRoot: "D:\\work",
    path: "/D:/work/docs/report.docx",
    kind: "file",
    fsOps,
  });
  assert.equal(okDrive.ok, true);
  if (okDrive.ok) assert.equal(okDrive.realPath, "D:\\work\\docs\\report.docx");

  const okBase = await validatePeerWorkspacePath({
    workspaceRoot: "D:\\work",
    path: "img.png",
    baseFile: "/D:/work/docs/report.docx",
    kind: "file",
    fsOps,
  });
  assert.equal(okBase.ok, true);

  const crossDrive = await validatePeerWorkspacePath({
    workspaceRoot: "D:\\work",
    path: "/C:/Windows/win.ini",
    kind: "file",
    fsOps,
  });
  assert.equal(crossDrive.ok, true);
  if (crossDrive.ok) assert.equal(crossDrive.realPath, "C:\\Windows\\win.ini");

  const crossDriveDir = await validatePeerWorkspacePath({
    workspaceRoot: "D:\\work",
    path: "/C:/Windows",
    kind: "directory",
    fsOps,
  });
  assert.equal(crossDriveDir.ok, true);
  if (crossDriveDir.ok) assert.equal(crossDriveDir.realPath, "C:\\Windows");

  for (const unc of ["\\\\fileserver\\share\\doc.docx", "//fileserver/share/doc.docx"]) {
    const res = await validatePeerWorkspacePath({
      workspaceRoot: "D:\\work",
      path: unc,
      kind: "file",
      fsOps,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, "gateway/bad-request");
  }

  const driveRelative = await validatePeerWorkspacePath({
    workspaceRoot: "D:\\work",
    path: "D:docs\\report.docx",
    kind: "file",
    fsOps,
  });
  assert.equal(driveRelative.ok, false);
  if (!driveRelative.ok) assert.equal(driveRelative.code, "gateway/bad-request");

  for (const relPath of ["..notes.md", "...draft.txt", "..dir/file.ts"]) {
    const allowed = await validatePeerWorkspacePath({
      workspaceRoot: "D:\\work",
      path: relPath,
      kind: "file",
      fsOps,
    });
    assert.equal(allowed.ok, true, `expected ${relPath} to stay inside workspace`);
  }

  const listFsOps: PeerWorkspaceFsOps = {
    ...fsOps,
    readdir: (async () => []) as typeof readdir,
  };
  const listedDotDotDir = await listConfinedWorkspaceDirectory({
    workspaceRoot: "D:\\work",
    path: "..dir",
    fsOps: listFsOps,
  });
  assert.equal(listedDotDotDir.ok, true, "expected ..dir directory to stay inside workspace");
  if (listedDotDotDir.ok) assert.equal(listedDotDotDir.value.path, "..dir");

  for (const [outsidePath, expectedListing] of [
    ["..", "D:/"],
    ["..\\outside", "D:/outside"],
    ["D:\\outside", "D:/outside"],
  ] as const) {
    const listedOutside = await listConfinedWorkspaceDirectory({
      workspaceRoot: "D:\\work",
      path: outsidePath,
      fsOps: listFsOps,
    });
    assert.equal(listedOutside.ok, true, `expected ${outsidePath} directory to list`);
    if (listedOutside.ok) assert.equal(listedOutside.value.path, expectedListing);
  }

  assert.equal(posix.join("/a", "b"), "/a/b");
});

test("Peer workspace-files serves absolute paths for projectless or deleted-cwd threads while rejecting relative paths and unknown threads", async () => {
  const outer = await mkdtemp(join(tmpdir(), "codexhost-peer-no-cwd-"));
  const deletedCwd = join(outer, "removed-worktree");
  const targetDir = join(outer, "logs");
  const targetFile = join(targetDir, "run.log");
  try {
    await mkdir(targetDir, { recursive: true });
    await writeFile(targetFile, "log line 1\n");

    await withServer(
      {
        resolveWorkspaceRoot: (threadId) => {
          if (threadId === "projectless-thread") return "";
          if (threadId === "deleted-cwd-thread") return deletedCwd;
          return undefined;
        },
      },
      async (baseUrl) => {
        const rpcCall = (method: string, args: Record<string, unknown>) =>
          fetch(`${baseUrl}/api/peer/v1/workspace-files/rpc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "client-request",
              rpcId: "no-cwd",
              method,
              payload: { args },
            }),
          });

        const expectedDirPath =
          process.platform === "win32"
            ? (await realpath(targetDir)).replaceAll("\\", "/")
            : await realpath(targetDir);

        for (const threadId of ["projectless-thread", "deleted-cwd-thread"] as const) {
          const readRes = await rpcCall("workspaceFiles/read", {
            workspaceFileScopeId: threadId,
            path: targetFile,
            range: {},
          });
          const readJson = (await readRes.json()) as {
            result: { ok: boolean; value?: { text: string } };
          };
          assert.equal(readJson.result.ok, true);
          assert.equal(readJson.result.value?.text, "log line 1");

          const listRes = await rpcCall("workspaceFiles/list", {
            workspaceFileScopeId: threadId,
            path: targetDir,
          });
          const listJson = (await listRes.json()) as {
            result: {
              ok: boolean;
              value?: { path: string; entries: Array<{ name: string; type: string }> };
            };
          };
          assert.equal(listJson.result.ok, true);
          assert.equal(listJson.result.value?.path, expectedDirPath);
          assert.deepEqual(listJson.result.value?.entries, [
            { name: "run.log", type: "file", size: 11 },
          ]);

          const dlRes = await fetch(
            `${baseUrl}/api/peer/v1/workspace-files/download?${new URLSearchParams({ threadId, path: targetFile })}`,
          );
          assert.equal(dlRes.status, 200);
          assert.equal(await dlRes.text(), "log line 1\n");

          // Relative paths still require an existing workspace root
          const relRes = await rpcCall("workspaceFiles/read", {
            workspaceFileScopeId: threadId,
            path: "run.log",
            range: {},
          });
          const relJson = (await relRes.json()) as {
            result: { ok: boolean; error?: { code: string } };
          };
          assert.equal(relJson.result.ok, false);
          assert.equal(relJson.result.error?.code, "workspace-file/not-found");
        }

        // Unknown threadId is still rejected even for an absolute path
        const unknownRpc = await rpcCall("workspaceFiles/read", {
          workspaceFileScopeId: "unknown-thread",
          path: targetFile,
          range: {},
        });
        const unknownJson = (await unknownRpc.json()) as {
          result: { ok: boolean; error?: { code: string } };
        };
        assert.equal(unknownJson.result.ok, false);
        assert.equal(unknownJson.result.error?.code, "gateway/lookup-not-found");

        const unknownDl = await fetch(
          `${baseUrl}/api/peer/v1/workspace-files/download?${new URLSearchParams({ threadId: "unknown-thread", path: targetFile })}`,
        );
        assert.equal(unknownDl.status, 404);
      },
    );
  } finally {
    await rm(outer, { recursive: true, force: true });
  }
});

test("Peer workspace-files /search lists matching workspace paths, excludes .git/node_modules, and rejects unknown threads and invalid queries", async () => {
  const outer = await mkdtemp(join(tmpdir(), "codexhost-peer-ws-search-"));
  const workspace = join(outer, "workspace");
  const searchCache = new WorkspaceFileSearchCache();
  try {
    await mkdir(join(workspace, "src"), { recursive: true });
    await mkdir(join(workspace, ".git"), { recursive: true });
    await mkdir(join(workspace, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(workspace, "README.md"), "# Peer Workspace\n");
    await writeFile(join(workspace, "src", "app.ts"), "export const x = 1;\n");
    await writeFile(join(workspace, ".git", "config"), "[core]\n");
    await writeFile(join(workspace, "node_modules", "pkg", "index.js"), "module.exports = {};\n");
    await writeFile(join(outer, "outside.txt"), "secret\n");

    await withServer(
      {
        resolveWorkspaceRoot: (threadId) => (threadId === "thread-1" ? workspace : undefined),
        searchCache,
      },
      async (baseUrl) => {
        const search = (params: Record<string, string>) =>
          fetch(
            `${baseUrl}/api/peer/v1/workspace-files/search?${new URLSearchParams(params).toString()}`,
          );

        // 1. Matching workspace file
        const appRes = await search({ threadId: "thread-1", q: "app" });
        assert.equal(appRes.status, 200);
        assert.equal(appRes.headers.get(PEER_WORKSPACE_FILES_HEADER), "1");
        assert.deepEqual(await appRes.json(), {
          items: [{ path: "src/app.ts", kind: "file" }],
        });

        // 2. Empty query lists root entries while excluding .git and node_modules
        const rootRes = await search({ threadId: "thread-1", q: "" });
        assert.equal(rootRes.status, 200);
        const rootJson = (await rootRes.json()) as {
          items: Array<{ path: string; kind: string }>;
        };
        assert.deepEqual(rootJson.items, [
          { path: "src", kind: "directory" },
          { path: "README.md", kind: "file" },
        ]);

        // 3. Bare global queries exclude .git / node_modules, while explicit prefixes allow them and ../
        for (const q of ["config", "node_modules", "pkg"]) {
          const res = await search({ threadId: "thread-1", q });
          assert.equal(res.status, 200);
          assert.deepEqual(await res.json(), { items: [] });
        }
        const outsideRes = await search({ threadId: "thread-1", q: "../outside" });
        assert.equal(outsideRes.status, 200);
        assert.deepEqual(await outsideRes.json(), {
          items: [{ path: "../outside.txt", kind: "file" }],
        });
        const excludedDirRes = await search({ threadId: "thread-1", q: "node_modules/pkg/" });
        assert.equal(excludedDirRes.status, 200);
        assert.deepEqual(await excludedDirRes.json(), {
          items: [{ path: "node_modules/pkg/index.js", kind: "file" }],
        });

        // 4. Unknown threadId returns 404 with peer workspace header
        const unknownRes = await search({ threadId: "unknown-thread", q: "app" });
        assert.equal(unknownRes.status, 404);
        assert.equal(unknownRes.headers.get(PEER_WORKSPACE_FILES_HEADER), "1");

        // 5. Missing/nested threadId returns 400
        for (const badThreadId of [
          "",
          "web-remote:abc",
          "remote-control:box-1",
          "remote-peer:p1",
        ]) {
          const res = await search({ threadId: badThreadId, q: "app" });
          assert.equal(res.status, 400);
          assert.equal(res.headers.get(PEER_WORKSPACE_FILES_HEADER), "1");
        }

        // 6. Over-long query and NUL byte query return 400
        const tooLong = await search({
          threadId: "thread-1",
          q: "a".repeat(MAX_PEER_SEARCH_QUERY_LENGTH + 1),
        });
        assert.equal(tooLong.status, 400);
        assert.equal(tooLong.headers.get(PEER_WORKSPACE_FILES_HEADER), "1");

        const nulQuery = await search({ threadId: "thread-1", q: "app\0.ts" });
        assert.equal(nulQuery.status, 400);
        assert.equal(nulQuery.headers.get(PEER_WORKSPACE_FILES_HEADER), "1");

        // 7. Non-GET rejected with 405
        const postRes = await fetch(
          `${baseUrl}/api/peer/v1/workspace-files/search?threadId=thread-1&q=app`,
          { method: "POST" },
        );
        assert.equal(postRes.status, 405);
      },
    );
  } finally {
    searchCache.close();
    await rm(outer, { recursive: true, force: true });
  }
});
