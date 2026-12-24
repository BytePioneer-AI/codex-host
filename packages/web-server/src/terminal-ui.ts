/**
 * Zero-dependency interactive TTY controls for terminal wizards.
 *
 * Handles raw-mode keyboard navigation, CJK full-width line wrapping for
 * flicker-free ANSI redraws, and guaranteed cursor/raw-mode restoration on exit.
 */
import type { PairLocale } from "./web-pair-i18n.ts";
import readline from "node:readline";

export class PairingCancelledError extends Error {
  constructor(
    message = "Pairing cancelled",
    readonly locale?: PairLocale,
  ) {
    super(message);
    this.name = "PairingCancelledError";
  }
}

export interface TerminalInput extends NodeJS.ReadableStream {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
}

export interface TerminalOutput extends NodeJS.WritableStream {
  isTTY?: boolean;
  columns?: number;
}

export interface TerminalIO {
  readonly input: TerminalInput;
  readonly output: TerminalOutput;
  readonly env?: NodeJS.ProcessEnv;
}

const ANSI_PATTERN = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/gu;
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function isZeroWidthCodePoint(cp: number): boolean {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd)
  );
}

/** Terminal cell width of a single Unicode code point (0, 1, or 2). */
export function charDisplayWidth(codePoint: number): number {
  if (isZeroWidthCodePoint(codePoint)) return 0;
  return isWideCodePoint(codePoint) ? 2 : 1;
}

/** Visible column width of a string after stripping ANSI escape sequences. */
export function stringDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of stripAnsi(text)) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += charDisplayWidth(cp);
  }
  return width;
}

/**
 * Count how many physical terminal rows `text` occupies at `columns` width.
 * Accurately simulates CJK wide characters wrapping onto the next row when
 * arriving on the last column of an odd-width terminal.
 */
export function countWrappedLines(text: string, columns: number): number {
  const lines = text.split("\n");
  if (!Number.isFinite(columns) || columns <= 0) return lines.length;
  let total = 0;
  for (const line of lines) {
    const plain = stripAnsi(line);
    let rows = 1;
    let col = 0;
    for (const ch of plain) {
      const cp = ch.codePointAt(0);
      if (cp === undefined) continue;
      const w = charDisplayWidth(cp);
      if (w === 0) continue;
      if (col + w > columns) {
        rows += 1;
        col = w;
      } else {
        col += w;
      }
    }
    total += rows;
  }
  return total;
}

export function supportsColor(io: TerminalIO): boolean {
  const env = io.env ?? process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "")
    return true;
  return Boolean(io.output.isTTY);
}

export interface TerminalStyle {
  bold(text: string): string;
  dim(text: string): string;
  cyan(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  red(text: string): string;
}

export function createStyle(color: boolean): TerminalStyle {
  const wrap = (open: string, close: string) =>
    color ? (text: string) => `\x1b[${open}m${text}\x1b[${close}m` : (text: string) => text;
  return {
    bold: wrap("1", "22"),
    dim: wrap("2", "22"),
    cyan: wrap("36", "39"),
    green: wrap("32", "39"),
    yellow: wrap("33", "39"),
    red: wrap("31", "39"),
  };
}

function clearBlock(output: TerminalOutput, renderedLines: number): void {
  if (renderedLines <= 0) return;
  if (renderedLines > 1) {
    output.write(`\r\x1b[${String(renderedLines - 1)}A\x1b[J`);
  } else {
    output.write("\r\x1b[J");
  }
}

export interface SelectOption<T> {
  readonly value: T;
  readonly label: string;
  readonly badge?: string;
  readonly preview?: () => readonly string[];
}

export interface SelectMenuOptions<T> {
  readonly header?: string;
  readonly prompt: string;
  readonly options: readonly SelectOption<T>[];
  readonly initialIndex?: number;
  readonly formatSummary?: (selected: SelectOption<T>) => string;
  readonly acceptYesNoKeys?: boolean;
  readonly io: TerminalIO;
}

type KeyAction =
  | { kind: "up" }
  | { kind: "down" }
  | { kind: "confirm" }
  | { kind: "cancel" }
  | { kind: "digit"; index: number }
  | { kind: "yes" }
  | { kind: "no" };

/**
 * Interactive single-select menu with arrow/j/k/number navigation and dynamic preview.
 * Requires `io.input.isTTY && io.output.isTTY`.
 */
export async function selectMenu<T>(menu: SelectMenuOptions<T>): Promise<T> {
  const { io, options } = menu;
  if (!io.input.isTTY || !io.output.isTTY) {
    throw new Error("Interactive menu requires a TTY terminal.");
  }
  if (options.length === 0) {
    throw new Error("Interactive menu requires at least one option.");
  }
  const style = createStyle(supportsColor(io));
  let active = Math.max(0, Math.min(options.length - 1, menu.initialIndex ?? 0));
  let renderedLines = 0;

  const buildFrame = (): string => {
    const lines: string[] = [];
    if (menu.header) {
      lines.push(style.bold(menu.header));
      lines.push("");
    }
    lines.push(`${style.cyan("?")} ${style.bold(menu.prompt)}`);
    for (let i = 0; i < options.length; i += 1) {
      const option = options[i]!;
      const selected = i === active;
      const pointer = selected ? style.cyan("❯") : " ";
      const num = `[${String(i + 1)}]`;
      const badge = option.badge
        ? `  ${selected ? style.cyan(option.badge) : style.dim(option.badge)}`
        : "";
      const text = selected ? style.cyan(`${num} ${option.label}`) : `${num} ${option.label}`;
      lines.push(`${pointer} ${text}${badge}`);
    }
    const previewLines = options[active]?.preview?.() ?? [];
    if (previewLines.length > 0) {
      const cols = Math.max(20, Math.min(64, (io.output.columns ?? 80) - 4));
      lines.push("");
      lines.push(style.dim(`  ${"─".repeat(cols)}`));
      for (const line of previewLines) {
        lines.push(`  ${line}`);
      }
    }
    return lines.join("\n");
  };

  const render = (): void => {
    clearBlock(io.output, renderedLines);
    const frame = buildFrame();
    io.output.write(frame);
    renderedLines = countWrappedLines(frame, io.output.columns ?? 80);
  };

  return new Promise<T>((resolve, reject) => {
    const wasRaw = Boolean(io.input.isRaw);
    let settled = false;
    let escapeTimer: NodeJS.Timeout | undefined;
    let pending = "";

    const cleanup = (clear = true): void => {
      if (escapeTimer !== undefined) {
        clearTimeout(escapeTimer);
        escapeTimer = undefined;
      }
      io.input.off("data", onData);
      io.input.off("end", onEnd);
      io.output.off("resize", onResize);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      if (clear) {
        clearBlock(io.output, renderedLines);
        renderedLines = 0;
      }
      io.output.write(SHOW_CURSOR);
      try {
        io.input.setRawMode?.(wasRaw);
      } catch {
        // Ignore terminal restore errors on closed streams.
      }
      io.input.pause();
    };

    const finishConfirm = (): void => {
      if (settled) return;
      settled = true;
      const selected = options[active]!;
      cleanup(true);
      if (menu.formatSummary) {
        io.output.write(`${style.green("✓")} ${menu.formatSummary(selected)}\n`);
      }
      resolve(selected.value);
    };

    const finishCancel = (): void => {
      if (settled) return;
      settled = true;
      cleanup(true);
      reject(new PairingCancelledError());
    };

    const applyAction = (action: KeyAction): void => {
      if (settled) return;
      switch (action.kind) {
        case "up":
          active = (active - 1 + options.length) % options.length;
          render();
          break;
        case "down":
          active = (active + 1) % options.length;
          render();
          break;
        case "digit":
          if (action.index >= 0 && action.index < options.length) {
            active = action.index;
            render();
          }
          break;
        case "yes":
          if (menu.acceptYesNoKeys && options.length === 2) {
            active = 0;
            finishConfirm();
          }
          break;
        case "no":
          if (menu.acceptYesNoKeys && options.length === 2) {
            active = 1;
            finishConfirm();
          }
          break;
        case "confirm":
          finishConfirm();
          break;
        case "cancel":
          finishCancel();
          break;
      }
    };

    const parseBuffer = (): void => {
      while (pending.length > 0 && !settled) {
        const ch = pending[0]!;
        if (ch === "\x03") {
          pending = pending.slice(1);
          applyAction({ kind: "cancel" });
          return;
        }
        if (ch === "\r" || ch === "\n") {
          pending = pending.slice(1);
          applyAction({ kind: "confirm" });
          return;
        }
        if (ch === "\x1b") {
          if (pending.length === 1) {
            // Wait briefly for a multi-byte escape sequence (e.g. arrow key split across chunks).
            escapeTimer = setTimeout(() => {
              escapeTimer = undefined;
              if (pending === "\x1b" && !settled) {
                pending = "";
                applyAction({ kind: "cancel" });
              }
            }, 35);
            return;
          }
          const next = pending[1]!;
          if (next === "[" || next === "O") {
            if (pending.length === 2) {
              escapeTimer = setTimeout(() => {
                escapeTimer = undefined;
                pending = "";
              }, 35);
              return;
            }
            if (next === "O") {
              const code = pending[2]!;
              pending = pending.slice(3);
              if (code === "A") applyAction({ kind: "up" });
              else if (code === "B") applyAction({ kind: "down" });
              continue;
            }
            // CSI sequence: ESC [ <params> <final byte 0x40-0x7E>
            let end = 2;
            while (end < pending.length) {
              const byte = pending.charCodeAt(end);
              if (byte >= 0x40 && byte <= 0x7e) break;
              end += 1;
            }
            if (end >= pending.length) {
              escapeTimer = setTimeout(() => {
                escapeTimer = undefined;
                pending = "";
              }, 35);
              return;
            }
            const seq = pending.slice(2, end + 1);
            pending = pending.slice(end + 1);
            if (seq === "A") applyAction({ kind: "up" });
            else if (seq === "B") applyAction({ kind: "down" });
            continue;
          }
          // Bare ESC followed by another character -> cancel immediately.
          pending = pending.slice(1);
          applyAction({ kind: "cancel" });
          return;
        }
        pending = pending.slice(1);
        if (ch === "k" || ch === "K") {
          applyAction({ kind: "up" });
        } else if (ch === "j" || ch === "J") {
          applyAction({ kind: "down" });
        } else if (ch >= "1" && ch <= "9") {
          applyAction({ kind: "digit", index: Number(ch) - 1 });
        } else if (ch === "y" || ch === "Y") {
          applyAction({ kind: "yes" });
        } else if (ch === "n" || ch === "N") {
          applyAction({ kind: "no" });
        }
      }
    };

    const onData = (chunk: Buffer | string): void => {
      if (escapeTimer !== undefined) {
        clearTimeout(escapeTimer);
        escapeTimer = undefined;
      }
      pending += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      parseBuffer();
    };

    const onEnd = (): void => {
      finishCancel();
    };

    const onResize = (): void => {
      if (!settled) render();
    };

    const onSignal = (): void => {
      finishCancel();
    };

    try {
      io.input.setRawMode?.(true);
    } catch {
      // Non-native raw streams in tests may omit setRawMode.
    }
    io.input.resume();
    io.output.write(HIDE_CURSOR);
    io.input.on("data", onData);
    io.input.on("end", onEnd);
    io.output.on("resize", onResize);
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    render();
  });
}

export interface PromptTextOptions {
  readonly prompt: string;
  readonly defaultValue?: string;
  readonly hint?: string;
  readonly validate?: (value: string) => string | undefined;
  readonly io: TerminalIO;
}

/**
 * Interactive text prompt with default-value echo, inline validation, and Esc/Ctrl+C cancel.
 */
export async function promptText(options: PromptTextOptions): Promise<string> {
  const { io } = options;
  const style = createStyle(supportsColor(io));
  const suffix =
    options.defaultValue !== undefined && options.defaultValue !== ""
      ? ` ${style.dim(`[${options.defaultValue}]`)}`
      : options.hint
        ? ` ${style.dim(`(${options.hint})`)}`
        : "";
  const questionText = `${style.cyan("?")} ${style.bold(options.prompt)}${suffix}: `;

  return new Promise<string>((resolve, reject) => {
    const rl = readline.createInterface({
      input: io.input,
      output: io.output,
      terminal: Boolean(io.input.isTTY),
    });
    let settled = false;

    const cleanup = (): void => {
      io.input.off("keypress", onKeypress);
      rl.off("SIGINT", onSigint);
      rl.off("close", onClose);
      rl.close();
      io.output.write(SHOW_CURSOR);
    };

    const cancel = (newline: boolean): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (newline) io.output.write("\n");
      reject(new PairingCancelledError());
    };

    const onKeypress = (_str: string, key?: { name?: string; ctrl?: boolean }): void => {
      if (key?.name === "escape" || (key?.ctrl && key.name === "c")) {
        cancel(true);
      }
    };

    const onSigint = (): void => {
      cancel(true);
    };

    const onClose = (): void => {
      cancel(false);
    };

    if (io.input.isTTY) {
      readline.emitKeypressEvents(io.input, rl);
      io.input.on("keypress", onKeypress);
    }
    rl.once("SIGINT", onSigint);
    rl.once("close", onClose);

    const ask = (): void => {
      if (settled) return;
      rl.question(questionText, (raw) => {
        if (settled) return;
        const trimmed = raw.trim();
        const resolved =
          trimmed === "" && options.defaultValue !== undefined ? options.defaultValue : trimmed;
        const error = options.validate?.(resolved);
        if (error !== undefined) {
          io.output.write(`  ${style.yellow("!")} ${error}\n`);
          ask();
          return;
        }
        settled = true;
        cleanup();
        resolve(resolved);
      });
    };

    ask();
  });
}

export interface SpinnerHandle {
  update(text: string): void;
  stop(finalLine?: string): void;
}

/** Lightweight terminal progress indicator that cleans up its own lines and restores cursor. */
export function startSpinner(
  initialText: string,
  io: TerminalIO,
  options: { showElapsed?: boolean; maxSeconds?: number; quiet?: boolean } = {},
): SpinnerHandle {
  const style = createStyle(supportsColor(io));
  const isTty = !options.quiet && Boolean(io.output.isTTY);
  const startedAt = Date.now();
  let text = initialText;
  let frame = 0;
  let renderedLines = 0;
  let stopped = false;

  const formatLine = (): string => {
    const icon = style.cyan(SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!);
    if (!options.showElapsed) return `${icon} ${text}`;
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    const suffix =
      options.maxSeconds !== undefined
        ? style.dim(` (${String(seconds)}s / ${String(options.maxSeconds)}s)`)
        : style.dim(` (${String(seconds)}s)`);
    return `${icon} ${text}${suffix}`;
  };

  const render = (): void => {
    if (stopped || !isTty) return;
    clearBlock(io.output, renderedLines);
    const line = formatLine();
    io.output.write(line);
    renderedLines = countWrappedLines(line, io.output.columns ?? 80);
  };

  let timer: NodeJS.Timeout | undefined;
  if (isTty) {
    io.output.write(HIDE_CURSOR);
    render();
    timer = setInterval(() => {
      frame += 1;
      render();
    }, 100);
    timer.unref();
  }

  return {
    update(nextText: string): void {
      text = nextText;
      render();
    },
    stop(finalLine?: string): void {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      if (isTty) {
        clearBlock(io.output, renderedLines);
        renderedLines = 0;
        io.output.write(SHOW_CURSOR);
      }
      if (finalLine !== undefined) {
        io.output.write(`${finalLine}\n`);
      }
    },
  };
}
