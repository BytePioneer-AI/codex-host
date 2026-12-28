import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getActiveResourcesInfo } from "node:process";
import { test } from "node:test";
import { ChSessions } from "../src/ch-sessions.ts";
import { DshWebServices } from "../src/dsh-web-services.ts";
import { ProjectAccess } from "../src/project-access.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry, type StreamSink } from "../src/transport.ts";
import {
  downloadWorkspaceFile,
  issueWorkspaceDownloadTicket,
  listWorkspaceFileApplications,
  openWorkspaceFile,
  WorkspaceDownloadTickets,
} from "../src/workspace-file-actions.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChHost } from "./support/ch-host.ts";

test("a missing Launcher does not leave a timer keeping Node alive", async () => {
  const root = await mkdtemp(join(tmpdir(), "ch-missing-launcher-"));
  const activeTimers = () => getActiveResourcesInfo().filter((type) => type === "Timeout").length;
  try {
    const before = activeTimers();
    await assert.rejects(openWorkspaceFile(join(root, "missing-launcher"), root, "reveal"), {
      code: "session/open-failed",
    });
    assert.equal(activeTimers(), before, "Launcher failure should not leave a referenced timer");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("downloads original binary, HTML and empty files with attachment headers; refuses unknown sessions and directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "ch-file-actions-"));
  const deletedRoot = join(root, "deleted-cwd");
  const server = createServer((request, response) => {
    void downloadWorkspaceFile(
      request,
      response,
      new URL(request.url ?? "/", "http://localhost"),
      (id) => {
        if (id === "known") return root;
        if (id === "projectless") return "";
        if (id === "deleted-cwd") return deletedRoot;
        return undefined;
      },
    );
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    for (const [name, bytes, expectedFallback] of [
      ["文档.docx", Buffer.from([0, 255, 1, 128]), "download.docx"],
      ["index.html", Buffer.from("<script>alert(1)</script>"), "index.html"],
      ["empty.txt", Buffer.alloc(0), "empty.txt"],
    ] as const) {
      await writeFile(join(root, name), bytes);
      const query = new URLSearchParams({ sessionId: "known", path: name });
      const response = await fetch(`${base}/?${query}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "application/octet-stream");
      const disposition = response.headers.get("content-disposition") ?? "";
      assert.equal(
        disposition,
        `attachment; filename="${expectedFallback}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      );
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
      const head = await fetch(`${base}/?${query}`, { method: "HEAD" });
      assert.equal(head.headers.get("content-length"), String(bytes.length));
      assert.equal((await head.arrayBuffer()).byteLength, 0);
    }
    // Projectless and deleted-cwd sessions can download absolute paths while refusing relative paths & unknown sessions
    const absFile = join(root, "index.html");
    for (const sessionId of ["projectless", "deleted-cwd"] as const) {
      const ok = await fetch(`${base}/?${new URLSearchParams({ sessionId, path: absFile })}`);
      assert.equal(ok.status, 200);
      assert.equal(await ok.text(), "<script>alert(1)</script>");
    }
    for (const query of [
      { sessionId: "unknown", path: "index.html" },
      { sessionId: "unknown", path: absFile },
      { sessionId: "projectless", path: "index.html" },
      { sessionId: "known", path: "." },
      { sessionId: "known", path: "missing" },
    ])
      assert.equal((await fetch(`${base}/?${new URLSearchParams(query)}`)).status, 404);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});

test("project links follow source folders added and removed in Web workspace settings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ch-shared-roots-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const primary = join(root, "primary");
  const extra = join(root, "extra");
  await mkdir(primary);
  await mkdir(extra);
  const file = join(extra, "notes.txt");
  await writeFile(file, "notes");
  const workspaces = new Workspaces(new DataDir(root), primary);
  const { workspaceId } = workspaces.create(primary).workspace;
  workspaces.attachSession("member", workspaceId, primary);
  const project = new ProjectAccess(workspaces, workspaceId);
  await workspaces.updateWorkspace(workspaceId, { rootPaths: [primary, extra] });
  assert.equal(await project.resolveFile("member", primary, file), await realpath(file));
  await workspaces.updateWorkspace(workspaceId, { rootPaths: [primary] });
  assert.equal(await project.resolveFile("member", primary, file), undefined);
});

test("project ticket churn only evicts downloads from that link", () => {
  const tickets = new WorkspaceDownloadTickets();
  const issue = (owner: string) => tickets.issue({ owner, sessionId: "s", path: "file.txt" });
  const full = issue("full");
  const sibling = issue("project:b");
  const oldest = issue("project:a");
  for (let i = 0; i < 256; i++) issue("project:a");
  assert.ok(tickets.resolve(full));
  assert.ok(tickets.resolve(sibling));
  assert.equal(tickets.resolve(oldest), undefined);
});

test("download tickets stay scoped to one file, expire, and drop when their owner is revoked", async () => {
  const root = await mkdtemp(join(tmpdir(), "ch-file-tickets-"));
  let now = 1_000;
  const tickets = new WorkspaceDownloadTickets(() => now);
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "POST" && url.pathname === "/ticket") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        void issueWorkspaceDownloadTicket(
          response,
          Buffer.concat(chunks).toString("utf8"),
          (id) => (id === "known" ? root : id === "projectless" ? "" : undefined),
          tickets,
          "token-a",
        );
      });
      return;
    }
    const ticket = url.searchParams.get("ticket");
    const grant = ticket ? tickets.resolve(ticket) : undefined;
    if (!grant) {
      response.writeHead(401).end("expired");
      return;
    }
    void downloadWorkspaceFile(
      request,
      response,
      url,
      (id) => (id === "known" ? root : id === "projectless" ? "" : undefined),
      grant,
    );
  });
  try {
    await writeFile(join(root, "dialogue.mp3"), Buffer.from("audio-bytes"));
    await writeFile(join(root, "secret.txt"), Buffer.from("other"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    const issued = await fetch(`${base}/ticket`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "known", path: "dialogue.mp3" }),
    });
    assert.equal(issued.status, 200);
    const { ticket, name, size } = (await issued.json()) as {
      ticket: string;
      name: string;
      size: number;
    };
    assert.equal(name, "dialogue.mp3");
    assert.equal(size, 11);

    // Query path overrides are ignored: the ticket only serves its bound file.
    const redeemed = await fetch(
      `${base}/download?ticket=${encodeURIComponent(ticket)}&sessionId=known&path=secret.txt`,
    );
    assert.equal(redeemed.status, 200);
    assert.equal(await redeemed.text(), "audio-bytes");

    // Revoking the issuing credential invalidates its tickets immediately.
    tickets.revokeOwner("token-a");
    assert.equal(
      (await fetch(`${base}/download?ticket=${encodeURIComponent(ticket)}`)).status,
      401,
    );

    // Tickets expire after their TTL.
    const second = await fetch(`${base}/ticket`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "known", path: "dialogue.mp3" }),
    });
    const { ticket: expiring } = (await second.json()) as { ticket: string };
    now += 60_001;
    assert.equal(
      (await fetch(`${base}/download?ticket=${encodeURIComponent(expiring)}`)).status,
      401,
    );

    // Known projectless sessions can mint and redeem download tickets for absolute paths
    const absTicketRes = await fetch(`${base}/ticket`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "projectless", path: join(root, "dialogue.mp3") }),
    });
    assert.equal(absTicketRes.status, 200);
    const { ticket: absTicket } = (await absTicketRes.json()) as { ticket: string };
    const absRedeem = await fetch(`${base}/download?ticket=${encodeURIComponent(absTicket)}`);
    assert.equal(absRedeem.status, 200);
    assert.equal(await absRedeem.text(), "audio-bytes");

    // Missing files, directories, projectless relative paths, and unknown sessions cannot mint tickets.
    for (const bad of [
      { sessionId: "known", path: "missing.mp3" },
      { sessionId: "known", path: "." },
      { sessionId: "projectless", path: "dialogue.mp3" },
      { sessionId: "unknown", path: "dialogue.mp3" },
      { sessionId: "unknown", path: join(root, "dialogue.mp3") },
    ]) {
      const reply = await fetch(`${base}/ticket`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bad),
      });
      assert.equal(reply.status, 404);
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "workspace path RPC opens files and reveals files or directories through the native launcher",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "ch-native-open-"));
    const launcher = join(root, "launcher");
    const workspace = join(root, "workspace");
    const host = new FakeChHost();
    host.add("local-thread", workspace);
    const sessions = new ChSessions(
      host,
      new Workspaces(new DataDir(root), workspace),
      new EventHub(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (path, action, application) => openWorkspaceFile(launcher, path, action, application),
      undefined,
      (path) => listWorkspaceFileApplications(launcher, path),
    );
    try {
      const sibling = join(root, "sibling worktree");
      const file = join(sibling, "space ; 原文.html");
      const receipt = join(root, "receipt.json");
      await mkdir(workspace);
      await mkdir(sibling);
      await writeFile(file, "original");
      await writeFile(
        launcher,
        `#!${process.execPath}\nconst args = process.argv.slice(2);\nrequire('node:fs').writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(args));\nif (args[0] === 'file-applications') console.log(JSON.stringify([{ id: '/Apps/Viewer.app', name: 'Viewer', default: true, icon: 'data:image/png;base64,AAAA' }]));\n`,
      );
      await chmod(launcher, 0o700);
      const rpc = new RpcRegistry();
      sessions.register(rpc, new StreamRegistry());
      assert.equal((await rpc.dispatch("session/list", { args: {} })).ok, true);
      const applications = (path: string, relay = false) =>
        rpc.dispatch(
          "session/workspacePathApplications",
          { args: { request: { path } } },
          undefined,
          undefined,
          relay,
        );
      assert.deepEqual(await applications(file), {
        ok: true,
        value: [
          {
            id: "/Apps/Viewer.app",
            name: "Viewer",
            default: true,
            icon: "data:image/png;base64,AAAA",
          },
        ],
      });
      assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), [
        "file-applications",
        await realpath(file),
      ]);
      assert.deepEqual(await applications(file, true), { ok: true, value: [] });
      assert.deepEqual(
        await rpc.dispatch(
          "session/workspacePathApplications",
          { args: { request: { path: file } } },
          { credential: "remote-token", local: false, release() {} },
          undefined,
          false,
        ),
        { ok: true, value: [] },
      );
      const openPath = (
        path: string,
        action?: string,
        relay = false,
        sessionId: string | null = "local-thread",
        application?: string,
      ) =>
        rpc.dispatch(
          "session/openWorkspacePath",
          {
            args: {
              request: {
                ...(sessionId === null ? {} : { sessionId }),
                path,
                action,
                ...(application === undefined ? {} : { application }),
              },
            },
          },
          undefined,
          undefined,
          relay,
        );
      for (const [action, expectedCommand] of [
        [undefined, "open-file"],
        ["reveal", "reveal-file"],
      ] as const) {
        assert.deepEqual(await openPath(file, action), { ok: true, value: { opened: true } });
        const args = JSON.parse(await readFile(receipt, "utf8"));
        assert.equal(args.length, 2);
        assert.equal(args[0], expectedCommand);
        assert.equal(await readFile(args[1], "utf8"), "original");
      }
      assert.deepEqual(await openPath(file, undefined, false, "local-thread", "/Apps/Viewer.app"), {
        ok: true,
        value: { opened: true },
      });
      assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), [
        "open-file-with",
        "/Apps/Viewer.app",
        await realpath(file),
      ]);
      for (const rejected of [
        await openPath(file, "reveal", true),
        await rpc.dispatch(
          "session/openWorkspacePath",
          { args: { request: { sessionId: "local-thread", path: file } } },
          { credential: "remote-token", local: false, release() {} },
          undefined,
          false,
        ),
        await openPath(file, "other"),
        await openPath(file, undefined, false, null),
        await openPath(file, undefined, false, "unknown-local"),
      ]) {
        assert.equal(rejected.ok, false);
        if (!rejected.ok) assert.equal(rejected.error.code, "session/open-unavailable");
      }
      assert.deepEqual(await openPath(sibling, "reveal"), { ok: true, value: { opened: true } });
      assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), [
        "reveal-file",
        await realpath(sibling),
      ]);
      // Non-reveal open supports directories and macOS bundle-style directories (.xcodeproj/.rtfd/.app)
      assert.deepEqual(await openWorkspaceFile(launcher, sibling), { opened: true });
      assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), [
        "open-file",
        await realpath(sibling),
      ]);
      const bundleDir = join(root, "Demo.xcodeproj");
      await mkdir(bundleDir);
      assert.deepEqual(await openWorkspaceFile(launcher, bundleDir), { opened: true });
      assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), [
        "open-file",
        await realpath(bundleDir),
      ]);
      // Selecting a specific application remains restricted to regular files.
      await assert.rejects(openWorkspaceFile(launcher, sibling, undefined, "/Apps/Viewer.app"), {
        code: "gateway/bad-request",
      });
      await assert.rejects(openWorkspaceFile(launcher, bundleDir, undefined, "/Apps/Xcode.app"), {
        code: "gateway/bad-request",
      });
      // Special non-file, non-directory nodes (e.g. character device /dev/null) remain rejected
      await assert.rejects(openWorkspaceFile(launcher, "/dev/null"), {
        code: "gateway/bad-request",
      });
      await assert.rejects(openWorkspaceFile(launcher, join(root, "missing"), "reveal"), /ENOENT/u);
      await assert.rejects(openWorkspaceFile(launcher, "relative.html"), /absolute/u);
    } finally {
      sessions.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "workspace path RPC resolves uncached local sessions via ensureLocalWorkspaceRoot without a prior session/list",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "ch-native-open-uncached-"));
    const launcher = join(root, "launcher");
    const workspace = join(root, "workspace");
    const host = new FakeChHost();
    host.add("group-member-thread", workspace);
    const sessions = new ChSessions(
      host,
      new Workspaces(new DataDir(root), workspace),
      new EventHub(root),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (path, action) => openWorkspaceFile(launcher, path, action),
    );
    try {
      const file = join(workspace, "preview-qr.png");
      const receipt = join(root, "receipt.json");
      await mkdir(workspace);
      await writeFile(file, "png-bytes");
      await writeFile(
        launcher,
        `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(process.argv.slice(2)));\n`,
      );
      await chmod(launcher, 0o700);
      const rpc = new RpcRegistry();
      sessions.register(rpc, new StreamRegistry());

      // Do NOT call session/list beforehand: simulates opening a file directly from Group Chat.
      const opened = await rpc.dispatch("session/openWorkspacePath", {
        args: { request: { sessionId: "group-member-thread", path: file } },
      });
      assert.deepEqual(opened, { ok: true, value: { opened: true } });
      assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), [
        "open-file",
        await realpath(file),
      ]);

      const unknown = await rpc.dispatch("session/openWorkspacePath", {
        args: { request: { sessionId: "missing-thread", path: file } },
      });
      assert.equal(unknown.ok, false);
      if (!unknown.ok) assert.equal(unknown.error.code, "session/open-unavailable");
    } finally {
      sessions.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("workspace file open, ticket, and download reject UNC/device paths and control characters", async () => {
  const root = await mkdtemp(join(tmpdir(), "ch-unsafe-paths-"));
  const tickets = new WorkspaceDownloadTickets();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "POST" && url.pathname === "/ticket") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        void issueWorkspaceDownloadTicket(
          response,
          Buffer.concat(chunks).toString("utf8"),
          (id) => (id === "known" ? root : undefined),
          tickets,
          "token-a",
        );
      });
      return;
    }
    void downloadWorkspaceFile(request, response, url, (id) => (id === "known" ? root : undefined));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    const unsafePaths = [
      "\\\\server\\share\\secret.txt",
      "//server/share/secret.txt",
      "\\\\?\\C:\\Windows\\win.ini",
      "bad\u0000name.txt",
      "bad\nname.txt",
      "bad\rname.txt",
    ];
    for (const badPath of unsafePaths) {
      await assert.rejects(openWorkspaceFile(join(root, "launcher"), badPath), {
        code: "gateway/bad-request",
      });
      const ticketRes = await fetch(`${base}/ticket`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "known", path: badPath }),
      });
      assert.equal(
        ticketRes.status,
        404,
        `expected 404 from ticket for ${JSON.stringify(badPath)}`,
      );
      const downloadRes = await fetch(
        `${base}/download?${new URLSearchParams({ sessionId: "known", path: badPath })}`,
      );
      assert.equal(
        downloadRes.status,
        404,
        `expected 404 from download for ${JSON.stringify(badPath)}`,
      );
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});

test("DshWebServices lazily warms uncached local thread workspaces for workspaceFiles RPC and streams", async () => {
  const root = await mkdtemp(join(tmpdir(), "ch-dsh-warm-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "notes.md"), "# Hello group\n");

  const known = new Map<string, string>();
  const ensured: string[] = [];
  const dsh = await DshWebServices.open({
    workspaceRoot: workspace,
    threadWorkspace: (id) => known.get(id),
    fileWorkspace: (id) => known.get(id),
    ensureFileWorkspace: async (id, signal) => {
      ensured.push(id);
      if (signal?.aborted) return undefined;
      if (id === "uncached-thread") {
        known.set(id, workspace);
        return workspace;
      }
      return undefined;
    },
  });
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void dsh
        .handleApiRequest(request, Buffer.concat(chunks).toString("utf8"), response)
        .then((handled) => {
          if (!handled && !response.writableEnded) response.writeHead(404).end();
        });
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    // Unary workspaceFiles/stat warms the uncached thread workspace on demand.
    const statRes = await fetch(`${base}/api/workspaceFiles/stat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "client-request",
        rpcId: "warm-stat-1",
        method: "workspaceFiles/stat",
        payload: {
          args: {
            workspaceFileScopeId: "uncached-thread",
            path: "notes.md",
          },
        },
      }),
    });
    assert.equal(statRes.status, 200);
    const statJson = (await statRes.json()) as {
      result?: { ok?: boolean; value?: { absolutePath?: string; bytes?: number } };
    };
    assert.equal(statJson.result?.ok, true);
    assert.equal(statJson.result?.value?.absolutePath, await realpath(join(workspace, "notes.md")));
    assert.deepEqual(ensured, ["uncached-thread"]);

    // Subsequent request hits the warmed cache without re-running ensureFileWorkspace.
    const secondRes = await fetch(`${base}/api/workspaceFiles/stat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "client-request",
        rpcId: "warm-stat-2",
        method: "workspaceFiles/stat",
        payload: {
          args: {
            workspaceFileScopeId: "uncached-thread",
            path: "notes.md",
          },
        },
      }),
    });
    assert.equal(secondRes.status, 200);
    assert.deepEqual(ensured, ["uncached-thread"]);

    // Stream workspaceFiles/changes also warms an uncached thread workspace before opening.
    known.delete("uncached-thread");
    const pushed: unknown[] = [];
    let closed = false;
    let onCloseCb: (() => void) | undefined;
    let failed: { code: string; message: string } | undefined;
    const ready = new Promise<void>((resolve, reject) => {
      const sink: StreamSink = {
        id: "warm-workspace-changes",
        get closed() {
          return closed;
        },
        push(value) {
          pushed.push(value);
          closed = true;
          onCloseCb?.();
          resolve();
        },
        end() {
          closed = true;
          resolve();
        },
        fail(code, message) {
          failed = { code, message };
          closed = true;
          reject(new Error(`${code}: ${message}`));
        },
        onClose(fn) {
          onCloseCb = fn;
        },
      };
      const claimed = dsh.stream(
        "workspaceFiles/changes",
        { workspaceFileScopeId: "uncached-thread", path: workspace },
        sink,
      );
      assert.equal(claimed, true);
    });
    await ready;
    assert.equal(failed, undefined);
    assert.deepEqual(pushed[0], { kind: "ready" });
    assert.deepEqual(ensured, ["uncached-thread", "uncached-thread"]);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await dsh.close();
    await rm(root, { recursive: true, force: true });
  }
});
