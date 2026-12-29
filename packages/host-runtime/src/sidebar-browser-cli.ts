import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import {
  formatSidebarBrowserZodError,
  sidebarBrowserCloseParamsSchema,
  sidebarBrowserConsoleParamsSchema,
  sidebarBrowserDevicePresetSchema,
  sidebarBrowserDialogParamsSchema,
  sidebarBrowserHandoffParamsSchema,
  sidebarBrowserInlineFileSchema,
  sidebarBrowserNetworkParamsSchema,
  sidebarBrowserOpenParamsSchema,
  sidebarBrowserRunCodeParamsSchema,
  sidebarBrowserRunParamsSchema,
  sidebarBrowserScreenshotParamsSchema,
  sidebarBrowserSnapshotParamsSchema,
  sidebarBrowserStatusParamsSchema,
  sidebarBrowserTargetSchema,
  sidebarBrowserViewportSchema,
  type JsonObject,
  type JsonValue,
  type SidebarBrowserBridgeCommand,
  type SidebarBrowserErrorCode,
  type SidebarBrowserInlineFile,
} from "@codexhost/shared-contracts";

import {
  SIDEBAR_BROWSER_CONTROL_ROUTE,
  SidebarBrowserBridgeClientError,
} from "./sidebar-browser-bridge-client.js";

const MAX_STEPS_FILE_BYTES = 256 * 1024;
const MAX_CODE_FILE_BYTES = 64 * 1024;
const MAX_COMPACT_PREVIEW_CHARS = 240;

const BROWSER_BOOLEAN_SWITCHES: ReadonlySet<string> = new Set([
  "--new",
  "--interactive",
  "-i",
  "--full",
  "--stop-on-http-error",
  "--since-open",
  "--all-navigations",
  "--full-page",
  "--no-snapshot",
  "--force",
]);

const BROWSER_FREE_TEXT_OPTIONS: ReadonlySet<string> = new Set([
  "--steps",
  "--code",
  "--grep",
  "--text",
  "--reason",
]);

const BROWSER_COMMAND_HELP: Readonly<Record<SidebarBrowserBridgeCommand, string>> = {
  tabs: `usage: codexhost browser tabs [--format compact|json]
List active collaborative sidebar browser tabs and attachable streamed tabs.`,
  open: `usage: codexhost browser open <url> [--tab <key>] [--target sidebar|chrome] [--new] [--viewport <WxH|auto>] [--device desktop|phone] [--settle-ms <n>] [--timeout-ms <n>] [--no-snapshot] [--format compact|json]
Open or reuse a collaborative browser tab (built-in sidebar or connected real Chrome via --target chrome), navigate to <url>, and return initial snapshot + error observations.
--no-snapshot skips the initial accessibility snapshot while keeping navigation, settle, and error diagnostics ([ERRORS DETECTED]).`,
  snapshot: `usage: codexhost browser snapshot [--tab <key>] [-i|--interactive] [--full] [--max-depth <n>] [--format compact|json]
Capture the current page accessibility snapshot (default: interactive and modal-scoped).`,
  run: `usage: codexhost browser run [--tab <key>] (--steps '<json>' | --file <path|->) [--settle-ms <n>] [--timeout-ms <n>] [--stop-on-http-error] [--format compact|json]
Execute a batch of browser action steps with bounded network settle, incremental snapshot diff, and error surfacing.

Step formats:
  click | fill | type | press | hover | check | scroll  (target via ref | selector | role+name)
  select: {"action":"select","ref":"e5","value":"available"} (or "values":["a","b"])
  drag:   {"action":"drag","fromRef":"e1","toRef":"e2"} (or fromSelector/toSelector, fromRole/toRole)
  dialog: {"action":"dialog","decision":"accept"|"dismiss","promptText":"..."} (or "accept":true|false)
  wait:   {"action":"wait","for":"text","text":"...","state":"visible"|"hidden"}
          {"action":"wait","for":"selector","selector":"...","state":"visible"|"hidden"|"attached"|"detached"}
          {"action":"wait","for":"response","urlIncludes":"/api/","status":200}
          {"action":"wait","for":"timeout","ms":500}
          {"action":"wait","for":"load","state":"load"|"domcontentloaded"|"networkidle"}`,
  dialog: `usage: codexhost browser dialog <accept [text] | dismiss> [--tab <key>] [--text <str>] [--settle-ms <n>] [--timeout-ms <n>] [--format compact|json]
Accept or dismiss a pending native JavaScript dialog (alert/confirm/prompt/beforeunload). For prompt dialogs, pass input text positionally as [text] or via --text <str>.`,
  console: `usage: codexhost browser console [--tab <key>] [--level error|warn|all] [--since-open | --all-navigations] [--since-action <seq>] [--grep <re>] [--limit <n>] [--format compact|json]
Inspect console messages and uncaught page errors (default: --since-open current navigation window).`,
  network: `usage: codexhost browser network [--tab <key>] [--status 4xx|5xx|failed|all] [--type <csv>] [--since-open | --all-navigations] [--since-action <seq>] [--grep <re>] [--limit <n>] [--format compact|json]
Inspect network requests and HTTP/network failures (default: --since-open current navigation window).`,
  screenshot: `usage: codexhost browser screenshot [--tab <key>] [--full-page] [--out <path>] [--format compact|json]
Capture a screenshot of the sidebar browser tab and return a local readable absolute file path.`,
  "run-code": `usage: codexhost browser run-code [--tab <key>] (--code '<js>' | --file <path|->) [--settle-ms <n>] [--timeout-ms <n>] [--no-snapshot] [--format compact|json]
Escape hatch executing allowlisted Playwright code with (page, signal) on the bound collaborative tab.
--settle-ms accepts an integer in 0..30000 ms (default: 1500; pass --settle-ms 0 to skip trailing settle wait).
--timeout-ms accepts an integer in 1..120000 ms (default: 15000).
--no-snapshot skips the trailing accessibility snapshot while keeping settle and error diagnostics ([ERRORS DETECTED]).
page.screenshot({ path | out, fullPage? }) saves named screenshots directly (remote peers stay confined to tab artifacts).
Action and read/state calls default to a 6000ms fast-fail timeout unless an explicit { timeout } is passed; navigations and explicit waits keep their longer timeout.

Common allowlisted methods:
  page:    goto, reload, goBack, goForward, url, title, content, screenshot(opts?), setViewport("phone"|"desktop"|"auto"|{width,height}), evaluate, locator, getByRole/Text/Label/Placeholder/TestId/Ref, frameLocator, mouse, keyboard, waitForSelector, waitForFunction, waitForTimeout, waitForLoadState, waitForURL
  locator: click, dblclick, dragTo(target, opts?), fill, type, pressSequentially, press, hover, check, uncheck, setChecked, selectOption, or(other), and(other), all(), allInnerTexts(), allTextContents(), waitFor, count, innerText, textContent, inputValue, getAttribute, isVisible, boundingBox, evaluate`,
  handoff: `usage: codexhost browser handoff --reason <text> [--tab <key>] [--format compact|json]
Request the user to complete a manual step (login, 2FA, CAPTCHA, payment, etc.) in the sidebar browser, then end the current turn and wait for automatic resume on handback.`,
  close: `usage: codexhost browser close [--tab <key>] [--force] [--format compact|json]
Close the bound collaborative sidebar browser tab (pass --force to close an unbound user tab).`,
  status: `usage: codexhost browser status [--tab <key>] [--format compact|json]
Read the tab's controlMode (idle|agent_driving|awaiting_user|user_control), snapshot revision, actionSeq, pending dialog, and error counts.`,
};

export const SIDEBAR_BROWSER_HELP = `usage:
  codexhost browser tabs [--format compact|json]
  codexhost browser open <url> [--tab <key>] [--new] [--viewport <WxH|auto>] [--device desktop|phone] [--settle-ms <n>] [--timeout-ms <n>] [--no-snapshot] [--format compact|json]
  codexhost browser snapshot [--tab <key>] [-i|--interactive] [--full] [--max-depth <n>] [--format compact|json]
  codexhost browser run [--tab <key>] (--steps '<json>' | --file <path|->) [--settle-ms <n>] [--timeout-ms <n>] [--stop-on-http-error] [--format compact|json]
  codexhost browser dialog <accept [text] | dismiss> [--tab <key>] [--text <str>] [--settle-ms <n>] [--timeout-ms <n>] [--format compact|json]
  codexhost browser console [--tab <key>] [--level error|warn|all] [--since-open | --all-navigations] [--since-action <seq>] [--grep <re>] [--limit <n>] [--format compact|json]
  codexhost browser network [--tab <key>] [--status 4xx|5xx|failed|all] [--type <csv>] [--since-open | --all-navigations] [--since-action <seq>] [--grep <re>] [--limit <n>] [--format compact|json]
  codexhost browser screenshot [--tab <key>] [--full-page] [--out <path>] [--format compact|json]
  codexhost browser run-code [--tab <key>] (--code '<js>' | --file <path|->) [--settle-ms <n>] [--timeout-ms <n>] [--no-snapshot] [--format compact|json]
  codexhost browser handoff --reason <text> [--tab <key>] [--format compact|json]
  codexhost browser close [--tab <key>] [--force] [--format compact|json]
  codexhost browser status [--tab <key>] [--format compact|json]

Default output format is --format compact (use --format json for full JSON).
Errors are emitted as JSON on stderr with exit code 1.
Use 'codexhost browser <subcommand> --help' for subcommand options.
`;

export const SIDEBAR_BROWSER_ERROR_HINTS: Readonly<
  Partial<Record<SidebarBrowserErrorCode, string>>
> = {
  USER_TOOK_OVER:
    "User took over the sidebar browser. Stop browser actions immediately and wait for the user to hand control back.",
  USER_IN_CONTROL:
    "User is currently in control of the sidebar browser. Wait until the user hands control back before sending browser actions.",
  TAB_CLOSED:
    "The bound sidebar browser tab was closed. Do not assume another tab is bound; run 'codexhost browser tabs' or 'codexhost browser open <url>'.",
  STALE_AFTER_HANDOFF:
    "Browser element refs are stale after user handoff. Run 'codexhost browser snapshot' to refresh refs before continuing.",
  SIDEBAR_BROWSER_UNAVAILABLE:
    "Sidebar browser is unavailable. Start CodexHost Web or Desktop Shell so the sidebar browser bridge is running.",
  CALLER_THREAD_AMBIGUOUS:
    "Could not uniquely identify the calling Thread. Ensure CODEXHOST_THREAD_ID or CODEX_THREAD_ID is available in this session.",
  TAB_LIMIT_REACHED:
    "Sidebar browser reached its protected collaborative tab limit. Close an unused collaborative tab with 'codexhost browser close --tab <key>'.",
  PEER_OFFLINE:
    "The remote Peer Host is offline; cannot forward localhost URLs to the sidebar browser.",
  FORWARD_FAILED:
    "Failed to establish localhost port forwarding from the remote Peer Host. Check that the target dev server is listening.",
};

export function sidebarBrowserErrorHint(code: string): string | undefined {
  return SIDEBAR_BROWSER_ERROR_HINTS[code as SidebarBrowserErrorCode];
}

export function enrichSidebarBrowserError(
  code: SidebarBrowserErrorCode,
  message: string,
  details?: Record<string, unknown>,
): SidebarBrowserBridgeClientError {
  const hint = sidebarBrowserErrorHint(code);
  const trimmed = message.trim();
  const nextMessage = trimmed || hint || "Sidebar browser command failed";
  const nextDetails =
    hint && (!details || typeof details.hint !== "string") ? { ...(details ?? {}), hint } : details;
  return new SidebarBrowserBridgeClientError(code, nextMessage, nextDetails);
}

function isBrowserSubcommand(value: string | undefined): value is SidebarBrowserBridgeCommand {
  return value !== undefined && Object.hasOwn(BROWSER_COMMAND_HELP, value);
}

function hasBrowserHelpFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") return true;
    if (arg && BROWSER_FREE_TEXT_OPTIONS.has(arg)) {
      i += 1;
    }
  }
  return false;
}

export function sidebarBrowserCliHelp(
  command: string | undefined,
  rest: readonly string[] = [],
): string | undefined {
  if (!command || command === "--help" || command === "-h" || command === "help") {
    return SIDEBAR_BROWSER_HELP;
  }
  if (isBrowserSubcommand(command) && hasBrowserHelpFlag(rest)) {
    return `${BROWSER_COMMAND_HELP[command]}\n`;
  }
  return undefined;
}

interface ParsedBrowserArgs {
  readonly positionals: string[];
  readonly options: Map<string, string>;
}

function invalidArg(message: string): SidebarBrowserBridgeClientError {
  return new SidebarBrowserBridgeClientError("INVALID_ARGUMENT", message);
}

function parseBrowserArgs(args: readonly string[]): ParsedBrowserArgs {
  const positionals: string[] = [];
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "-i") {
      if (options.has("--interactive")) {
        throw invalidArg("--interactive may only be provided once");
      }
      options.set("--interactive", "true");
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (options.has(name)) {
      throw invalidArg(`${name} may only be provided once`);
    }
    let optionValue: string | undefined;
    if (eq !== -1) {
      optionValue = arg.slice(eq + 1);
    } else if (BROWSER_BOOLEAN_SWITCHES.has(name)) {
      optionValue = "true";
    } else if (BROWSER_FREE_TEXT_OPTIONS.has(name)) {
      optionValue = args[i + 1];
      if (optionValue !== undefined) i += 1;
    } else {
      const next = args[i + 1];
      if (next !== undefined && (next === "-" || !next.startsWith("--"))) {
        optionValue = next;
        i += 1;
      }
    }
    if (optionValue === undefined || (optionValue === "" && !BROWSER_FREE_TEXT_OPTIONS.has(name))) {
      throw invalidArg(`${name} requires a value`);
    }
    options.set(name, optionValue);
  }
  return { positionals, options };
}

function rejectUnknownOptions(parsed: ParsedBrowserArgs, allowed: readonly string[]): void {
  const known = new Set([...allowed, "--format"]);
  for (const name of parsed.options.keys()) {
    if (!known.has(name)) {
      throw invalidArg(`Unknown option '${name}'`);
    }
  }
}

function parseBooleanSwitch(parsed: ParsedBrowserArgs, name: string): boolean | undefined {
  const raw = parsed.options.get(name);
  if (raw === undefined) return undefined;
  if (raw !== "true" && raw !== "false") {
    throw invalidArg(`${name} must be true or false`);
  }
  return raw === "true";
}

function parseIntOption(
  parsed: ParsedBrowserArgs,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const raw = parsed.options.get(name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/u.test(raw)) {
    throw invalidArg(`${name} must be an integer between ${min} and ${max}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidArg(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseViewportOption(raw: string): { width: number; height: number } {
  const match = /^(\d+)x(\d+)$/iu.exec(raw.trim());
  if (!match) {
    throw invalidArg("--viewport must use <WxH> (e.g. 1280x800) or auto");
  }
  const parsed = sidebarBrowserViewportSchema.safeParse({
    width: Number(match[1]),
    height: Number(match[2]),
  });
  if (!parsed.success) {
    throw invalidArg("--viewport dimensions must be integers between 1 and 4096");
  }
  return parsed.data;
}

async function readBoundedFileOrStdin(
  filePath: string,
  flagName: string,
  maxBytes: number,
  stdin: (Readable & { isTTY?: boolean }) | undefined,
): Promise<string> {
  if (filePath === "-") {
    const input = stdin ?? process.stdin;
    if (input.isTTY) {
      throw invalidArg(
        `${flagName} - requires piped stdin; use a quoted heredoc (<<'EOF'), not a terminal`,
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of input) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.byteLength;
      if (total > maxBytes) {
        throw invalidArg(`${flagName} input exceeds ${maxBytes} bytes`);
      }
      chunks.push(buf);
    }
    const text = Buffer.concat(chunks)
      .toString("utf8")
      .replace(/\r?\n$/u, "");
    if (!text.trim()) throw invalidArg(`${flagName} input must not be empty`);
    return text;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of createReadStream(filePath)) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.byteLength;
      if (total > maxBytes) {
        throw invalidArg(`${flagName} input exceeds ${maxBytes} bytes`);
      }
      chunks.push(buf);
    }
  } catch (error) {
    if (error instanceof SidebarBrowserBridgeClientError) throw error;
    throw invalidArg(
      `Cannot read ${flagName} ${JSON.stringify(filePath)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const text = Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/u, "");
  if (!text.trim()) throw invalidArg(`${flagName} input must not be empty`);
  return text;
}

function validateSchema<T>(
  schema: {
    safeParse(value: unknown):
      | { success: true; data: T }
      | {
          success: false;
          error: Parameters<typeof formatSidebarBrowserZodError>[0];
        };
  },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw invalidArg(
      formatSidebarBrowserZodError(parsed.error, "Invalid browser command arguments"),
    );
  }
  return parsed.data;
}

function assertValidRegex(pattern: string, flagName: string): void {
  try {
    new RegExp(pattern);
  } catch (error) {
    throw invalidArg(
      `${flagName} is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export interface ParsedBrowserCommand {
  readonly command: SidebarBrowserBridgeCommand;
  readonly params: JsonObject;
  readonly format: "compact" | "json";
  readonly timeoutMs?: number | undefined;
}

export async function parseSidebarBrowserCommand(input: {
  readonly command: string | undefined;
  readonly arguments: readonly string[];
  readonly cwd?: string | undefined;
  readonly stdin?: (Readable & { isTTY?: boolean }) | undefined;
}): Promise<ParsedBrowserCommand> {
  if (!isBrowserSubcommand(input.command)) {
    throw invalidArg(
      `Unknown browser subcommand${input.command ? ` '${input.command}'` : ""}. Run 'codexhost browser --help'.`,
    );
  }
  const command = input.command;
  const parsed = parseBrowserArgs(input.arguments);
  const format = parsed.options.get("--format") ?? "compact";
  if (format !== "compact" && format !== "json") {
    throw invalidArg("--format must be compact or json");
  }
  const tabKey = parsed.options.get("--tab");

  switch (command) {
    case "tabs": {
      rejectUnknownOptions(parsed, []);
      if (parsed.positionals.length > 0) {
        throw invalidArg("browser tabs accepts no positional arguments");
      }
      return { command, params: {}, format };
    }
    case "open": {
      rejectUnknownOptions(parsed, [
        "--tab",
        "--target",
        "--new",
        "--viewport",
        "--device",
        "--settle-ms",
        "--timeout-ms",
        "--no-snapshot",
      ]);
      if (parsed.positionals.length !== 1 || !parsed.positionals[0]?.trim()) {
        throw invalidArg("browser open requires exactly one <url> argument");
      }
      const rawTarget = parsed.options.get("--target");
      const target =
        rawTarget !== undefined
          ? validateSchema(sidebarBrowserTargetSchema, rawTarget.trim().toLowerCase())
          : undefined;
      const newTab = parseBooleanSwitch(parsed, "--new");
      const rawViewport = parsed.options.get("--viewport");
      const isAutoViewport =
        rawViewport !== undefined && rawViewport.trim().toLowerCase() === "auto";
      const viewport =
        rawViewport !== undefined && !isAutoViewport ? parseViewportOption(rawViewport) : undefined;
      const viewportMode = isAutoViewport ? ("auto" as const) : undefined;
      const rawDevice = parsed.options.get("--device");
      const device =
        rawDevice !== undefined
          ? validateSchema(sidebarBrowserDevicePresetSchema, rawDevice)
          : undefined;
      const settleMs = parseIntOption(parsed, "--settle-ms", 0, 30_000);
      const timeoutMs = parseIntOption(parsed, "--timeout-ms", 1, 120_000);
      const noSnapshot = parseBooleanSwitch(parsed, "--no-snapshot");
      const params = validateSchema(sidebarBrowserOpenParamsSchema, {
        url: parsed.positionals[0],
        ...(tabKey !== undefined ? { tabKey } : {}),
        ...(target !== undefined ? { target } : {}),
        ...(newTab !== undefined ? { newTab } : {}),
        ...(viewport !== undefined ? { viewport } : {}),
        ...(viewportMode !== undefined ? { viewportMode } : {}),
        ...(device !== undefined ? { device } : {}),
        ...(settleMs !== undefined ? { settleMs } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(noSnapshot !== undefined ? { noSnapshot } : {}),
      });
      return {
        command,
        params: params as JsonObject,
        format,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
    }
    case "snapshot": {
      rejectUnknownOptions(parsed, ["--tab", "--interactive", "--full", "--max-depth"]);
      if (parsed.positionals.length > 0) {
        throw invalidArg("browser snapshot accepts no positional arguments");
      }
      const interactive = parseBooleanSwitch(parsed, "--interactive");
      const full = parseBooleanSwitch(parsed, "--full");
      const maxDepth = parseIntOption(parsed, "--max-depth", 1, 64);
      const params = validateSchema(sidebarBrowserSnapshotParamsSchema, {
        ...(tabKey !== undefined ? { tabKey } : {}),
        ...(interactive !== undefined ? { interactive } : {}),
        ...(full !== undefined ? { full } : {}),
        ...(maxDepth !== undefined ? { maxDepth } : {}),
      });
      return { command, params: params as JsonObject, format };
    }
    case "run": {
      rejectUnknownOptions(parsed, [
        "--tab",
        "--steps",
        "--file",
        "--settle-ms",
        "--timeout-ms",
        "--stop-on-http-error",
      ]);
      if (parsed.positionals.length > 0) {
        throw invalidArg("browser run accepts no positional arguments");
      }
      const inlineSteps = parsed.options.get("--steps");
      const file = parsed.options.get("--file");
      if (inlineSteps !== undefined && file !== undefined) {
        throw invalidArg("--steps and --file are mutually exclusive");
      }
      if (inlineSteps === undefined && file === undefined) {
        throw invalidArg("browser run requires either --steps '<json>' or --file <path|->");
      }
      const rawSteps =
        file !== undefined
          ? await readBoundedFileOrStdin(file, "--file", MAX_STEPS_FILE_BYTES, input.stdin)
          : inlineSteps!;
      let parsedSteps: unknown;
      try {
        parsedSteps = JSON.parse(rawSteps);
      } catch (error) {
        throw invalidArg(
          `--steps is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const settleMs = parseIntOption(parsed, "--settle-ms", 0, 30_000);
      const timeoutMs = parseIntOption(parsed, "--timeout-ms", 1, 120_000);
      const stopOnHttpError = parseBooleanSwitch(parsed, "--stop-on-http-error");
      const params = validateSchema(sidebarBrowserRunParamsSchema, {
        ...(tabKey !== undefined ? { tabKey } : {}),
        steps: parsedSteps,
        ...(settleMs !== undefined ? { settleMs } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(stopOnHttpError !== undefined ? { stopOnHttpError } : {}),
      });
      return {
        command,
        params: params as JsonObject,
        format,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
    }
    case "dialog": {
      rejectUnknownOptions(parsed, ["--tab", "--text", "--settle-ms", "--timeout-ms"]);
      const action = parsed.positionals[0];
      if (action !== "accept" && action !== "dismiss") {
        throw invalidArg("browser dialog requires 'accept [text]' or 'dismiss'");
      }
      const positionalText = parsed.positionals[1];
      const optionText = parsed.options.get("--text");
      if (action === "dismiss") {
        if (parsed.positionals.length > 1 || optionText !== undefined) {
          throw invalidArg("browser dialog dismiss does not accept prompt text");
        }
      } else {
        if (parsed.positionals.length > 2) {
          throw invalidArg("browser dialog accept accepts at most one positional [text] argument");
        }
        if (positionalText !== undefined && optionText !== undefined) {
          throw invalidArg("Pass prompt text either positionally or via --text, not both");
        }
      }
      const promptText = action === "accept" ? (optionText ?? positionalText) : undefined;
      const settleMs = parseIntOption(parsed, "--settle-ms", 0, 30_000);
      const timeoutMs = parseIntOption(parsed, "--timeout-ms", 1, 120_000);
      const params = validateSchema(sidebarBrowserDialogParamsSchema, {
        ...(tabKey !== undefined ? { tabKey } : {}),
        action,
        ...(promptText !== undefined ? { promptText } : {}),
        ...(settleMs !== undefined ? { settleMs } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return {
        command,
        params: params as JsonObject,
        format,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
    }
    case "console": {
      rejectUnknownOptions(parsed, [
        "--tab",
        "--level",
        "--since-open",
        "--all-navigations",
        "--since-action",
        "--grep",
        "--limit",
      ]);
      if (parsed.positionals.length > 0) {
        throw invalidArg("browser console accepts no positional arguments");
      }
      const sinceOpenFlag = parseBooleanSwitch(parsed, "--since-open");
      const allNavFlag = parseBooleanSwitch(parsed, "--all-navigations");
      if (sinceOpenFlag !== undefined && allNavFlag !== undefined) {
        throw invalidArg("--since-open and --all-navigations are mutually exclusive");
      }
      const sinceOpen = allNavFlag === true ? false : (sinceOpenFlag ?? true);
      const level = parsed.options.get("--level");
      const sinceAction = parseIntOption(parsed, "--since-action", 0, Number.MAX_SAFE_INTEGER);
      const grep = parsed.options.get("--grep");
      if (grep !== undefined) assertValidRegex(grep, "--grep");
      const limit = parseIntOption(parsed, "--limit", 1, 200);
      const params = validateSchema(sidebarBrowserConsoleParamsSchema, {
        ...(tabKey !== undefined ? { tabKey } : {}),
        ...(level !== undefined ? { level } : {}),
        sinceOpen,
        ...(sinceAction !== undefined ? { sinceAction } : {}),
        ...(grep !== undefined ? { grep } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return { command, params: params as JsonObject, format };
    }
    case "network": {
      rejectUnknownOptions(parsed, [
        "--tab",
        "--status",
        "--type",
        "--since-open",
        "--all-navigations",
        "--since-action",
        "--grep",
        "--limit",
      ]);
      if (parsed.positionals.length > 0) {
        throw invalidArg("browser network accepts no positional arguments");
      }
      const sinceOpenFlag = parseBooleanSwitch(parsed, "--since-open");
      const allNavFlag = parseBooleanSwitch(parsed, "--all-navigations");
      if (sinceOpenFlag !== undefined && allNavFlag !== undefined) {
        throw invalidArg("--since-open and --all-navigations are mutually exclusive");
      }
      const sinceOpen = allNavFlag === true ? false : (sinceOpenFlag ?? true);
      const status = parsed.options.get("--status");
      const rawType = parsed.options.get("--type");
      const types =
        rawType !== undefined
          ? rawType
              .split(",")
              .map((item) => item.trim())
              .filter((item) => item.length > 0)
          : undefined;
      if (rawType !== undefined && (!types || types.length === 0)) {
        throw invalidArg("--type requires a comma-separated list of resource types");
      }
      const sinceAction = parseIntOption(parsed, "--since-action", 0, Number.MAX_SAFE_INTEGER);
      const grep = parsed.options.get("--grep");
      if (grep !== undefined) assertValidRegex(grep, "--grep");
      const limit = parseIntOption(parsed, "--limit", 1, 200);
      const params = validateSchema(sidebarBrowserNetworkParamsSchema, {
        ...(tabKey !== undefined ? { tabKey } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(types !== undefined ? { types } : {}),
        sinceOpen,
        ...(sinceAction !== undefined ? { sinceAction } : {}),
        ...(grep !== undefined ? { grep } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return { command, params: params as JsonObject, format };
    }
    case "screenshot": {
      rejectUnknownOptions(parsed, ["--tab", "--full-page", "--out"]);
      if (parsed.positionals.length > 0) {
        throw invalidArg("browser screenshot accepts no positional arguments");
      }
      const fullPage = parseBooleanSwitch(parsed, "--full-page");
      const rawOut = parsed.options.get("--out");
      const out =
        rawOut !== undefined ? path.resolve(input.cwd ?? process.cwd(), rawOut) : undefined;
      const params = validateSchema(sidebarBrowserScreenshotParamsSchema, {
        ...(tabKey !== undefined ? { tabKey } : {}),
        ...(fullPage !== undefined ? { fullPage } : {}),
        ...(out !== undefined ? { out } : {}),
      });
      return { command, params: params as JsonObject, format };
    }
    case "run-code": {
      rejectUnknownOptions(parsed, [
        "--tab",
        "--code",
        "--file",
        "--settle-ms",
        "--timeout-ms",
        "--no-snapshot",
      ]);
      if (parsed.positionals.length > 0) {
        throw invalidArg("browser run-code accepts no positional arguments");
      }
      const inlineCode = parsed.options.get("--code");
      const file = parsed.options.get("--file");
      if (inlineCode !== undefined && file !== undefined) {
        throw invalidArg("--code and --file are mutually exclusive");
      }
      if (inlineCode === undefined && file === undefined) {
        throw invalidArg("browser run-code requires either --code '<js>' or --file <path|->");
      }
      const code =
        file !== undefined
          ? await readBoundedFileOrStdin(file, "--file", MAX_CODE_FILE_BYTES, input.stdin)
          : inlineCode!;
      const settleMs = parseIntOption(parsed, "--settle-ms", 0, 30_000);
      const timeoutMs = parseIntOption(parsed, "--timeout-ms", 1, 120_000);
      const noSnapshot = parseBooleanSwitch(parsed, "--no-snapshot");
      const params = validateSchema(sidebarBrowserRunCodeParamsSchema, {
        ...(tabKey !== undefined ? { tabKey } : {}),
        code,
        ...(settleMs !== undefined ? { settleMs } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(noSnapshot !== undefined ? { noSnapshot } : {}),
      });
      return {
        command,
        params: params as JsonObject,
        format,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
    }
    case "handoff": {
      rejectUnknownOptions(parsed, ["--tab", "--reason"]);
      if (parsed.positionals.length > 0) {
        throw invalidArg("browser handoff accepts no positional arguments");
      }
      const reason = parsed.options.get("--reason");
      if (reason === undefined || !reason.trim()) {
        throw invalidArg("browser handoff requires --reason <text>");
      }
      const params = validateSchema(sidebarBrowserHandoffParamsSchema, {
        ...(tabKey !== undefined ? { tabKey } : {}),
        reason,
      });
      return { command, params: params as JsonObject, format };
    }
    case "close": {
      rejectUnknownOptions(parsed, ["--tab", "--force"]);
      if (parsed.positionals.length > 0) {
        throw invalidArg("browser close accepts no positional arguments");
      }
      const force = parseBooleanSwitch(parsed, "--force");
      const params = validateSchema(sidebarBrowserCloseParamsSchema, {
        ...(tabKey !== undefined ? { tabKey } : {}),
        ...(force !== undefined ? { force } : {}),
      });
      return { command, params: params as JsonObject, format };
    }
    case "status": {
      rejectUnknownOptions(parsed, ["--tab"]);
      if (parsed.positionals.length > 0) {
        throw invalidArg("browser status accepts no positional arguments");
      }
      const params = validateSchema(sidebarBrowserStatusParamsSchema, {
        ...(tabKey !== undefined ? { tabKey } : {}),
      });
      return { command, params: params as JsonObject, format };
    }
  }
}

export interface MaterializedInlineFile {
  readonly name: string;
  readonly path: string;
  readonly mediaType?: string | undefined;
  readonly truncated?: boolean | undefined;
}

function sanitizeTabKeySegment(tabKey: string | undefined): string {
  const cleaned = (tabKey ?? "default")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/gu, "_")
    .replace(/^\.+/u, "")
    .slice(0, 128);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "default";
  }
  return cleaned;
}

function assertSafeInlineFileName(name: string): string {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    name.includes(":") ||
    /[\u0000-\u001f\u007f]/u.test(name) ||
    path.isAbsolute(name)
  ) {
    throw invalidArg(`Inline file name '${name}' is unsafe and was rejected`);
  }
  return name;
}

async function atomicWriteBuffer(filePath: string, data: Buffer): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = path.join(path.dirname(filePath), `.tmp-${randomUUID()}`);
  const handle = await open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true });
  }
}

/**
 * Materialize cross-host inline artifacts under `<tempRoot>/codexhost-browser/<tabKey>/<name>`
 * with strict path traversal protection.
 */
export async function materializeSidebarBrowserInlineFiles(input: {
  readonly files: readonly SidebarBrowserInlineFile[];
  readonly tabKey?: string | undefined;
  readonly tempRoot?: string | undefined;
}): Promise<MaterializedInlineFile[]> {
  if (input.files.length === 0) return [];
  const baseRoot = path.resolve(input.tempRoot ?? os.tmpdir(), "codexhost-browser");
  const tabSegment = sanitizeTabKeySegment(input.tabKey);
  const tabDir = path.resolve(baseRoot, tabSegment);
  const tabRel = path.relative(baseRoot, tabDir);
  if (!tabRel || tabRel.startsWith("..") || path.isAbsolute(tabRel)) {
    throw invalidArg("Resolved sidebar browser temp directory escaped base root");
  }
  const results: MaterializedInlineFile[] = [];
  for (const rawFile of input.files) {
    const parsed = sidebarBrowserInlineFileSchema.safeParse(rawFile);
    if (!parsed.success) {
      throw invalidArg("Bridge returned an invalid inlineFile payload");
    }
    const safeName = assertSafeInlineFileName(parsed.data.name);
    const targetPath = path.resolve(tabDir, safeName);
    const relative = path.relative(tabDir, targetPath);
    if (
      !relative ||
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      relative.includes(path.sep)
    ) {
      throw invalidArg(`Inline file path escaped temp directory: ${safeName}`);
    }
    const buffer =
      parsed.data.encoding === "base64"
        ? Buffer.from(parsed.data.content, "base64")
        : Buffer.from(parsed.data.content, "utf8");
    await atomicWriteBuffer(targetPath, buffer);
    results.push({
      name: safeName,
      path: targetPath,
      ...(parsed.data.mediaType ? { mediaType: parsed.data.mediaType } : {}),
      ...(parsed.data.truncated !== undefined ? { truncated: parsed.data.truncated } : {}),
    });
  }
  return results;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clip(value: string, max = MAX_COMPACT_PREVIEW_CHARS): string {
  const single = value.replace(/\s+/gu, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

function extractTabKeyFromResult(value: unknown, fallback?: string): string | undefined {
  if (isRecord(value) && typeof value.tabKey === "string" && value.tabKey.trim()) {
    return value.tabKey;
  }
  return fallback;
}

function formatOpenedTabLines(openedTabs: unknown): string[] {
  if (!Array.isArray(openedTabs)) return [];
  const lines: string[] = [];
  for (const entry of openedTabs) {
    if (!isRecord(entry) || typeof entry.tabKey !== "string" || !entry.tabKey.trim()) continue;
    const url = typeof entry.url === "string" && entry.url.trim() ? ` ${entry.url.trim()}` : "";
    const title =
      typeof entry.title === "string" && entry.title.trim() ? ` "${clip(entry.title, 60)}"` : "";
    lines.push(`[OPENED TABS] ${entry.tabKey}${url}${title} (use --tab ${entry.tabKey} to switch)`);
  }
  return lines;
}

function formatPendingDialogLine(pendingDialog: unknown): string | undefined {
  if (!isRecord(pendingDialog) || typeof pendingDialog.type !== "string") return undefined;
  const message = typeof pendingDialog.message === "string" ? clip(pendingDialog.message, 160) : "";
  const defaultValue =
    pendingDialog.type === "prompt" &&
    typeof pendingDialog.defaultValue === "string" &&
    pendingDialog.defaultValue.length > 0
      ? ` default=${JSON.stringify(clip(pendingDialog.defaultValue, 80))}`
      : "";
  return `[PENDING DIALOG] ${pendingDialog.type}: ${JSON.stringify(message)}${defaultValue} — run 'codexhost browser dialog accept [text]' or 'codexhost browser dialog dismiss'`;
}

function formatObservationLines(
  observation: Record<string, unknown>,
  materializedPaths: readonly MaterializedInlineFile[],
): string[] {
  const lines: string[] = [];
  const failedRequests = Array.isArray(observation.failedRequests)
    ? observation.failedRequests.filter(isRecord)
    : [];
  const pendingRequests = Array.isArray(observation.pendingRequests)
    ? observation.pendingRequests.filter(isRecord)
    : [];
  const pageErrors = Array.isArray(observation.pageErrors)
    ? observation.pageErrors.filter((item): item is string => typeof item === "string")
    : [];
  const consoleErrors = Array.isArray(observation.consoleErrors)
    ? observation.consoleErrors.filter((item): item is string => typeof item === "string")
    : [];
  const hasErrors =
    observation.hasErrors === true ||
    failedRequests.length > 0 ||
    pageErrors.length > 0 ||
    consoleErrors.length > 0;

  if (hasErrors) {
    const parts: string[] = [];
    if (failedRequests.length > 0) parts.push(`${failedRequests.length} failed request(s)`);
    if (pageErrors.length > 0) parts.push(`${pageErrors.length} page error(s)`);
    if (consoleErrors.length > 0) parts.push(`${consoleErrors.length} console error(s)`);
    lines.push(
      `[ERRORS DETECTED] ${parts.length > 0 ? parts.join(", ") : "browser errors reported"}`,
    );
    for (const req of failedRequests) {
      const method = typeof req.method === "string" ? req.method : "REQ";
      const url = typeof req.url === "string" ? req.url : "";
      const outcome =
        typeof req.status === "number"
          ? `HTTP ${req.status}`
          : typeof req.failureText === "string"
            ? req.failureText
            : "FAILED";
      const preview =
        typeof req.bodyPreview === "string" && req.bodyPreview.trim()
          ? ` | ${clip(req.bodyPreview, 160)}`
          : "";
      lines.push(`  [NET] ${method} ${url} -> ${outcome}${preview}`);
    }
    for (const err of pageErrors) {
      lines.push(`  [PAGEERROR] ${clip(err)}`);
    }
    for (const err of consoleErrors) {
      lines.push(`  [CONSOLE.ERROR] ${clip(err)}`);
    }
  }
  const snapshot = isRecord(observation.snapshot) ? observation.snapshot : undefined;
  const modalScoped = observation.modalScoped === true || snapshot?.modalScoped === true;
  if (modalScoped) {
    lines.push("[modal-scoped: clear blocking modal first or pass --full for background]");
  }
  if (pendingRequests.length > 0) {
    lines.push(
      `pending (${pendingRequests.length}): ${pendingRequests
        .slice(0, 5)
        .map(
          (req) =>
            `${typeof req.method === "string" ? req.method : "REQ"} ${typeof req.url === "string" ? req.url : ""}`,
        )
        .join("; ")}`,
    );
  }
  if (snapshot) {
    const mode = typeof snapshot.mode === "string" ? snapshot.mode : "full";
    const text = typeof snapshot.text === "string" ? snapshot.text : "";
    const truncated = snapshot.truncated === true ? " [truncated]" : "";
    lines.push(`snapshot (${mode}${truncated}):`);
    if (text) lines.push(text);
    const localSnap = materializedPaths.find((file) => file.name.startsWith("snap-"));
    const snapFile =
      localSnap?.path ?? (typeof snapshot.file === "string" ? snapshot.file : undefined);
    if (snapFile) lines.push(`snapshotFile: ${snapFile}`);
  }
  return lines;
}

export function formatSidebarBrowserCompactOutput(
  command: SidebarBrowserBridgeCommand,
  value: unknown,
  materializedFiles: readonly MaterializedInlineFile[] = [],
): string {
  const data = isRecord(value) ? value : {};
  const lines: string[] = [];

  if (command === "tabs") {
    const tabs = Array.isArray(data.tabs) ? data.tabs.filter(isRecord) : [];
    if (tabs.length === 0) {
      return "No active sidebar browser tabs.\n";
    }
    for (const tab of tabs) {
      const key = typeof tab.tabKey === "string" ? tab.tabKey : "?";
      const mode = typeof tab.controlMode === "string" ? tab.controlMode : "idle";
      const url =
        typeof tab.displayUrl === "string"
          ? tab.displayUrl
          : typeof tab.url === "string"
            ? tab.url
            : "";
      const title = typeof tab.title === "string" && tab.title ? ` "${clip(tab.title, 80)}"` : "";
      const metaParts: string[] = [];
      if (typeof tab.boundAgentLabel === "string" && tab.boundAgentLabel) {
        metaParts.push(`agent=${tab.boundAgentLabel}`);
      }
      if (typeof tab.boundThreadId === "string" && tab.boundThreadId) {
        metaParts.push(`thread=${tab.boundThreadId}`);
      }
      if (typeof tab.createdByAgent === "boolean") {
        metaParts.push(`createdByAgent=${String(tab.createdByAgent)}`);
      }
      const meta = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
      lines.push(`${key} [${mode}] ${url}${title}${meta}`.trim());
    }
    return `${lines.join("\n")}\n`;
  }

  if (command === "open" || command === "run" || command === "run-code" || command === "dialog") {
    const observation = isRecord(data.observation)
      ? data.observation
      : isRecord(data.snapshot) && typeof data.hasErrors === "boolean"
        ? data
        : undefined;
    const obsLines = observation ? formatObservationLines(observation, materializedFiles) : [];
    const errorLines: string[] = [];
    const restObsLines: string[] = [];
    if (obsLines[0]?.startsWith("[ERRORS DETECTED]")) {
      errorLines.push(obsLines[0]);
      let index = 1;
      while (index < obsLines.length && obsLines[index]?.startsWith("  [")) {
        errorLines.push(obsLines[index]!);
        index += 1;
      }
      restObsLines.push(...obsLines.slice(index));
    } else {
      restObsLines.push(...obsLines);
    }
    lines.push(...errorLines);
    const pendingDialogLine = formatPendingDialogLine(
      data.pendingDialog ?? observation?.pendingDialog,
    );
    if (pendingDialogLine) lines.push(pendingDialogLine);
    lines.push(...formatOpenedTabLines(data.openedTabs));

    const headerParts: string[] = [];
    if (typeof data.tabKey === "string") headerParts.push(`tab=${data.tabKey}`);
    if (command === "dialog" && typeof data.action === "string") {
      headerParts.push(`dialog=${data.action}`);
      if (isRecord(data.handledDialog) && typeof data.handledDialog.type === "string") {
        headerParts.push(`handled=${data.handledDialog.type}`);
      }
    }
    const url =
      typeof data.url === "string"
        ? data.url
        : typeof data.displayUrl === "string"
          ? data.displayUrl
          : undefined;
    if (url) headerParts.push(`url=${url}`);
    const rev =
      typeof observation?.rev === "string"
        ? observation.rev
        : typeof data.rev === "string"
          ? data.rev
          : undefined;
    if (rev) headerParts.push(`rev=${rev}`);
    if (typeof observation?.settled === "boolean") {
      headerParts.push(`settled=${String(observation.settled)}`);
    }
    if (typeof data.completedSteps === "number") {
      const total = typeof data.totalSteps === "number" ? `/${data.totalSteps}` : "";
      headerParts.push(`completedSteps=${data.completedSteps}${total}`);
    }
    if (typeof data.forwardScope === "string") {
      headerParts.push(`forwardScope=${data.forwardScope}`);
    }
    if (headerParts.length > 0) lines.push(headerParts.join(" "));
    if (command === "run-code" && data.result !== undefined) {
      const rendered = typeof data.result === "string" ? data.result : JSON.stringify(data.result);
      lines.push(`result: ${rendered}`);
    }
    lines.push(...restObsLines);
    for (const file of materializedFiles) {
      if (!lines.some((line) => line.includes(file.path))) {
        lines.push(`saved: ${file.path}`);
      }
    }
    return `${lines.join("\n")}\n`;
  }

  if (command === "snapshot") {
    const pendingDialogLine = formatPendingDialogLine(data.pendingDialog);
    if (pendingDialogLine) lines.push(pendingDialogLine);
    const headerParts: string[] = [];
    if (typeof data.tabKey === "string") headerParts.push(`tab=${data.tabKey}`);
    if (typeof data.rev === "string") headerParts.push(`rev=${data.rev}`);
    const url =
      typeof data.url === "string"
        ? data.url
        : typeof data.displayUrl === "string"
          ? data.displayUrl
          : undefined;
    if (url) headerParts.push(`url=${url}`);
    if (typeof data.title === "string" && data.title)
      headerParts.push(`title="${clip(data.title, 80)}"`);
    if (headerParts.length > 0) lines.push(headerParts.join(" "));
    const nestedSnap = isRecord(data.snapshot) ? data.snapshot : undefined;
    const modalScoped = data.modalScoped === true || nestedSnap?.modalScoped === true;
    if (modalScoped) {
      lines.push("[modal-scoped: clear blocking modal first or pass --full for background]");
    }
    const text =
      typeof data.text === "string"
        ? data.text
        : typeof nestedSnap?.text === "string"
          ? nestedSnap.text
          : "";
    if (text) lines.push(text);
    const localPath = materializedFiles[0]?.path;
    const file =
      localPath ??
      (typeof data.snapshotFile === "string"
        ? data.snapshotFile
        : typeof data.file === "string"
          ? data.file
          : typeof nestedSnap?.file === "string"
            ? nestedSnap.file
            : undefined);
    if (file) lines.push(`snapshotFile: ${file}`);
    return `${lines.join("\n")}\n`;
  }

  if (command === "console") {
    const entries = Array.isArray(data.entries)
      ? data.entries.filter(isRecord)
      : Array.isArray(data.items)
        ? data.items.filter(isRecord)
        : [];
    const tabPart = typeof data.tabKey === "string" ? `tab=${data.tabKey} ` : "";
    lines.push(`${tabPart}console entries=${entries.length}`);
    for (const entry of entries) {
      const seq = typeof entry.seq === "number" ? `#${entry.seq}` : "#?";
      const rawLevel = typeof entry.level === "string" ? entry.level : "log";
      const tag =
        rawLevel === "pageerror" || entry.source === "pageerror"
          ? "[PAGEERROR]"
          : rawLevel === "error"
            ? "[ERROR]"
            : rawLevel === "warn"
              ? "[WARN]"
              : `[${rawLevel.toUpperCase()}]`;
      const text = typeof entry.text === "string" ? clip(entry.text) : "";
      lines.push(`  ${tag} ${seq} ${text}`);
    }
    const logFile =
      materializedFiles[0]?.path ?? (typeof data.logFile === "string" ? data.logFile : undefined);
    if (logFile) lines.push(`logFile: ${logFile}`);
    return `${lines.join("\n")}\n`;
  }

  if (command === "network") {
    const entries = Array.isArray(data.entries)
      ? data.entries.filter(isRecord)
      : Array.isArray(data.items)
        ? data.items.filter(isRecord)
        : [];
    const tabPart = typeof data.tabKey === "string" ? `tab=${data.tabKey} ` : "";
    lines.push(`${tabPart}network entries=${entries.length}`);
    for (const entry of entries) {
      const seq = typeof entry.seq === "number" ? `#${entry.seq}` : "#?";
      const method = typeof entry.method === "string" ? entry.method : "GET";
      const status =
        typeof entry.status === "number"
          ? String(entry.status)
          : typeof entry.failureText === "string"
            ? `FAILED(${entry.failureText})`
            : "PENDING";
      const type = typeof entry.resourceType === "string" ? entry.resourceType : "other";
      const dur = typeof entry.durationMs === "number" ? `${Math.round(entry.durationMs)}ms` : "-";
      const url = typeof entry.url === "string" ? entry.url : "";
      const preview =
        typeof entry.bodyPreview === "string" && entry.bodyPreview.trim()
          ? ` | ${clip(entry.bodyPreview, 120)}`
          : "";
      lines.push(`  ${seq} ${method} ${status} ${type} ${dur} ${url}${preview}`);
    }
    const logFile =
      materializedFiles[0]?.path ?? (typeof data.logFile === "string" ? data.logFile : undefined);
    if (logFile) lines.push(`logFile: ${logFile}`);
    return `${lines.join("\n")}\n`;
  }

  if (command === "screenshot") {
    const pendingDialogLine = formatPendingDialogLine(data.pendingDialog);
    if (data.blockedByDialog === true || (pendingDialogLine && !data.file && !data.path)) {
      if (pendingDialogLine) lines.push(pendingDialogLine);
      const tabPart = typeof data.tabKey === "string" ? `tab=${data.tabKey} ` : "";
      const note =
        typeof data.message === "string" && data.message
          ? data.message
          : "Screenshot deferred while native dialog is open.";
      lines.push(`${tabPart}${note}`.trim());
      return `${lines.join("\n")}\n`;
    }
    const file =
      materializedFiles[0]?.path ??
      (typeof data.path === "string" ? data.path : typeof data.file === "string" ? data.file : "");
    const meta: string[] = [];
    if (typeof data.tabKey === "string") meta.push(`tab=${data.tabKey}`);
    if (
      isRecord(data.viewport) &&
      typeof data.viewport.width === "number" &&
      typeof data.viewport.height === "number"
    ) {
      meta.push(`viewport=${data.viewport.width}x${data.viewport.height}`);
    } else if (typeof data.width === "number" && typeof data.height === "number") {
      meta.push(`viewport=${data.width}x${data.height}`);
    }
    if (typeof data.fullPage === "boolean") meta.push(`fullPage=${String(data.fullPage)}`);
    const suffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
    return `screenshot: ${file}${suffix}\n`;
  }

  if (command === "handoff") {
    const parts: string[] = [];
    if (typeof data.tabKey === "string") parts.push(`tab=${data.tabKey}`);
    parts.push(`mode=${typeof data.controlMode === "string" ? data.controlMode : "awaiting_user"}`);
    if (typeof data.reason === "string" && data.reason.trim()) {
      parts.push(`reason=${JSON.stringify(clip(data.reason, 160))}`);
    }
    const url =
      typeof data.displayUrl === "string"
        ? data.displayUrl
        : typeof data.url === "string"
          ? data.url
          : undefined;
    if (url) parts.push(`url=${url}`);
    return `handoff ${parts.join(" ")} — end this turn and wait for the user to hand control back\n`;
  }

  if (command === "close") {
    const tabPart = typeof data.tabKey === "string" ? `tab=${data.tabKey}` : "closed";
    const closedPart = data.closed === false ? "not-closed" : "closed";
    return `${closedPart} ${tabPart}\n`;
  }

  if (command === "status") {
    const parts: string[] = [];
    if (typeof data.tabKey === "string") parts.push(`tab=${data.tabKey}`);
    if (typeof data.controlMode === "string") parts.push(`mode=${data.controlMode}`);
    if (typeof data.rev === "string") parts.push(`rev=${data.rev}`);
    if (typeof data.actionSeq === "number") parts.push(`actionSeq=${data.actionSeq}`);
    if (isRecord(data.errorCounts)) {
      const entries = Object.entries(data.errorCounts).filter(
        ([, count]) => typeof count === "number" && Number.isFinite(count),
      ) as Array<[string, number]>;
      const total = entries.reduce((sum, [, count]) => sum + count, 0);
      const nonZero = entries
        .filter(([, count]) => count > 0)
        .map(([key, count]) => `${key}=${count}`);
      parts.push(
        nonZero.length > 0 ? `errors=${total} (${nonZero.join(", ")})` : `errors=${total}`,
      );
    } else if (typeof data.errorCount === "number") {
      parts.push(`errors=${data.errorCount}`);
    }
    const url =
      typeof data.displayUrl === "string"
        ? data.displayUrl
        : typeof data.url === "string"
          ? data.url
          : undefined;
    if (url) parts.push(`url=${url}`);
    const pendingDialogLine = formatPendingDialogLine(data.pendingDialog);
    if (pendingDialogLine) {
      return `${pendingDialogLine}\n${parts.join(" ") || JSON.stringify(value)}\n`;
    }
    return `${parts.join(" ") || JSON.stringify(value)}\n`;
  }

  return `${JSON.stringify(value, null, 2)}\n`;
}

export async function runSidebarBrowserCli(input: {
  readonly command: string | undefined;
  readonly arguments: readonly string[];
  readonly cwd?: string | undefined;
  readonly stdin?: (Readable & { isTTY?: boolean }) | undefined;
  readonly callerThreadId?: string | undefined;
  readonly tempRoot?: string | undefined;
  readonly request: (path: string, body: Record<string, unknown>) => Promise<unknown>;
}): Promise<string> {
  const help = sidebarBrowserCliHelp(input.command, input.arguments);
  if (help !== undefined) return help;

  const parsed = await parseSidebarBrowserCommand({
    command: input.command,
    arguments: input.arguments,
    cwd: input.cwd,
    stdin: input.stdin,
  });
  let rawResponse: unknown;
  try {
    rawResponse = await input.request(SIDEBAR_BROWSER_CONTROL_ROUTE, {
      command: parsed.command,
      params: parsed.params,
      ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
      ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
    });
  } catch (error) {
    if (error instanceof SidebarBrowserBridgeClientError) {
      throw enrichSidebarBrowserError(error.code, error.message, error.details);
    }
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof (error as { code?: unknown }).code === "string" &&
      sidebarBrowserErrorHint((error as { code: string }).code) !== undefined
    ) {
      const errObj = error as {
        code: SidebarBrowserErrorCode;
        message?: unknown;
        details?: Record<string, unknown>;
      };
      throw enrichSidebarBrowserError(
        errObj.code,
        typeof errObj.message === "string" ? errObj.message : "",
        errObj.details,
      );
    }
    throw error;
  }

  const envelope = isRecord(rawResponse) ? rawResponse : { value: rawResponse as JsonValue };
  const value = "value" in envelope ? envelope.value : rawResponse;
  const inlineList: SidebarBrowserInlineFile[] = [];
  if (isRecord(envelope.inlineFile)) {
    inlineList.push(envelope.inlineFile as SidebarBrowserInlineFile);
  }
  if (Array.isArray(envelope.inlineFiles)) {
    for (const entry of envelope.inlineFiles) {
      inlineList.push(entry as SidebarBrowserInlineFile);
    }
  }
  const tabKey = extractTabKeyFromResult(
    value,
    typeof parsed.params.tabKey === "string" ? parsed.params.tabKey : undefined,
  );
  const materializedFiles = await materializeSidebarBrowserInlineFiles({
    files: inlineList,
    tabKey,
    tempRoot: input.tempRoot,
  });

  if (parsed.format === "json") {
    const jsonPayload =
      materializedFiles.length > 0 && isRecord(value)
        ? {
            ...value,
            localFiles: materializedFiles,
            ...(materializedFiles.length === 1 ? { localPath: materializedFiles[0]!.path } : {}),
          }
        : materializedFiles.length > 0
          ? { value, localFiles: materializedFiles }
          : value;
    return `${JSON.stringify(jsonPayload, null, 2)}\n`;
  }

  return formatSidebarBrowserCompactOutput(parsed.command, value, materializedFiles);
}
