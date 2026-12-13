import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import {
  PairingCancelledError,
  charDisplayWidth,
  countWrappedLines,
  promptText,
  selectMenu,
  startSpinner,
  stringDisplayWidth,
  stripAnsi,
  type TerminalIO,
  type TerminalInput,
  type TerminalOutput,
} from "../src/terminal-ui.ts";

function createMockTty(columns = 80): {
  io: TerminalIO;
  input: PassThrough & TerminalInput;
  output: PassThrough & TerminalOutput;
  rawHistory: boolean[];
  written(): string;
} {
  const input = new PassThrough() as PassThrough & TerminalInput;
  const output = new PassThrough() as PassThrough & TerminalOutput;
  const rawHistory: boolean[] = [];
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (mode: boolean) => {
    input.isRaw = mode;
    rawHistory.push(mode);
    return input;
  };
  output.isTTY = true;
  output.columns = columns;
  let buffer = "";
  output.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  return {
    io: { input, output, env: { NO_COLOR: "1" } },
    input,
    output,
    rawHistory,
    written: () => buffer,
  };
}

it("calculates CJK wide character widths and narrow-terminal wrapped lines accurately", () => {
  assert.equal(stripAnsi("\x1b[36m❯ [1] 简体中文\x1b[39m"), "❯ [1] 简体中文");
  assert.equal(charDisplayWidth("a".codePointAt(0)!), 1);
  assert.equal(charDisplayWidth("中".codePointAt(0)!), 2);
  assert.equal(charDisplayWidth(0x0301), 0);
  assert.equal(stringDisplayWidth("\x1b[1m远程配对\x1b[22m AB"), 11);

  // Odd column width (5): "abc" takes 3 cols, next wide char "中" (2) fits on row 1 (col 5),
  // then "文" (2) wraps to row 2.
  assert.equal(countWrappedLines("abc中文", 5), 2);
  // "abcd" takes 4 cols; next wide char "中" (2) cannot fit in 1 remaining col, so it wraps to row 2.
  assert.equal(countWrappedLines("abcd中", 5), 2);
  // "abcd中文" -> row 1: "abcd" (4), row 2: "中文" (4) -> 2 rows; "abcd中文a" -> col 5 -> still 2 rows;
  // "abcd中文ab" -> wraps "b" to row 3!
  assert.equal(countWrappedLines("abcd中文a", 5), 2);
  assert.equal(countWrappedLines("abcd中文ab", 5), 3);
  // ANSI codes do not contribute to column width.
  assert.equal(countWrappedLines("\x1b[36mabcd中文\x1b[39m\n\x1b[2m第二行\x1b[22m", 5), 4);
});

it("navigates selectMenu with arrows, split escapes, j/k, digits, and restores cursor/rawMode", async () => {
  const tty = createMockTty(60);
  const pending = selectMenu({
    header: "codexhost web pair",
    prompt: "选择连接方式",
    options: [
      { value: "official", label: "官方加密中转", preview: () => ["preview-official"] },
      { value: "self", label: "自建加密中转", preview: () => ["preview-self"] },
      { value: "lan", label: "局域网直连", preview: () => ["preview-lan"] },
      { value: "public", label: "自定义公网地址", preview: () => ["preview-public"] },
    ],
    initialIndex: 0,
    formatSummary: (opt) => `已选择: ${opt.label}`,
    io: tty.io,
  });

  // Down arrow split across chunks -> index 1 ("self")
  tty.input.write("\x1b");
  tty.input.write("[B");
  // j -> index 2 ("lan")
  tty.input.write("j");
  // k -> index 1 ("self")
  tty.input.write("k");
  // digit 4 -> index 3 ("public")
  tty.input.write("4");
  // Up arrow -> index 2 ("lan")
  tty.input.write("\x1b[A");
  // Confirm
  tty.input.write("\r");

  const result = await pending;
  assert.equal(result, "lan");
  assert.equal(tty.input.isRaw, false);
  assert.deepEqual(tty.rawHistory, [true, false]);
  const out = tty.written();
  assert.ok(out.includes("\x1b[?25l"), "hides cursor while rendering");
  assert.ok(out.includes("\x1b[?25h"), "restores cursor on completion");
  assert.ok(out.includes("preview-official"));
  assert.ok(out.includes("preview-self"));
  assert.ok(out.includes("preview-public"));
  assert.ok(out.includes("preview-lan"));
  assert.ok(out.includes("已选择: 局域网直连"));
});

it("cancels selectMenu cleanly on Esc and Ctrl+C with terminal restoration", async () => {
  for (const sequence of ["\x1b", "\x03"]) {
    const tty = createMockTty(80);
    const pending = selectMenu({
      prompt: "Language",
      options: [
        { value: "zh", label: "简体中文" },
        { value: "en", label: "English" },
      ],
      io: tty.io,
    });
    tty.input.write(sequence);
    await assert.rejects(pending, PairingCancelledError);
    assert.equal(tty.input.isRaw, false);
    assert.ok(tty.written().includes("\x1b[?25h"));
  }
});

it("supports y/n shortcut keys on yes/no selectMenu", async () => {
  const tty = createMockTty(80);
  const yes = selectMenu({
    prompt: "Continue?",
    options: [
      { value: true, label: "Yes" },
      { value: false, label: "No" },
    ],
    acceptYesNoKeys: true,
    io: tty.io,
  });
  tty.input.write("n");
  assert.equal(await yes, false);
});

it("re-prompts promptText on validation error and echoes default value on Enter", async () => {
  const tty = createMockTty(80);
  const pending = promptText({
    prompt: "Relay host",
    defaultValue: "relay.saved.test",
    validate: (val) => (val.includes(".") ? undefined : "invalid hostname"),
    io: tty.io,
  });
  // First invalid entry, then empty Enter to accept default
  tty.input.write("bad\n\n");
  const value = await pending;
  assert.equal(value, "relay.saved.test");
  assert.ok(tty.written().includes("invalid hostname"));
  assert.ok(tty.written().includes("[relay.saved.test]"));
});

it("hides and restores cursor for startSpinner", () => {
  const tty = createMockTty(40);
  const spinner = startSpinner("等待中转就绪…", tty.io, { showElapsed: true, maxSeconds: 60 });
  spinner.update("仍在等待…");
  spinner.stop("完成");
  const out = tty.written();
  assert.ok(out.includes("\x1b[?25l"));
  assert.ok(out.includes("\x1b[?25h"));
  assert.ok(out.includes("完成\n"));
});
