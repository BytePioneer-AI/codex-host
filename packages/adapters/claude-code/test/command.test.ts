import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { claudeCliInvocation, resolveClaudeCodeExecutable } from "../src/command.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function fakeExecutable(): { directory: string; executable: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-claude-adapter-"));
  directories.push(directory);
  const executable = path.join(directory, process.platform === "win32" ? "claude.exe" : "claude");
  fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  return { directory, executable };
}

describe("Claude Code executable resolution", () => {
  it("uses an explicit command", () => {
    const { executable } = fakeExecutable();
    expect(
      resolveClaudeCodeExecutable({ command: executable, environment: {}, platform: "darwin" }),
    ).toBe(executable);
  });

  it("resolves from PATH", () => {
    const { directory, executable } = fakeExecutable();
    expect(
      resolveClaudeCodeExecutable({
        environment: { PATH: directory, PATHEXT: ".exe" },
        platform: process.platform,
      }),
    ).toBe(executable);
  });

  it("discovers another PATH installation when the previous executable is removed", () => {
    const first = fakeExecutable();
    const second = fakeExecutable();
    const input = {
      environment: {
        PATH: [first.directory, second.directory].join(path.delimiter),
        PATHEXT: ".exe",
      },
      platform: process.platform,
    };

    expect(resolveClaudeCodeExecutable(input)).toBe(first.executable);
    fs.unlinkSync(first.executable);
    expect(resolveClaudeCodeExecutable(input)).toBe(second.executable);
  });

  it("keeps an explicit environment override authoritative even when PATH has Claude", () => {
    const first = fakeExecutable();
    const second = fakeExecutable();
    const input = {
      environment: {
        PATH: second.directory,
        PATHEXT: ".exe",
        CODEXHOST_CLAUDE_COMMAND: first.executable,
      },
      platform: process.platform,
    };

    expect(resolveClaudeCodeExecutable(input)).toBe(first.executable);
    fs.unlinkSync(first.executable);
    expect(() => resolveClaudeCodeExecutable(input)).toThrow("not installed");
  });

  it("resolves the Windows npm shim to Claude Code's native executable before falling back to cli.js", () => {
    const appData = String.raw`C:\Users\test\AppData\Roaming`;
    const shim = String.raw`C:\Users\test\AppData\Roaming\npm\claude.cmd`;
    const nativeExecutable = String.raw`C:\Users\test\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`;
    const jsEntry = String.raw`C:\Users\test\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\cli.js`;
    const shimContent = [
      "@ECHO off",
      'IF EXIST "%dp0%\\node.exe" (SET "_prog=%dp0%\\node.exe") ELSE (SET "_prog=node")',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
    ].join("\r\n");

    expect(
      resolveClaudeCodeExecutable(
        {
          environment: {
            APPDATA: appData,
            PATH: String.raw`C:\Users\test\AppData\Roaming\npm`,
            PATHEXT: ".CMD",
          },
          homeDirectory: String.raw`C:\Users\test`,
          platform: "win32",
        },
        {
          isExecutable: (candidate) =>
            candidate === shim || candidate === nativeExecutable || candidate === jsEntry,
          readFile: (file) => (file === shim ? shimContent : undefined),
        },
      ),
    ).toBe(nativeExecutable);
  });

  it("resolves a Windows npm JS claude.cmd shim to cli.js without picking node.exe", () => {
    const appData = String.raw`C:\Users\test\AppData\Roaming`;
    const shim = String.raw`C:\Users\test\AppData\Roaming\npm\claude.cmd`;
    const nodeExe = String.raw`C:\Users\test\AppData\Roaming\npm\node.exe`;
    const jsEntry = String.raw`C:\Users\test\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\cli.js`;
    const npmShim = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
    ].join("\r\n");

    expect(
      resolveClaudeCodeExecutable(
        {
          environment: { APPDATA: appData, PATH: "" },
          homeDirectory: String.raw`C:\Users\test`,
          platform: "win32",
        },
        {
          isExecutable: (candidate) =>
            candidate === shim || candidate === nodeExe || candidate === jsEntry,
          readFile: (file) => (file === shim ? npmShim : undefined),
        },
      ),
    ).toBe(jsEntry);
  });

  it.each([
    {
      label: "PNPM_HOME with %~dp0",
      environment: { PNPM_HOME: String.raw`D:\pnpm`, PATH: "" },
      shim: String.raw`D:\pnpm\claude.cmd`,
      jsEntry: String.raw`D:\pnpm\global\5\node_modules\@anthropic-ai\claude-code\cli.js`,
      content: [
        "@SETLOCAL",
        "@SET PATHEXT=%PATHEXT:;.JS;=;%",
        '@IF EXIST "%~dp0\\node.exe" (',
        '  "%~dp0\\node.exe"  "%~dp0\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
        ") ELSE (",
        '  node  "%~dp0\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
        ")",
      ].join("\r\n"),
    },
    {
      label: "LOCALAPPDATA\\pnpm with %dp0%",
      environment: {
        LOCALAPPDATA: String.raw`C:\Users\test\AppData\Local`,
        PATH: "",
      },
      shim: String.raw`C:\Users\test\AppData\Local\pnpm\claude.cmd`,
      jsEntry: String.raw`C:\Users\test\AppData\Local\pnpm\global\5\node_modules\@anthropic-ai\claude-code\cli.js`,
      content:
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n',
    },
    {
      label: "APPDATA\\pnpm with relative %~dp0\\..",
      environment: {
        APPDATA: String.raw`C:\Users\test\AppData\Roaming`,
        PATH: "",
      },
      shim: String.raw`C:\Users\test\AppData\Roaming\pnpm\claude.cmd`,
      jsEntry: String.raw`C:\Users\test\AppData\Roaming\global\5\node_modules\@anthropic-ai\claude-code\cli.js`,
      content:
        '@node "%~dp0..\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n',
    },
  ])(
    "resolves a Windows pnpm claude.cmd shim via $label",
    ({ environment, shim, jsEntry, content }) => {
      expect(
        resolveClaudeCodeExecutable(
          {
            environment,
            homeDirectory: String.raw`C:\Users\test`,
            platform: "win32",
          },
          {
            isExecutable: (candidate) => candidate === shim || candidate === jsEntry,
            readFile: (file) => (file === shim ? content : undefined),
            subdirectories: () => [],
          },
        ),
      ).toBe(jsEntry);
    },
  );

  it("skips a Windows claude.cmd shim with fixed subcommand args and falls back to PATH", () => {
    const shim = String.raw`C:\tools\claude.cmd`;
    const router = String.raw`C:\tools\router.mjs`;
    const nativeExecutable = String.raw`C:\native\claude.exe`;
    const executables = new Set([shim, router, nativeExecutable].map((p) => p.toLowerCase()));
    const shimContent = [
      "@echo off",
      String.raw`set "REAL_CLAUDE=C:\native\claude.exe"`,
      String.raw`"C:\node\node.exe" "C:\tools\router.mjs" claude %*`,
    ].join("\r\n");

    expect(
      resolveClaudeCodeExecutable(
        {
          environment: {
            PATH: String.raw`C:\tools;C:\native`,
            PATHEXT: ".EXE;.CMD",
          },
          homeDirectory: String.raw`C:\Users\test`,
          platform: "win32",
        },
        {
          isExecutable: (candidate) => executables.has(candidate.toLowerCase()),
          readFile: (file) => (file.toLowerCase() === shim.toLowerCase() ? shimContent : undefined),
          subdirectories: () => [],
        },
      ).toLowerCase(),
    ).toBe(nativeExecutable.toLowerCase());
  });

  it("rejects Windows claude.cmd shims that append fixed args or non-passthrough tails", () => {
    const shim = String.raw`C:\tools\claude.cmd`;
    const router = String.raw`C:\tools\router.mjs`;
    const nativeExecutable = String.raw`C:\native\claude.exe`;

    for (const content of [
      String.raw`"C:\node\node.exe" "C:\tools\router.mjs" claude %*`,
      String.raw`"C:\node\node.exe" "C:\tools\router.mjs" claude`,
      String.raw`"C:\node\node.exe" "C:\tools\router.mjs" --flag %*`,
      String.raw`"C:\native\claude.exe" --flag %*`,
      String.raw`"C:\node\node.exe" "C:\tools\router.mjs" %1 %2`,
      String.raw`@IF EXIST "%~dp0\cli.js" (node "%~dp0\cli.js" claude %*)`,
      String.raw`node "%~dp0\cli.js" --flag %* 2>&1`,
      String.raw`node "%~dp0\cli.js" 2 %*`,
      String.raw`node "%~dp0\cli.js" %* 2`,
      String.raw`node "%~dp0\cli.js" %* 2foo>nul`,
      String.raw`node "%~dp0\cli.js" %* 10>nul`,
      String.raw`node "%~dp0\cli.js" %* ">not-a-redirect"`,
      String.raw`node "%~dp0\cli.js" %* "(arg)"`,
      [
        "@echo off",
        'if "%~1"=="route" (',
        String.raw`  "C:\node\node.exe" "C:\tools\router.mjs" claude %*`,
        ") else (",
        String.raw`  "C:\native\claude.exe" %*`,
        ")",
      ].join("\r\n"),
    ]) {
      expect(() =>
        resolveClaudeCodeExecutable(
          { command: shim, environment: {}, platform: "win32" },
          {
            isExecutable: (candidate) =>
              candidate === shim || candidate === router || candidate === nativeExecutable,
            readFile: (file) => (file === shim ? content : undefined),
          },
        ),
      ).toThrow("not installed");
    }
  });

  it.each([
    {
      label: "node flags before script",
      content: String.raw`@"C:\node\node.exe" --no-warnings "%dp0%\node_modules\@anthropic-ai\claude-code\cli.js" %*`,
      expected: String.raw`C:\tools\node_modules\@anthropic-ai\claude-code\cli.js`,
    },
    {
      label: 'quoted "%*" passthrough',
      content: String.raw`@"C:\node\node.exe" "%dp0%\node_modules\@anthropic-ai\claude-code\cli.js" "%*"`,
      expected: String.raw`C:\tools\node_modules\@anthropic-ai\claude-code\cli.js`,
    },
    {
      label: "set variable line before plain npm invocation",
      content: [
        "@echo off",
        String.raw`set "REAL_CLAUDE=C:\native\claude.exe"`,
        String.raw`node "%dp0%\node_modules\@anthropic-ai\claude-code\cli.js" %*`,
      ].join("\r\n"),
      expected: String.raw`C:\tools\node_modules\@anthropic-ai\claude-code\cli.js`,
    },
    {
      label: "IF EXIST guard with direct passthrough invocation",
      content: String.raw`@IF EXIST "C:\native\claude.exe" "C:\native\claude.exe" %*`,
      expected: String.raw`C:\native\claude.exe`,
    },
    {
      label: "IF EXIST guard with parenthesized passthrough invocation",
      content: String.raw`@IF EXIST "%~dp0\cli.js" (node "%~dp0\cli.js" %*)`,
      expected: String.raw`C:\tools\cli.js`,
    },
    {
      label: "IF EXIST guard with spaced closing parenthesis",
      content: String.raw`@IF EXIST "%~dp0\cli.js" ( node "%~dp0\cli.js" %* )`,
      expected: String.raw`C:\tools\cli.js`,
    },
    {
      label: "2>&1 redirection after passthrough args",
      content: String.raw`node "%~dp0\cli.js" %* 2>&1`,
      expected: String.raw`C:\tools\cli.js`,
    },
    {
      label: "1>&2 and file redirections after passthrough args",
      content: String.raw`node "%~dp0\cli.js" %* >"C:\tools\out (1).log" 2>nul 1>&2`,
      expected: String.raw`C:\tools\cli.js`,
    },
    {
      label: "append and nul redirections inside parenthesized IF EXIST guard",
      content: String.raw`@IF EXIST "%~dp0\cli.js" (node "%~dp0\cli.js" %* >>log.txt 2>&1)`,
      expected: String.raw`C:\tools\cli.js`,
    },
    {
      label: "quoted path containing parentheses",
      content: String.raw`node "C:\Program Files (x86)\claude\cli.js" %*`,
      expected: String.raw`C:\Program Files (x86)\claude\cli.js`,
    },
  ])("resolves valid Windows claude.cmd shim with $label", ({ content, expected }) => {
    const shim = String.raw`C:\tools\claude.cmd`;
    expect(
      resolveClaudeCodeExecutable(
        { command: shim, environment: {}, platform: "win32" },
        {
          isExecutable: (candidate) => candidate === shim || candidate === expected,
          readFile: (file) => (file === shim ? content : undefined),
        },
      ),
    ).toBe(expected);
  });

  it("rejects a Windows claude.cmd shim without a valid local target", () => {
    const shim = String.raw`C:\tools\claude.cmd`;
    const missing = String.raw`C:\tools\node_modules\@anthropic-ai\claude-code\cli.js`;

    for (const content of [
      undefined,
      "@echo off\r\necho hello\r\n",
      'IF EXIST "%dp0%\\node.exe" SET "_prog=%dp0%\\node.exe"\r\n',
      'REM "%dp0%\\cli.js"\r\nECHO Missing "%dp0%\\cli.js"\r\n',
      '"%_prog%" "%dp0%\\cli.js & calc.exe" %*\r\n',
      '"%_prog%" "%TEMP%\\cli.js" %*\r\n',
      '"\\\\attacker\\share\\claude.exe" %*\r\n',
      '"%_prog%" "%dp0%\\D:\\evil.js" %*\r\n',
      `"%_prog%" "${missing}" %*\r\n`,
    ]) {
      expect(() =>
        resolveClaudeCodeExecutable(
          { command: shim, environment: {}, platform: "win32" },
          {
            isExecutable: (candidate) => candidate === shim,
            readFile: () => content,
          },
        ),
      ).toThrow("not installed");
    }
  });

  it("wraps JS entrypoints with the Node runtime and leaves native executables direct", () => {
    const node = String.raw`C:\Program Files\nodejs\node.exe`;
    expect(claudeCliInvocation(String.raw`C:\pnpm\cli.js`, ["auth", "login"], node)).toEqual({
      command: node,
      args: [String.raw`C:\pnpm\cli.js`, "auth", "login"],
    });
    expect(claudeCliInvocation(String.raw`C:\pnpm\cli.mjs`, ["--version"], node)).toEqual({
      command: node,
      args: [String.raw`C:\pnpm\cli.mjs`, "--version"],
    });
    expect(claudeCliInvocation(String.raw`C:\pnpm\CLI.CJS`, ["auth", "logout"], node)).toEqual({
      command: node,
      args: [String.raw`C:\pnpm\CLI.CJS`, "auth", "logout"],
    });
    expect(claudeCliInvocation(String.raw`C:\bin\claude.exe`, ["auth", "login"], node)).toEqual({
      command: String.raw`C:\bin\claude.exe`,
      args: ["auth", "login"],
    });
    expect(claudeCliInvocation("node", ["C:\\pnpm\\cli.js"], node)).toEqual({
      command: "node",
      args: ["C:\\pnpm\\cli.js"],
    });
  });

  it("finds a user npm installation when a Finder-style PATH omits it", () => {
    const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-claude-home-"));
    directories.push(homeDirectory);
    const executable = path.join(homeDirectory, ".npm-global", "bin", "claude");
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, "#!/usr/bin/env node\nexit 0\n", { mode: 0o700 });

    expect(
      resolveClaudeCodeExecutable({
        environment: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        homeDirectory,
        platform: "darwin",
      }),
    ).toBe(executable);
  });

  it("finds a user NVM installation when a Finder-style PATH omits it", () => {
    const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-claude-home-"));
    directories.push(homeDirectory);
    const executable = path.join(
      homeDirectory,
      ".nvm",
      "versions",
      "node",
      "v24.18.0",
      "bin",
      "claude",
    );
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

    expect(
      resolveClaudeCodeExecutable({
        environment: { PATH: "" },
        homeDirectory,
        platform: "darwin",
      }),
    ).toBe(executable);
  });

  it("fails without substituting the SDK bundled binary", () => {
    const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-claude-home-"));
    directories.push(homeDirectory);
    expect(() =>
      resolveClaudeCodeExecutable(
        {
          environment: { PATH: "" },
          homeDirectory,
          platform: "linux",
        },
        {
          isExecutable: () => false,
          subdirectories: () => [],
        },
      ),
    ).toThrow("not installed");
  });
});
