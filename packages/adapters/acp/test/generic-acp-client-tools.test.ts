import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CreateElicitationRequest } from "@agentclientprotocol/sdk";
import type { HostApprovalInteraction } from "@codexhost/harness-adapter";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, test, vi } from "vitest";
import { GenericAcpClientFs } from "../src/generic-acp-client-fs.js";
import { GenericAcpClientTerminals } from "../src/generic-acp-client-terminal.js";
import { GenericAcpError } from "../src/generic-acp-errors.js";
import {
  buildAcpPromptBlocks,
  createEmbeddedResourceBlock,
  createResourceLinkBlock,
} from "../src/generic-acp-prompt-blocks.js";
import {
  ElicitationCompletionTracker,
  URL_ELICITATION_ACTIONS,
  projectUrlElicitation,
  requestUrlElicitation,
  validateElicitationUrl,
} from "../src/generic-acp-url-elicitation.js";

const tempDirs: string[] = [];
const terminalManagers: GenericAcpClientTerminals[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (terminalManagers.length > 0) {
    const manager = terminalManagers.pop()!;
    await manager.closeAll();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("GenericAcpClientFs", () => {
  test("reads and writes UTF-8 files inside authorized roots and slices 1-based lines", async () => {
    const workspace = await makeTempDir("acp-fs-ws-");
    const extraDir = await makeTempDir("acp-fs-extra-");
    const fsClient = new GenericAcpClientFs({ roots: [workspace, extraDir] });

    const nestedFile = path.join(workspace, "nested", "dir", "sample.txt");
    const content = "alpha\nbeta\ngamma\ndelta\n";
    await expect(
      fsClient.writeTextFile({ sessionId: "s1", path: nestedFile, content }),
    ).resolves.toEqual({});

    await expect(fsClient.readTextFile({ sessionId: "s1", path: nestedFile })).resolves.toEqual({
      content,
    });

    await expect(
      fsClient.readTextFile({ sessionId: "s1", path: nestedFile, line: 2, limit: 2 }),
    ).resolves.toEqual({ content: "beta\ngamma" });

    await expect(
      fsClient.readTextFile({ sessionId: "s1", path: nestedFile, line: 3 }),
    ).resolves.toEqual({ content: "gamma\ndelta" });

    await expect(
      fsClient.readTextFile({ sessionId: "s1", path: nestedFile, limit: 1 }),
    ).resolves.toEqual({ content: "alpha" });

    await expect(
      fsClient.readTextFile({ sessionId: "s1", path: nestedFile, line: 10, limit: 2 }),
    ).resolves.toEqual({ content: "" });

    await expect(
      fsClient.readTextFile({ sessionId: "s1", path: nestedFile, line: 1, limit: 0 }),
    ).resolves.toEqual({ content: "" });

    await expect(
      fsClient.readTextFile({ sessionId: "s1", path: nestedFile, line: 0 }),
    ).rejects.toThrow(/positive integer/u);

    const extraFile = path.join(extraDir, "notes.md");
    await fsClient.writeTextFile({ sessionId: "s1", path: extraFile, content: "extra root ok" });
    await expect(fsClient.readTextFile({ sessionId: "s1", path: extraFile })).resolves.toEqual({
      content: "extra root ok",
    });
  });

  test("rejects relative paths, NUL bytes, and ../ workspace escapes", async () => {
    const parent = await makeTempDir("acp-fs-escape-");
    const workspace = path.join(parent, "workspace");
    await mkdir(workspace);
    const outsideFile = path.join(parent, "secret.txt");
    await writeFile(outsideFile, "top-secret", "utf8");

    const fsClient = new GenericAcpClientFs({ roots: [workspace] });

    await expect(
      fsClient.readTextFile({ sessionId: "s1", path: "relative/file.txt" }),
    ).rejects.toThrow(/absolute path/u);

    await expect(
      fsClient.readTextFile({ sessionId: "s1", path: `${workspace}/bad\0.txt` }),
    ).rejects.toThrow(/NUL/u);

    await expect(
      fsClient.readTextFile({
        sessionId: "s1",
        path: `${workspace}${path.sep}..${path.sep}secret.txt`,
      }),
    ).rejects.toThrow(/escape|outside/iu);

    await expect(
      fsClient.writeTextFile({
        sessionId: "s1",
        path: `${workspace}${path.sep}sub${path.sep}..${path.sep}..${path.sep}pwn.txt`,
        content: "nope",
      }),
    ).rejects.toThrow(/escape|outside/iu);

    await expect(fsClient.readTextFile({ sessionId: "s1", path: outsideFile })).rejects.toThrow(
      /outside/iu,
    );
  });

  test("rejects symlink escapes on read and write (including dangling symlinks)", async () => {
    const parent = await makeTempDir("acp-fs-symlink-");
    const workspace = path.join(parent, "workspace");
    const outside = path.join(parent, "outside");
    await mkdir(workspace);
    await mkdir(outside);

    const outsideSecret = path.join(outside, "secret.txt");
    await writeFile(outsideSecret, "secret-data", "utf8");

    const escapingFileLink = path.join(workspace, "link-file.txt");
    await symlink(outsideSecret, escapingFileLink);

    const escapingDirLink = path.join(workspace, "link-dir");
    await symlink(outside, escapingDirLink);

    const danglingEscape = path.join(workspace, "dangling.txt");
    await symlink(path.join(outside, "created-via-dangling.txt"), danglingEscape);

    const insideTarget = path.join(workspace, "real-inside.txt");
    await writeFile(insideTarget, "inside-ok", "utf8");
    const insideLink = path.join(workspace, "link-inside.txt");
    await symlink(insideTarget, insideLink);

    const fsClient = new GenericAcpClientFs({ roots: [workspace] });

    await expect(
      fsClient.readTextFile({ sessionId: "s1", path: escapingFileLink }),
    ).rejects.toThrow(/outside|escape/iu);

    await expect(
      fsClient.readTextFile({
        sessionId: "s1",
        path: path.join(escapingDirLink, "secret.txt"),
      }),
    ).rejects.toThrow(/outside|escape/iu);

    await expect(
      fsClient.writeTextFile({
        sessionId: "s1",
        path: escapingFileLink,
        content: "overwrite attempt",
      }),
    ).rejects.toThrow(/outside|escape/iu);

    await expect(
      fsClient.writeTextFile({
        sessionId: "s1",
        path: danglingEscape,
        content: "dangling write attempt",
      }),
    ).rejects.toThrow(/outside|escape/iu);

    await expect(
      fsClient.writeTextFile({
        sessionId: "s1",
        path: path.join(escapingDirLink, "sub", "escape.txt"),
        content: "dir link write attempt",
      }),
    ).rejects.toThrow(/outside|escape/iu);

    // Ensure outside file remained untouched and dangling target was not created.
    expect(await readFile(outsideSecret, "utf8")).toBe("secret-data");
    await expect(
      readFile(path.join(outside, "created-via-dangling.txt"), "utf8"),
    ).rejects.toThrow();

    // Symlink resolving strictly inside authorized roots remains permitted.
    await expect(fsClient.readTextFile({ sessionId: "s1", path: insideLink })).resolves.toEqual({
      content: "inside-ok",
    });
  });

  test("enforces maxReadBytes and maxWriteBytes caps", async () => {
    const workspace = await makeTempDir("acp-fs-limit-");
    const fsClient = new GenericAcpClientFs({
      roots: [workspace],
      maxReadBytes: 16,
      maxWriteBytes: 12,
    });

    const bigFile = path.join(workspace, "big.txt");
    await writeFile(bigFile, "0123456789abcdefX", "utf8"); // 17 bytes

    await expect(fsClient.readTextFile({ sessionId: "s1", path: bigFile })).rejects.toThrow(
      /maximum readable size/u,
    );

    const smallFile = path.join(workspace, "small.txt");
    await expect(
      fsClient.writeTextFile({ sessionId: "s1", path: smallFile, content: "1234567890123" }),
    ).rejects.toThrow(/maximum writable size/u);

    await expect(
      fsClient.writeTextFile({ sessionId: "s1", path: smallFile, content: "123456789012" }),
    ).resolves.toEqual({});
    await expect(fsClient.readTextFile({ sessionId: "s1", path: smallFile })).resolves.toEqual({
      content: "123456789012",
    });
  });
});

describe("GenericAcpClientTerminals", () => {
  test("runs real node commands, captures combined output and exit codes, and strips CODEXHOST_* env", async () => {
    const workspace = await makeTempDir("acp-term-ws-");
    const extraDir = await makeTempDir("acp-term-extra-");
    const manager = new GenericAcpClientTerminals({
      cwd: workspace,
      additionalDirectories: [extraDir],
      environment: {
        ...process.env,
        CODEXHOST_SECRET_TOKEN: "must-not-leak",
        SAFE_BASE_VAR: "visible-base",
      },
    });
    terminalManagers.push(manager);

    const created = await manager.createTerminal({
      sessionId: "s1",
      command: process.execPath,
      args: [
        "-e",
        [
          'process.stdout.write("out:" + (process.env.CODEXHOST_SECRET_TOKEN ?? "stripped") + "|");',
          'process.stdout.write(process.env.SAFE_BASE_VAR + "|" + process.env.CUSTOM_FLAG + "\\n");',
          'process.stderr.write("err:line\\n");',
          "process.exit(3);",
        ].join(""),
      ],
      env: [{ name: "CUSTOM_FLAG", value: "from-request" }],
    });

    const exit = await manager.waitForTerminalExit({
      sessionId: "s1",
      terminalId: created.terminalId,
    });
    expect(exit).toEqual({ exitCode: 3, signal: null });

    const out = await manager.terminalOutput({
      sessionId: "s1",
      terminalId: created.terminalId,
    });
    expect(out.truncated).toBe(false);
    expect(out.exitStatus).toEqual({ exitCode: 3, signal: null });
    expect(out.output).toContain("out:stripped|visible-base|from-request");
    expect(out.output).toContain("err:line");

    // Wrong sessionId cannot access another session's terminal.
    await expect(
      manager.terminalOutput({ sessionId: "s-other", terminalId: created.terminalId }),
    ).rejects.toThrow(/Unknown terminal ID/u);

    // Authorized additionalDirectory is allowed as cwd.
    const extraCreated = await manager.createTerminal({
      sessionId: "s1",
      cwd: extraDir,
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.cwd())"],
    });
    await manager.waitForTerminalExit({ sessionId: "s1", terminalId: extraCreated.terminalId });
    const extraOut = await manager.terminalOutput({
      sessionId: "s1",
      terminalId: extraCreated.terminalId,
    });
    expect(extraOut.output).toContain(path.basename(extraDir));
  });

  test("head-truncates multibyte UTF-8 (Chinese & Emoji) on valid character boundaries without U+FFFD", async () => {
    const workspace = await makeTempDir("acp-term-utf8-");
    const manager = new GenericAcpClientTerminals({
      cwd: workspace,
      environment: process.env,
    });
    terminalManagers.push(manager);

    // Each Chinese char is 3 bytes, each Emoji is 4 bytes; test several tight limits that land mid-codepoint.
    const payload = "你好世界🎉🚀测试结束";
    for (const outputByteLimit of [7, 8, 9, 10, 11, 13, 14]) {
      const { terminalId } = await manager.createTerminal({
        sessionId: "s1",
        command: process.execPath,
        args: ["-e", `process.stdout.write(${JSON.stringify(payload)})`],
        outputByteLimit,
      });
      await manager.waitForTerminalExit({ sessionId: "s1", terminalId });
      const res = await manager.terminalOutput({ sessionId: "s1", terminalId });
      expect(res.truncated).toBe(true);
      expect(res.output).not.toContain("\uFFFD");
      expect(Buffer.byteLength(res.output, "utf8")).toBeLessThanOrEqual(outputByteLimit);
      expect(payload.endsWith(res.output)).toBe(true);
      await manager.releaseTerminal({ sessionId: "s1", terminalId });
    }
  });

  test("supports killTerminal (retaining ID), releaseTerminal (invalidating ID), and closeAll cleanup", async () => {
    const workspace = await makeTempDir("acp-term-life-");
    const manager = new GenericAcpClientTerminals({
      cwd: workspace,
      environment: process.env,
      maxTerminals: 2,
    });
    terminalManagers.push(manager);

    const longRunningArgs = [
      "-e",
      'process.stdout.write("ready\\n"); setInterval(() => {}, 60000);',
    ];
    const first = await manager.createTerminal({
      sessionId: "s1",
      command: process.execPath,
      args: longRunningArgs,
    });
    const second = await manager.createTerminal({
      sessionId: "s1",
      command: process.execPath,
      args: longRunningArgs,
    });

    // Third terminal exceeds maxTerminals=2.
    await expect(
      manager.createTerminal({
        sessionId: "s1",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      }),
    ).rejects.toThrow(/Maximum concurrent terminals/u);

    // killTerminal terminates the process but keeps terminalId queryable.
    await expect(
      manager.killTerminal({ sessionId: "s1", terminalId: first.terminalId }),
    ).resolves.toEqual({});
    const firstExit = await manager.waitForTerminalExit({
      sessionId: "s1",
      terminalId: first.terminalId,
    });
    expect(firstExit.exitCode !== null || firstExit.signal !== null).toBe(true);
    const firstOut = await manager.terminalOutput({
      sessionId: "s1",
      terminalId: first.terminalId,
    });
    expect(firstOut.exitStatus).toBeDefined();

    // releaseTerminal frees the slot and invalidates the ID.
    await expect(
      manager.releaseTerminal({ sessionId: "s1", terminalId: first.terminalId }),
    ).resolves.toEqual({});
    await expect(
      manager.terminalOutput({ sessionId: "s1", terminalId: first.terminalId }),
    ).rejects.toThrow(/Unknown terminal ID/u);

    // closeAll is idempotent and cleans up remaining active terminals.
    expect(manager.activeCount).toBe(1);
    await Promise.all([manager.closeAll(), manager.closeAll()]);
    expect(manager.activeCount).toBe(0);
    await expect(
      manager.terminalOutput({ sessionId: "s1", terminalId: second.terminalId }),
    ).rejects.toThrow(/Unknown terminal ID/u);
    await expect(
      manager.createTerminal({
        sessionId: "s1",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      }),
    ).rejects.toThrow(/closed/iu);
  });

  test("rejects escaping cwd (.. and symlink) and forbidden env variable overrides", async () => {
    const parent = await makeTempDir("acp-term-jail-");
    const workspace = path.join(parent, "workspace");
    const outside = path.join(parent, "outside");
    await mkdir(workspace);
    await mkdir(outside);
    const symlinkDir = path.join(workspace, "outside-link");
    await symlink(outside, symlinkDir);

    const manager = new GenericAcpClientTerminals({
      cwd: workspace,
      environment: process.env,
    });
    terminalManagers.push(manager);

    await expect(
      manager.createTerminal({
        sessionId: "s1",
        cwd: `${workspace}${path.sep}..${path.sep}outside`,
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      }),
    ).rejects.toThrow(/escape|outside/iu);

    await expect(
      manager.createTerminal({
        sessionId: "s1",
        cwd: symlinkDir,
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      }),
    ).rejects.toThrow(/escape|outside/iu);

    for (const badEnvName of [
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "CODEXHOST_TOKEN",
      "NODE_OPTIONS",
      "ELECTRON_RUN_AS_NODE",
    ]) {
      await expect(
        manager.createTerminal({
          sessionId: "s1",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          env: [{ name: badEnvName, value: "evil" }],
        }),
      ).rejects.toThrow(/forbidden/iu);
    }
  });
});

describe("buildAcpPromptBlocks", () => {
  const pngDataUrl = "data:image/png;base64,iVBORw0KGgo=";
  const wavDataUrl = "data:audio/wav;base64,UklGRg==";

  test("builds text, image, audio, resource_link, and embedded resource blocks when capabilities are enabled", () => {
    const linkBlock = createResourceLinkBlock("file:///repo/README.md", "README.md", {
      mimeType: "text/markdown",
      description: "Project overview",
      size: 1024,
    });
    const textResource = createEmbeddedResourceBlock("file:///repo/a.ts", "export const x = 1;", {
      mimeType: "text/typescript",
    });
    const blobResource = createEmbeddedResourceBlock(
      "file:///repo/icon.bin",
      { blob: new Uint8Array([1, 2, 3, 4]) },
      { mimeType: "application/octet-stream" },
    );

    const blocks = buildAcpPromptBlocks(
      [
        { type: "text", text: "Analyze these inputs" },
        { type: "text", text: pngDataUrl },
        { type: "text", text: wavDataUrl },
        linkBlock,
        textResource,
        blobResource,
      ],
      { image: true, audio: true, embeddedContext: true },
    );

    expect(blocks).toEqual([
      { type: "text", text: "Analyze these inputs" },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
      {
        type: "resource_link",
        uri: "file:///repo/README.md",
        name: "README.md",
        mimeType: "text/markdown",
        description: "Project overview",
        size: 1024,
      },
      {
        type: "resource",
        resource: {
          uri: "file:///repo/a.ts",
          text: "export const x = 1;",
          mimeType: "text/typescript",
        },
      },
      {
        type: "resource",
        resource: {
          uri: "file:///repo/icon.bin",
          blob: "AQIDBA==",
          mimeType: "application/octet-stream",
        },
      },
    ]);
  });

  test("strictly gates image, audio, and embedded resource blocks while allowing baseline text and resource_link", () => {
    const link = createResourceLinkBlock("file:///repo/main.ts", "main.ts");
    expect(buildAcpPromptBlocks([{ type: "text", text: "Plain prompt" }, link], {})).toEqual([
      { type: "text", text: "Plain prompt" },
      { type: "resource_link", uri: "file:///repo/main.ts", name: "main.ts" },
    ]);

    try {
      buildAcpPromptBlocks([{ type: "text", text: pngDataUrl }], { image: false });
      expect.unreachable("should have rejected unsupported image");
    } catch (error) {
      expect(error).toBeInstanceOf(GenericAcpError);
      expect((error as GenericAcpError).code).toBe("unsupported");
    }

    try {
      buildAcpPromptBlocks([{ type: "text", text: wavDataUrl }], undefined);
      expect.unreachable("should have rejected unsupported audio");
    } catch (error) {
      expect(error).toBeInstanceOf(GenericAcpError);
      expect((error as GenericAcpError).code).toBe("unsupported");
    }

    const embedded = createEmbeddedResourceBlock("file:///repo/a.ts", { text: "hello" });
    try {
      buildAcpPromptBlocks([embedded], { embeddedContext: false });
      expect.unreachable("should have rejected unsupported embeddedContext");
    } catch (error) {
      expect(error).toBeInstanceOf(GenericAcpError);
      expect((error as GenericAcpError).code).toBe("unsupported");
    }

    try {
      createEmbeddedResourceBlock("file:///repo/a.ts", "hello", {
        promptCapabilities: { embeddedContext: false },
      });
      expect.unreachable("should have rejected embeddedContext at construction time");
    } catch (error) {
      expect(error).toBeInstanceOf(GenericAcpError);
      expect((error as GenericAcpError).code).toBe("unsupported");
    }
  });
});

describe("URL Elicitation projection and ElicitationCompletionTracker", () => {
  const context = { turnId: hostTurnIdSchema.parse("turn-url-1") };

  const makeUrlRequest = (url: string, elicitationId = "elic-1"): CreateElicitationRequest => ({
    sessionId: "s1",
    mode: "url",
    elicitationId,
    url,
    message: "Complete OAuth sign-in in your browser",
  });

  test("handles accept (with openLocalUrl), decline, cancel, and loopback HTTP URLs", async () => {
    const opened: string[] = [];
    const openLocalUrl = vi.fn((url: string) => {
      opened.push(url);
    });

    const httpsRequest = makeUrlRequest("https://auth.example.com/authorize?state=abc");
    const acceptResult = await requestUrlElicitation(httpsRequest, context, {
      openLocalUrl,
      present: async (interaction) => {
        expect(interaction.type).toBe("approval");
        expect(interaction.title).toContain("auth.example.com");
        expect(interaction.description).toContain("Complete OAuth sign-in");
        return { type: "approval", actionId: URL_ELICITATION_ACTIONS.accept };
      },
    });
    expect(acceptResult).toEqual({ action: "accept" });
    expect(opened).toEqual(["https://auth.example.com/authorize?state=abc"]);

    const declineResult = await requestUrlElicitation(httpsRequest, context, {
      openLocalUrl,
      present: async () => ({ type: "approval", actionId: URL_ELICITATION_ACTIONS.decline }),
    });
    expect(declineResult).toEqual({ action: "decline" });
    expect(openLocalUrl).toHaveBeenCalledTimes(1);

    const cancelResult = await requestUrlElicitation(httpsRequest, context, {
      openLocalUrl,
      present: async () => ({ type: "approval", actionId: URL_ELICITATION_ACTIONS.cancel }),
    });
    expect(cancelResult).toEqual({ action: "cancel" });
    expect(openLocalUrl).toHaveBeenCalledTimes(1);

    // Loopback http://127.0.0.1 and http://localhost are allowed.
    expect(validateElicitationUrl("http://127.0.0.1:8787/callback").host).toBe("127.0.0.1:8787");
    expect(validateElicitationUrl("http://localhost:3000/login").host).toBe("localhost:3000");
  });

  test("blocks javascript:, file:, non-loopback http:, and credential-bearing URLs", async () => {
    const present = vi.fn();
    const openLocalUrl = vi.fn();

    for (const badUrl of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "http://example.com/oauth",
      "https://user:secret@example.com/oauth",
      "https://token@example.com/oauth",
      "data:text/html,<script>alert(1)</script>",
    ]) {
      expect(() => validateElicitationUrl(badUrl)).toThrow(GenericAcpError);
      await expect(
        requestUrlElicitation(makeUrlRequest(badUrl), context, { present, openLocalUrl }),
      ).rejects.toThrow(GenericAcpError);
    }

    const formRequest: CreateElicitationRequest = {
      sessionId: "s1",
      mode: "form",
      message: "Not a url elicitation",
      requestedSchema: {
        type: "object",
        properties: { name: { type: "string" } },
      },
    };
    expect(() => projectUrlElicitation(formRequest, context)).toThrow(GenericAcpError);
    expect(present).not.toHaveBeenCalled();
    expect(openLocalUrl).not.toHaveBeenCalled();
  });

  test("ElicitationCompletionTracker auto-finishes pending elicitations on completeElicitation", async () => {
    const tracker = new ElicitationCompletionTracker();
    const openLocalUrl = vi.fn();
    const completedCards: HostApprovalInteraction[] = [];
    const userWaiter = Promise.withResolvers<{ type: "approval"; actionId: string } | undefined>();

    const pending = requestUrlElicitation(
      makeUrlRequest("https://login.example.com/device", "elic-auto-42"),
      context,
      {
        tracker,
        openLocalUrl,
        onComplete: (interaction) => completedCards.push(interaction),
        present: () => userWaiter.promise,
      },
    );

    // Wait a microtask so tracking is active.
    await Promise.resolve();
    expect(tracker.has("elic-auto-42")).toBe(true);
    expect(tracker.size).toBe(1);

    // Unrelated completion notification is ignored.
    expect(tracker.complete({ elicitationId: "elic-unknown" })).toBe(false);
    expect(tracker.size).toBe(1);

    // Matching completion notification auto-finishes the pending interaction.
    expect(tracker.complete({ elicitationId: "elic-auto-42" })).toBe(true);
    await expect(pending).resolves.toEqual({ action: "accept" });
    expect(tracker.size).toBe(0);
    expect(completedCards).toHaveLength(1);
    expect(completedCards[0]?.title).toContain("login.example.com");

    // Late user response after auto-completion must not trigger openLocalUrl.
    userWaiter.resolve({ type: "approval", actionId: URL_ELICITATION_ACTIONS.accept });
    await Promise.resolve();
    expect(openLocalUrl).not.toHaveBeenCalled();
  });

  test("writeTextFile rejects nonexistent/../escape symlink traversal and terminal enforces concurrency, cap, and separate UTF-8 streams", async () => {
    const workspace = await makeTempDir("codexhost-acp-sec-ws-");
    const outside = await makeTempDir("codexhost-acp-sec-out-");
    const outsideFile = path.join(outside, "target.txt");
    await writeFile(outsideFile, "untouched", "utf8");
    const fsClient = new GenericAcpClientFs({ roots: [workspace] });

    if (process.platform !== "win32") {
      await symlink(outsideFile, path.join(workspace, "escape"));
      await expect(
        fsClient.writeTextFile({
          sessionId: "s1",
          path: path.join(workspace, "nonexistent", "..", "escape"),
          content: "pwned",
        }),
      ).rejects.toThrow();
      expect(await readFile(outsideFile, "utf8")).toBe("untouched");
    }

    // Concurrent createTerminal calls cannot bypass maxTerminals=1, and COMSPEC is forbidden.
    const terminals = new GenericAcpClientTerminals({
      cwd: workspace,
      environment: process.env,
      maxTerminals: 1,
      maxOutputByteLimit: 128,
    });
    try {
      await expect(
        terminals.createTerminal({
          sessionId: "s1",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          env: [{ name: "ComSpec", value: "C:\\evil.exe" }],
        }),
      ).rejects.toThrow(/forbidden/iu);

      const [r1, r2] = await Promise.allSettled([
        terminals.createTerminal({
          sessionId: "s1",
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 2000)"],
        }),
        terminals.createTerminal({
          sessionId: "s1",
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 2000)"],
        }),
      ]);
      expect([r1.status, r2.status].filter((s) => s === "fulfilled")).toHaveLength(1);
      expect([r1.status, r2.status].filter((s) => s === "rejected")).toHaveLength(1);

      // Clean up slot, then verify outputByteLimit is clamped to maxOutputByteLimit (128).
      const id = (
        r1.status === "fulfilled"
          ? r1.value
          : (r2 as PromiseFulfilledResult<{ terminalId: string }>).value
      ).terminalId;
      await terminals.releaseTerminal({ sessionId: "s1", terminalId: id });

      const capped = await terminals.createTerminal({
        sessionId: "s1",
        command: process.execPath,
        args: ["-e", "process.stdout.write('x'.repeat(1000))"],
        outputByteLimit: 10 * 1024 * 1024,
      });
      await terminals.waitForTerminalExit({ sessionId: "s1", terminalId: capped.terminalId });
      const out = await terminals.terminalOutput({
        sessionId: "s1",
        terminalId: capped.terminalId,
      });
      expect(out.truncated).toBe(true);
      expect(Buffer.byteLength(out.output, "utf8")).toBeLessThanOrEqual(128);
    } finally {
      await terminals.closeAll();
    }
  });
});
