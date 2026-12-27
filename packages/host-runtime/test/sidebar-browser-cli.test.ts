import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { runDelegationCli } from "../src/delegation-cli.js";
import { SidebarBrowserBridgeClientError } from "../src/sidebar-browser-bridge-client.js";
import {
  formatSidebarBrowserCompactOutput,
  materializeSidebarBrowserInlineFiles,
  parseSidebarBrowserCommand,
  runSidebarBrowserCli,
  sidebarBrowserCliHelp,
} from "../src/sidebar-browser-cli.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("sidebar-browser-cli", () => {
  it("parses all 10 subcommands and validates flags cleanly", async () => {
    const tempDir = await makeTempDir("ch-sb-cli-");
    const stepsFile = path.join(tempDir, "steps.json");
    await writeFile(stepsFile, JSON.stringify([{ action: "click", ref: "e3" }]), "utf8");
    const codeFile = path.join(tempDir, "script.js");
    await writeFile(codeFile, "return await page.title();", "utf8");

    expect(await parseSidebarBrowserCommand({ command: "tabs", arguments: [] })).toEqual({
      command: "tabs",
      params: {},
      format: "compact",
    });

    const opened = await parseSidebarBrowserCommand({
      command: "open",
      arguments: [
        "http://localhost:3000",
        "--tab",
        "collab:1",
        "--new",
        "--viewport",
        "1280x800",
        "--device",
        "phone",
        "--settle-ms",
        "1200",
        "--timeout-ms",
        "15000",
        "--no-snapshot",
        "--format",
        "json",
      ],
    });
    expect(opened).toEqual({
      command: "open",
      params: {
        url: "http://localhost:3000",
        tabKey: "collab:1",
        newTab: true,
        viewport: { width: 1280, height: 800 },
        device: "phone",
        settleMs: 1200,
        timeoutMs: 15000,
        noSnapshot: true,
      },
      format: "json",
      timeoutMs: 15000,
    });

    const openedAuto = await parseSidebarBrowserCommand({
      command: "open",
      arguments: ["http://localhost:3000", "--viewport", "auto"],
    });
    expect(openedAuto).toEqual({
      command: "open",
      params: {
        url: "http://localhost:3000",
        viewportMode: "auto",
      },
      format: "compact",
    });

    const openedAutoUpper = await parseSidebarBrowserCommand({
      command: "open",
      arguments: ["http://localhost:3000", "--viewport", "AUTO"],
    });
    expect(openedAutoUpper.params).toEqual({
      url: "http://localhost:3000",
      viewportMode: "auto",
    });

    const snap = await parseSidebarBrowserCommand({
      command: "snapshot",
      arguments: ["--tab", "collab:1", "-i", "--full", "--max-depth", "8"],
    });
    expect(snap.params).toEqual({
      tabKey: "collab:1",
      interactive: true,
      full: true,
      maxDepth: 8,
    });

    const runInline = await parseSidebarBrowserCommand({
      command: "run",
      arguments: [
        "--steps",
        JSON.stringify([
          { action: "fill", ref: "e1", value: "hello" },
          { action: "select", ref: "e5", value: "available" },
          { action: "select", selector: "#multi", values: ["a", "b"] },
          { action: "check", selector: ".toggle", force: true },
          { action: "drag", fromRef: "e2", toRef: "e3" },
          { action: "dialog", decision: "accept", promptText: "ok" },
          { action: "click", ref: "e2" },
        ]),
        "--stop-on-http-error",
        "--settle-ms",
        "1500",
      ],
    });
    expect(runInline.params).toMatchObject({
      stopOnHttpError: true,
      settleMs: 1500,
    });

    await expect(
      parseSidebarBrowserCommand({
        command: "run",
        arguments: ["--steps", JSON.stringify([{ action: "select", ref: "e5" }])],
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: expect.stringContaining(
        'select step requires "value" (string) or "values" (string[])',
      ),
    });

    // Dialog command parsing (accept positional text, --text, empty --text, dismiss, validation)
    const dialogAcceptPositional = await parseSidebarBrowserCommand({
      command: "dialog",
      arguments: ["accept", "my answer", "--tab", "collab:1"],
    });
    expect(dialogAcceptPositional).toEqual({
      command: "dialog",
      params: { tabKey: "collab:1", action: "accept", promptText: "my answer" },
      format: "compact",
    });

    const dialogAcceptFlag = await parseSidebarBrowserCommand({
      command: "dialog",
      arguments: ["accept", "--text", "flag text", "--settle-ms", "200", "--timeout-ms", "5000"],
    });
    expect(dialogAcceptFlag).toEqual({
      command: "dialog",
      params: { action: "accept", promptText: "flag text", settleMs: 200, timeoutMs: 5000 },
      format: "compact",
      timeoutMs: 5000,
    });

    const dialogAcceptEmptyText = await parseSidebarBrowserCommand({
      command: "dialog",
      arguments: ["accept", "--text", ""],
    });
    expect(dialogAcceptEmptyText.params).toEqual({ action: "accept", promptText: "" });

    const dialogDismiss = await parseSidebarBrowserCommand({
      command: "dialog",
      arguments: ["dismiss", "--tab", "collab:1"],
    });
    expect(dialogDismiss.params).toEqual({ tabKey: "collab:1", action: "dismiss" });

    await expect(
      parseSidebarBrowserCommand({
        command: "dialog",
        arguments: ["accept", "pos", "--text", "opt"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      parseSidebarBrowserCommand({
        command: "dialog",
        arguments: ["dismiss", "unexpected"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      parseSidebarBrowserCommand({
        command: "dialog",
        arguments: ["dismiss", "--text", "unexpected"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      parseSidebarBrowserCommand({
        command: "dialog",
        arguments: [],
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    const runFromFile = await parseSidebarBrowserCommand({
      command: "run",
      arguments: ["--file", stepsFile],
    });
    expect(runFromFile.params).toEqual({ steps: [{ action: "click", ref: "e3" }] });

    // Console & network default to sinceOpen: true
    const consoleDefault = await parseSidebarBrowserCommand({
      command: "console",
      arguments: ["--level", "error", "--grep", "Save failed", "--limit", "50"],
    });
    expect(consoleDefault.params).toEqual({
      level: "error",
      sinceOpen: true,
      grep: "Save failed",
      limit: 50,
    });

    const consoleAll = await parseSidebarBrowserCommand({
      command: "console",
      arguments: ["--all-navigations", "--since-action", "4"],
    });
    expect(consoleAll.params).toEqual({ sinceOpen: false, sinceAction: 4 });

    const networkParsed = await parseSidebarBrowserCommand({
      command: "network",
      arguments: ["--status", "5xx", "--type", "fetch, xhr, doc", "--limit", "25"],
    });
    expect(networkParsed.params).toEqual({
      status: "5xx",
      types: ["fetch", "xhr", "doc"],
      sinceOpen: true,
      limit: 25,
    });

    const shot = await parseSidebarBrowserCommand({
      command: "screenshot",
      arguments: ["--full-page", "--out", "shot.png"],
      cwd: tempDir,
    });
    expect(shot.params).toEqual({
      fullPage: true,
      out: path.resolve(tempDir, "shot.png"),
    });

    const runCode = await parseSidebarBrowserCommand({
      command: "run-code",
      arguments: ["--file", codeFile, "--timeout-ms", "90000"],
    });
    expect(runCode).toMatchObject({
      command: "run-code",
      params: { code: "return await page.title();", timeoutMs: 90_000 },
      timeoutMs: 90_000,
    });

    const runCodeMax = await parseSidebarBrowserCommand({
      command: "run-code",
      arguments: [
        "--code",
        "return 1;",
        "--settle-ms",
        "0",
        "--timeout-ms",
        "120000",
        "--no-snapshot",
      ],
    });
    expect(runCodeMax).toMatchObject({
      command: "run-code",
      params: { code: "return 1;", settleMs: 0, timeoutMs: 120_000, noSnapshot: true },
      timeoutMs: 120_000,
    });

    const runCodeSettleMax = await parseSidebarBrowserCommand({
      command: "run-code",
      arguments: ["--code", "return 1;", "--settle-ms", "30000"],
    });
    expect(runCodeSettleMax.params).toEqual({ code: "return 1;", settleMs: 30_000 });

    for (const badSettle of ["-1", "30001", "abc"]) {
      await expect(
        parseSidebarBrowserCommand({
          command: "run-code",
          arguments: ["--code", "return 1;", "--settle-ms", badSettle],
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }

    for (const badTimeout of ["0", "120001", "-5", "abc"]) {
      await expect(
        parseSidebarBrowserCommand({
          command: "run-code",
          arguments: ["--code", "return 1;", "--timeout-ms", badTimeout],
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }

    const closed = await parseSidebarBrowserCommand({
      command: "close",
      arguments: ["--tab", "collab:1", "--force"],
    });
    expect(closed.params).toEqual({ tabKey: "collab:1", force: true });

    const status = await parseSidebarBrowserCommand({
      command: "status",
      arguments: ["--tab", "collab:1"],
    });
    expect(status.params).toEqual({ tabKey: "collab:1" });

    // Piped stdin works for --file -
    const piped = Readable.from([JSON.stringify([{ action: "press", key: "Enter" }])]);
    const fromStdin = await parseSidebarBrowserCommand({
      command: "run",
      arguments: ["--file", "-"],
      stdin: Object.assign(piped, { isTTY: false }),
    });
    expect(fromStdin.params).toEqual({ steps: [{ action: "press", key: "Enter" }] });

    // Mutually exclusive flags are rejected
    await expect(
      parseSidebarBrowserCommand({
        command: "console",
        arguments: ["--since-open", "--all-navigations"],
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("renders prominent [ERRORS DETECTED] banner first for singular observation and formats status errorCounts", () => {
    const sharedObservation = {
      rev: "r4",
      settled: true,
      hasErrors: true,
      modalScoped: true,
      failedRequests: [
        {
          seq: 12,
          method: "POST",
          url: "http://localhost:3000/api/save",
          resourceType: "fetch",
          status: 503,
          bodyPreview: '{"error":"db down"}',
          timestamp: 1000,
        },
      ],
      pendingRequests: [],
      pageErrors: ["TypeError: cannot read properties of undefined"],
      consoleErrors: ["save failed"],
      snapshot: {
        mode: "delta",
        text: '+ alert "Save failed" [ref=e9]',
        truncated: false,
        modalScoped: true,
        file: "/tmp/snap-r4.txt",
      },
    };

    for (const command of ["open", "run", "run-code"] as const) {
      const compact = formatSidebarBrowserCompactOutput(command, {
        tabKey: "collab:1",
        url: "http://localhost:3000/settings",
        ...(command === "run" ? { completedSteps: 1, totalSteps: 1 } : {}),
        ...(command === "run-code" ? { result: { saved: false } } : {}),
        observation: sharedObservation,
      });

      const lines = compact.trim().split("\n");
      expect(lines[0]).toMatch(/^\[ERRORS DETECTED\]/u);
      expect(compact).toContain("rev=r4");
      expect(compact).toContain("settled=true");
      expect(compact).toContain("HTTP 503");
      expect(compact).toContain("db down");
      expect(compact).toContain("[PAGEERROR]");
      expect(compact).toContain("[CONSOLE.ERROR]");
      expect(compact).toContain("[modal-scoped:");
      expect(compact).toContain('alert "Save failed" [ref=e9]');
    }

    const statusWithErrors = formatSidebarBrowserCompactOutput("status", {
      tabKey: "collab:1",
      controlMode: "idle",
      rev: "r4",
      actionSeq: 3,
      displayUrl: "http://localhost:3000/settings",
      errorCounts: { console: 1, page: 1, network: 2 },
    });
    expect(statusWithErrors).toContain("tab=collab:1");
    expect(statusWithErrors).toContain("mode=idle");
    expect(statusWithErrors).toContain("errors=4 (console=1, page=1, network=2)");

    const statusClean = formatSidebarBrowserCompactOutput("status", {
      tabKey: "collab:1",
      controlMode: "idle",
      rev: "r5",
      actionSeq: 4,
      errorCounts: { console: 0, page: 0, network: 0 },
    });
    expect(statusClean).toContain("errors=0");

    // Pending dialog banners across run / dialog / snapshot / screenshot / status and help text
    const pendingDialog = {
      type: "prompt",
      message: "Enter code",
      defaultValue: "1234",
      openedAt: 1000,
    };
    const runWithDialog = formatSidebarBrowserCompactOutput("run", {
      tabKey: "collab:1",
      completedSteps: 1,
      totalSteps: 1,
      pendingDialog,
    });
    expect(runWithDialog).toContain('[PENDING DIALOG] prompt: "Enter code" default="1234"');

    const dialogHandled = formatSidebarBrowserCompactOutput("dialog", {
      tabKey: "collab:1",
      action: "accept",
      handledDialog: { type: "confirm", message: "Continue?", defaultValue: "", openedAt: 1000 },
      url: "http://localhost:3000/",
    });
    expect(dialogHandled).toContain("dialog=accept");
    expect(dialogHandled).toContain("handled=confirm");

    const shotBlocked = formatSidebarBrowserCompactOutput("screenshot", {
      tabKey: "collab:1",
      blockedByDialog: true,
      pendingDialog,
      message: "Page is paused by a native prompt dialog",
    });
    expect(shotBlocked).toContain("[PENDING DIALOG] prompt:");
    expect(shotBlocked).toContain("Page is paused");

    const statusWithDialog = formatSidebarBrowserCompactOutput("status", {
      tabKey: "collab:1",
      controlMode: "idle",
      pendingDialog,
    });
    expect(statusWithDialog).toContain("[PENDING DIALOG] prompt:");

    const runWithOpenedTabs = formatSidebarBrowserCompactOutput("run", {
      tabKey: "collab:orig",
      url: "http://127.0.0.1:3000/windows",
      completedSteps: 1,
      totalSteps: 1,
      openedTabs: [
        {
          tabKey: "collab:popup-1",
          url: "http://127.0.0.1:3000/windows/new",
          title: "New Window",
        },
      ],
    });
    expect(runWithOpenedTabs).toContain(
      '[OPENED TABS] collab:popup-1 http://127.0.0.1:3000/windows/new "New Window" (use --tab collab:popup-1 to switch)',
    );

    expect(sidebarBrowserCliHelp(undefined)).toContain("--no-snapshot");
    expect(sidebarBrowserCliHelp("open", ["--help"])).toContain("--no-snapshot");
    expect(sidebarBrowserCliHelp("dialog", ["--help"])).toContain("accept [text] | dismiss");
    expect(sidebarBrowserCliHelp("run", ["--help"])).toContain('"action":"select"');
    expect(sidebarBrowserCliHelp("run", ["--help"])).toContain('"action":"drag"');
    expect(sidebarBrowserCliHelp("run", ["--help"])).toContain('"for":"response"');
    expect(sidebarBrowserCliHelp("run-code", ["--help"])).toContain("--settle-ms");
    expect(sidebarBrowserCliHelp("run-code", ["--help"])).toContain("path | out");
    expect(sidebarBrowserCliHelp("run-code", ["--help"])).toContain("120000");
    expect(sidebarBrowserCliHelp("run-code", ["--help"])).toContain("dragTo(target, opts?)");
    expect(sidebarBrowserCliHelp("run-code", ["--help"])).toContain("--no-snapshot");
    expect(sidebarBrowserCliHelp("run-code", ["--help"])).toContain("screenshot(opts?)");
    expect(sidebarBrowserCliHelp("run-code", ["--help"])).toContain("setViewport");
    expect(sidebarBrowserCliHelp("run-code", ["--help"])).toContain("waitForFunction");
    expect(sidebarBrowserCliHelp("run-code", ["--help"])).toContain("allInnerTexts()");
    expect(sidebarBrowserCliHelp("run-code", ["--help"])).toContain("6000ms");

    // run-code with --no-snapshot omits redundant snapshot section while preserving error radar, dialog, openedTabs, and result
    const { snapshot: _droppedSnap, ...obsWithoutSnapshot } = sharedObservation;
    const runCodeNoSnap = formatSidebarBrowserCompactOutput("run-code", {
      tabKey: "collab:1",
      url: "http://localhost:3000/settings",
      result: { shots: 2 },
      pendingDialog,
      openedTabs: [
        {
          tabKey: "collab:popup-2",
          url: "http://localhost:3000/popup",
          title: "Popup",
        },
      ],
      observation: obsWithoutSnapshot,
    });
    expect(runCodeNoSnap.trim().split("\n")[0]).toMatch(/^\[ERRORS DETECTED\]/u);
    expect(runCodeNoSnap).toContain("HTTP 503");
    expect(runCodeNoSnap).toContain("[PAGEERROR]");
    expect(runCodeNoSnap).toContain("[CONSOLE.ERROR]");
    expect(runCodeNoSnap).toContain("[PENDING DIALOG]");
    expect(runCodeNoSnap).toContain("[OPENED TABS] collab:popup-2");
    expect(runCodeNoSnap).toContain('result: {"shots":2}');
    expect(runCodeNoSnap).not.toContain("snapshot (");
    expect(runCodeNoSnap).not.toContain("snapshotFile:");

    const openNoSnap = formatSidebarBrowserCompactOutput("open", {
      tabKey: "collab:1",
      url: "http://localhost:3000/settings",
      observation: obsWithoutSnapshot,
    });
    expect(openNoSnap.trim().split("\n")[0]).toMatch(/^\[ERRORS DETECTED\]/u);
    expect(openNoSnap).toContain("tab=collab:1 url=http://localhost:3000/settings rev=r4");
    expect(openNoSnap).not.toContain("snapshot (");
    expect(openNoSnap).not.toContain("snapshotFile:");
  });

  it("materializes cross-host inlineFile artifacts safely and blocks path traversal", async () => {
    const tempRoot = await makeTempDir("ch-sb-inline-");
    const pngBytes = Buffer.from("fake-png-bytes");

    const output = await runSidebarBrowserCli({
      command: "screenshot",
      arguments: ["--tab", "collab:abc/1"],
      tempRoot,
      request: async () => ({
        ok: true,
        value: { tabKey: "collab:abc/1", viewport: { width: 390, height: 844 }, fullPage: false },
        inlineFile: {
          name: "shot-1.png",
          encoding: "base64",
          content: pngBytes.toString("base64"),
          mediaType: "image/png",
        },
      }),
    });

    const expectedPath = path.join(tempRoot, "codexhost-browser", "collab_abc_1", "shot-1.png");
    expect(output).toContain(`screenshot: ${expectedPath}`);
    expect(await readFile(expectedPath)).toEqual(pngBytes);

    // Path traversal payloads MUST be rejected
    for (const badName of [
      "../escape.png",
      "..\\escape.png",
      "nested/file.png",
      "/etc/passwd",
      "C:evil.png",
      "bad\u0000name.png",
      "..",
    ]) {
      await expect(
        materializeSidebarBrowserInlineFiles({
          files: [{ name: badName, encoding: "utf8", content: "pwn" }],
          tabKey: "collab:1",
          tempRoot,
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
  });

  it("enriches key browser error codes with actionable hints and routes through delegation-cli", async () => {
    for (const code of [
      "USER_TOOK_OVER",
      "USER_IN_CONTROL",
      "TAB_CLOSED",
      "STALE_AFTER_HANDOFF",
      "SIDEBAR_BROWSER_UNAVAILABLE",
    ] as const) {
      await expect(
        runSidebarBrowserCli({
          command: "status",
          arguments: [],
          request: async () => {
            throw new SidebarBrowserBridgeClientError(code, "raw error");
          },
        }),
      ).rejects.toMatchObject({
        code,
        details: { hint: expect.any(String) },
      });
    }

    // End-to-end via runDelegationCli(["browser", "--help"]) and command dispatch
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let outText = "";
    let errText = "";
    stdout.on("data", (chunk) => {
      outText += chunk.toString("utf8");
    });
    stderr.on("data", (chunk) => {
      errText += chunk.toString("utf8");
    });

    const helpExit = await runDelegationCli({
      arguments: ["browser", "--help"],
      output: stdout,
      diagnosticOutput: stderr,
    });
    expect(helpExit).toBe(0);
    expect(outText).toContain("codexhost browser open");
    expect(outText).toContain("codexhost browser run-code");
    expect(errText).toBe("");

    // Error response through delegation-cli writes structured JSON with hint to stderr
    outText = "";
    errText = "";
    const errExit = await runDelegationCli({
      arguments: ["browser", "status"],
      environment: {
        CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:49999",
        CODEXHOST_RUNTIME_TOKEN: "tok",
        CODEXHOST_THREAD_ID: "t1",
      },
      output: stdout,
      diagnosticOutput: stderr,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: { code: "SIDEBAR_BROWSER_UNAVAILABLE", message: "No active web-server" },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    });
    expect(errExit).toBe(1);
    const parsedErr = JSON.parse(errText) as {
      error: { code: string; details?: { hint?: string } };
    };
    expect(parsedErr.error.code).toBe("SIDEBAR_BROWSER_UNAVAILABLE");
    expect(parsedErr.error.details?.hint).toContain("CodexHost Web");
  });

  it("parses browser handoff --reason, validates missing reason, and formats compact output", async () => {
    expect(sidebarBrowserCliHelp(undefined)).toContain("codexhost browser handoff --reason");
    expect(sidebarBrowserCliHelp("handoff", ["--help"])).toContain("--reason <text>");

    const parsed = await parseSidebarBrowserCommand({
      command: "handoff",
      arguments: ["--tab", "collab:auth", "--reason", "Sign in to GitHub"],
    });
    expect(parsed).toEqual({
      command: "handoff",
      params: { tabKey: "collab:auth", reason: "Sign in to GitHub" },
      format: "compact",
    });

    await expect(
      parseSidebarBrowserCommand({ command: "handoff", arguments: [] }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    await expect(
      parseSidebarBrowserCommand({ command: "handoff", arguments: ["--reason", "   "] }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    await expect(
      parseSidebarBrowserCommand({ command: "handoff", arguments: ["extra", "--reason", "login"] }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    const compact = formatSidebarBrowserCompactOutput("handoff", {
      tabKey: "collab:auth",
      controlMode: "awaiting_user",
      reason: "Sign in to GitHub",
      url: "https://github.com/login",
    });
    expect(compact).toContain("tab=collab:auth");
    expect(compact).toContain("mode=awaiting_user");
    expect(compact).toContain('reason="Sign in to GitHub"');
    expect(compact).toContain("url=https://github.com/login");
  });
});
