import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";

import {
  UI_CARD_HTML_MAX_HEIGHT,
  UI_CARD_HTML_MIN_HEIGHT,
  UI_CARD_MAX_HTML_BYTES,
  UI_CARD_WAIT_DEFAULT_SECONDS,
  UI_CARD_WAIT_MAX_SECONDS,
  summarizeUiCardSubmission,
  uiCardSpecPayloadSchema,
  type UiCardRecord,
} from "@codexhost/shared-contracts";

import {
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
  DELEGATION_THREAD_ID_ENV,
  NATIVE_CODEX_THREAD_ID_ENV,
  DelegationControlError,
  type DelegationControlErrorCode,
} from "./delegation-types.js";
import {
  UI_CARDS_CLI_CREATE,
  UI_CARDS_CLI_WAIT,
  UI_CARDS_CLI_WITHDRAW,
} from "./ui-cards-control-routes.js";
import { formatUiCardValidationError, type WaitForUiCardResult } from "./ui-cards-service.js";

const MAX_SPEC_FILE_BYTES = 2 * 1024 * 1024;

export const UI_CLI_HELP = `usage: codexhost ui <decide|render|withdraw> [options]

Render interactive UI Cards inside the current CodexHost-managed session.
Only available inside a CodexHost-managed session (requires CODEXHOST_THREAD_ID and CODEXHOST_RUNTIME_TOKEN).

Commands:
  decide    Render a 2-4 option visual comparison decision card (image or offline HTML previews)
  render    Render a native declarative interactive card (--mode spec) or offline sandboxed HTML card (--mode html)
  withdraw  Withdraw a pending UI Card (marks it expired/withdrawn)

Run \`codexhost ui <command> --help\` for detailed usage.
`;

const UI_SUBCOMMAND_HELP: Readonly<Record<string, string>> = {
  decide: `usage: codexhost ui decide --file <path|-> [--wait [seconds]] [--room <roomId>] [--format json|text]

Create a visual comparison decision card from a JSON spec file (or stdin with --file -).
Each option preview supports { "image": "<path>", "alt": "..." } (relative paths resolve against cwd; Host ingests into managed assets) or { "html": "<offline-html>" }.
With --wait [seconds] (default ${UI_CARD_WAIT_DEFAULT_SECONDS}s, max ${UI_CARD_WAIT_MAX_SECONDS}s), waits for submission or dismissal; on timeout exits 0 with status "pending_async" so you can end your turn and let CodexHost deliver the decision asynchronously.
`,
  render: `usage:
  codexhost ui render --mode spec --file <path|-> [--title <text>] [--description <text>] [--interaction passive|blocking] [--wait [seconds]] [--room <roomId>] [--format json|text]
  codexhost ui render --mode html --file <path|-> [--title <text>] [--description <text>] [--interaction passive|blocking] [--height <px>] [--wait [seconds]] [--room <roomId>] [--format json|text]

Modes:
  --mode spec  Create a native declarative interactive card from a JSON spec file/stdin (no iframe, native theme & mobile layout, local safe expression evaluation).
               Explicit --title / --description / --interaction flags override matching JSON fields; --interaction defaults to passive.
  --mode html  Create an offline sandboxed HTML interactive card from a raw HTML file/stdin (requires --title) or a JSON spec file/stdin.
               --interaction defaults to passive; use blocking when the HTML calls window.codexhostUi.submit(value, { summary?, state? }) or window.codexhostUi.dismiss().

With --wait [seconds] (default ${UI_CARD_WAIT_DEFAULT_SECONDS}s, max ${UI_CARD_WAIT_MAX_SECONDS}s), waits for blocking submission; on timeout exits 0 with status "pending_async".
`,
  withdraw: `usage: codexhost ui withdraw <cardId> [--reason <text>] [--format json|text]

Withdraw a pending UI Card and mark it expired (reason: withdrawn).
`,
};

export function uiCliHelp(args: readonly string[]): string | undefined {
  if (args.length === 0) return UI_CLI_HELP;
  const [first, second] = args;
  if (first === "--help" || first === "-h") return UI_CLI_HELP;
  if (first === "help") {
    return second ? (UI_SUBCOMMAND_HELP[second] ?? UI_CLI_HELP) : UI_CLI_HELP;
  }
  if (args.includes("--help") || args.includes("-h")) {
    return (first ? UI_SUBCOMMAND_HELP[first] : undefined) ?? UI_CLI_HELP;
  }
  return undefined;
}

function invalid(message: string): DelegationControlError {
  return new DelegationControlError("INVALID_ARGUMENT", message);
}

interface ParsedUiArgs {
  readonly positionals: string[];
  readonly options: Map<string, string>;
  readonly waitPresent: boolean;
  readonly waitSeconds?: number | undefined;
}

const VALUE_FLAGS = new Set([
  "--file",
  "--format",
  "--mode",
  "--title",
  "--description",
  "--interaction",
  "--height",
  "--reason",
  "--room",
]);

function parseUiArguments(args: readonly string[]): ParsedUiArgs {
  const positionals: string[] = [];
  const options = new Map<string, string>();
  let waitPresent = false;
  let waitSeconds: number | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--wait" || token.startsWith("--wait=")) {
      waitPresent = true;
      let rawSeconds: string | undefined;
      if (token.startsWith("--wait=")) {
        rawSeconds = token.slice("--wait=".length);
      } else {
        const next = args[i + 1];
        if (next !== undefined && /^[0-9]+$/u.test(next)) {
          rawSeconds = next;
          i += 1;
        }
      }
      if (rawSeconds !== undefined) {
        const parsed = /^[0-9]+$/u.test(rawSeconds) ? Number(rawSeconds) : Number.NaN;
        if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > UI_CARD_WAIT_MAX_SECONDS) {
          throw invalid(
            `--wait must be a positive integer between 1 and ${UI_CARD_WAIT_MAX_SECONDS} seconds`,
          );
        }
        waitSeconds = parsed;
      }
      continue;
    }
    if (token.startsWith("--")) {
      const eqIndex = token.indexOf("=");
      const name = eqIndex === -1 ? token : token.slice(0, eqIndex);
      if (!VALUE_FLAGS.has(name)) {
        throw invalid(`Unknown option '${name}'`);
      }
      let value: string | undefined;
      if (eqIndex !== -1) {
        value = token.slice(eqIndex + 1);
      } else {
        value = args[i + 1];
        if (value === undefined) throw invalid(`Missing value for ${name}`);
        i += 1;
      }
      options.set(name, value);
      continue;
    }
    positionals.push(token);
  }

  return { positionals, options, waitPresent, waitSeconds };
}

function rejectUnknownOptions(parsed: ParsedUiArgs, allowed: readonly string[]): void {
  const set = new Set([...allowed, "--format"]);
  for (const key of parsed.options.keys()) {
    if (!set.has(key)) throw invalid(`Unknown option '${key}'`);
  }
}

async function readTextSource(
  source: string,
  cwd: string,
  stdin: (Readable & { isTTY?: boolean }) | undefined,
): Promise<string> {
  if (source === "-") {
    const stream = stdin ?? process.stdin;
    if (stream.isTTY) {
      throw invalid(
        "--file - cannot read from an interactive terminal; pipe input or use a heredoc",
      );
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > MAX_SPEC_FILE_BYTES) {
        throw invalid(`Input exceeds maximum size of ${MAX_SPEC_FILE_BYTES} bytes`);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const resolved = path.resolve(cwd, source);
  const fileStat = await stat(resolved).catch((error: unknown) => {
    throw invalid(
      `Could not read file '${source}': ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  if (!fileStat.isFile()) {
    throw invalid(`File '${source}' must be a regular file`);
  }
  if (fileStat.size > MAX_SPEC_FILE_BYTES) {
    throw invalid(`File '${source}' exceeds maximum size of ${MAX_SPEC_FILE_BYTES} bytes`);
  }
  const data = await readFile(resolved).catch((error: unknown) => {
    throw invalid(
      `Could not read file '${source}': ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  if (data.byteLength > MAX_SPEC_FILE_BYTES) {
    throw invalid(`File '${source}' exceeds maximum size of ${MAX_SPEC_FILE_BYTES} bytes`);
  }
  return data.toString("utf8");
}

function requireManagedSession(environment: NodeJS.ProcessEnv): {
  readonly endpoint: string;
  readonly token: string;
  readonly threadId: string;
} {
  const token = environment[DELEGATION_RUNTIME_TOKEN_ENV]?.trim();
  const endpoint = environment[DELEGATION_RUNTIME_ENDPOINT_ENV]?.trim();
  const threadId = (
    environment[DELEGATION_THREAD_ID_ENV] ||
    environment[NATIVE_CODEX_THREAD_ID_ENV] ||
    ""
  ).trim();
  if (!threadId || !token || !endpoint) {
    throw new DelegationControlError(
      "FORBIDDEN",
      "仅限 CodexHost 托管会话内调用 (codexhost ui requires CODEXHOST_THREAD_ID, CODEXHOST_RUNTIME_TOKEN, and CODEXHOST_RUNTIME_ENDPOINT)",
    );
  }
  return { endpoint, token, threadId };
}

async function postControlRequest<T>(input: {
  readonly endpoint: string;
  readonly token: string;
  readonly route: string;
  readonly body: Record<string, unknown>;
  readonly fetchImpl?: typeof fetch | undefined;
}): Promise<T> {
  let response: Response;
  try {
    response = await (input.fetchImpl ?? fetch)(new URL(input.route, input.endpoint), {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(input.body),
      redirect: "error",
    });
  } catch (error) {
    throw new DelegationControlError(
      "RUNTIME_UNREACHABLE",
      `Host Runtime could not be reached: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: { error?: { code?: unknown; message?: unknown; details?: unknown } };
  try {
    const raw: unknown = await response.json();
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error("Expected JSON object");
    }
    parsed = raw as typeof parsed;
  } catch {
    throw new DelegationControlError(
      "RUNTIME_UNREACHABLE",
      `Host Runtime returned an unreadable response (HTTP ${response.status})`,
    );
  }
  if (!response.ok || parsed.error) {
    const code = typeof parsed.error?.code === "string" ? parsed.error.code : "INTERNAL_ERROR";
    const message =
      typeof parsed.error?.message === "string" ? parsed.error.message : "Runtime request failed";
    throw new DelegationControlError(
      code as DelegationControlErrorCode,
      message,
      parsed.error?.details as Record<string, unknown> | undefined,
    );
  }
  return parsed as unknown as T;
}

function formatCardTextOutput(
  card: UiCardRecord,
  waitStatus?: WaitForUiCardResult["status"],
): string {
  const status = waitStatus ?? card.status;
  const lines = [`cardId: ${card.cardId}`, `kind: ${card.kind}`, `status: ${status}`];
  if (status === "pending_async") {
    lines.push(
      "note: Wait timed out while the card is still pending. End your turn cleanly; CodexHost will deliver the user's decision asynchronously once submitted.",
    );
  } else if (status === "pending") {
    lines.push(
      card.interactionMode === "blocking"
        ? "note: Card is pending user input. End your turn and CodexHost will deliver the user's decision asynchronously."
        : "note: Passive card rendered.",
    );
  } else {
    lines.push(`summary: ${summarizeUiCardSubmission(card)}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatOutput(
  format: "json" | "text",
  card: UiCardRecord,
  waitStatus?: WaitForUiCardResult["status"],
): string {
  if (format === "text") {
    return formatCardTextOutput(card, waitStatus);
  }
  const payload =
    waitStatus !== undefined
      ? {
          status: waitStatus,
          cardId: card.cardId,
          card,
          ...(waitStatus === "pending_async"
            ? {
                message:
                  "Wait timed out while the card is still pending; end your turn and wait for asynchronous delivery.",
              }
            : {}),
        }
      : {
          status: card.status,
          cardId: card.cardId,
          card,
        };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function resolveDecideOptionImages(
  spec: Record<string, unknown>,
  cwd: string,
): Record<string, unknown> {
  if (!Array.isArray(spec.options)) {
    throw invalid("Decide JSON spec must include an 'options' array");
  }
  const options = spec.options.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalid("Each decide option must be an object");
    }
    const option = entry as Record<string, unknown>;
    const preview = option.preview;
    if (!preview || typeof preview !== "object" || Array.isArray(preview)) {
      throw invalid("Each decide option must include a 'preview' object");
    }
    const previewObj = preview as Record<string, unknown>;
    if (typeof previewObj.image === "string") {
      return {
        ...option,
        preview: {
          ...previewObj,
          image: path.resolve(cwd, previewObj.image),
        },
      };
    }
    return option;
  });
  return { ...spec, options };
}

function parseOptionalHeight(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = /^[0-9]+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < UI_CARD_HTML_MIN_HEIGHT ||
    parsed > UI_CARD_HTML_MAX_HEIGHT
  ) {
    throw invalid(
      `--height must be an integer between ${UI_CARD_HTML_MIN_HEIGHT} and ${UI_CARD_HTML_MAX_HEIGHT}`,
    );
  }
  return parsed;
}

export async function runUiCardsCli(input: {
  readonly command: string | undefined;
  readonly arguments: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd?: string | undefined;
  readonly stdin?: (Readable & { isTTY?: boolean }) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}): Promise<string> {
  const fullArgs = input.command !== undefined ? [input.command, ...input.arguments] : [];
  const help = uiCliHelp(fullArgs);
  if (help !== undefined) return help;

  const command = input.command;
  if (command !== "decide" && command !== "render" && command !== "withdraw") {
    throw invalid(`Unknown ui command '${command ?? ""}'. Run \`codexhost ui --help\`.`);
  }

  const session = requireManagedSession(input.environment);
  const cwd = input.cwd ?? process.cwd();
  const parsed = parseUiArguments(input.arguments);
  const formatRaw = parsed.options.get("--format") ?? "json";
  if (formatRaw !== "json" && formatRaw !== "text") {
    throw invalid("--format must be json or text");
  }
  const format = formatRaw;

  if (command === "decide") {
    rejectUnknownOptions(parsed, ["--file", "--room"]);
    if (parsed.positionals.length > 0) {
      throw invalid("ui decide takes no positional arguments");
    }
    const file = parsed.options.get("--file");
    if (!file) throw invalid("ui decide requires --file <path|->");
    const rawText = await readTextSource(file, cwd, input.stdin);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (error) {
      throw invalid(
        `Invalid decide JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      throw invalid("Decide spec must be a JSON object");
    }
    const normalized = resolveDecideOptionImages(parsedJson as Record<string, unknown>, cwd);
    const roomId =
      parsed.options.get("--room") ??
      (typeof normalized.roomId === "string" ? normalized.roomId : undefined);
    const created = await postControlRequest<{ card: UiCardRecord }>({
      endpoint: session.endpoint,
      token: session.token,
      route: UI_CARDS_CLI_CREATE,
      body: {
        ...normalized,
        kind: "decide",
        threadId: session.threadId,
        ...(roomId ? { roomId } : {}),
      },
      fetchImpl: input.fetchImpl,
    });
    if (parsed.waitPresent) {
      const waited = await postControlRequest<WaitForUiCardResult>({
        endpoint: session.endpoint,
        token: session.token,
        route: UI_CARDS_CLI_WAIT,
        body: {
          cardId: created.card.cardId,
          threadId: session.threadId,
          ...(parsed.waitSeconds !== undefined ? { timeoutSeconds: parsed.waitSeconds } : {}),
        },
        fetchImpl: input.fetchImpl,
      });
      return formatOutput(format, waited.card, waited.status);
    }
    return formatOutput(format, created.card);
  }

  if (command === "render") {
    rejectUnknownOptions(parsed, [
      "--mode",
      "--file",
      "--title",
      "--description",
      "--interaction",
      "--height",
      "--room",
    ]);
    if (parsed.positionals.length > 0) {
      throw invalid("ui render takes no positional arguments");
    }
    const mode = parsed.options.get("--mode");
    if (mode !== "html" && mode !== "spec") {
      throw invalid("ui render requires --mode spec or --mode html");
    }
    const file = parsed.options.get("--file");
    if (!file) throw invalid("ui render requires --file <path|->");
    const rawText = await readTextSource(file, cwd, input.stdin);

    let createBody: Record<string, unknown>;
    if (mode === "spec") {
      if (parsed.options.has("--height")) {
        throw invalid("--height is only supported with --mode html");
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch (error) {
        throw invalid(
          `Invalid spec JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
        throw invalid("Spec payload must be a JSON object");
      }
      const specObj = parsedJson as Record<string, unknown>;
      if (specObj.kind !== undefined && specObj.kind !== "spec") {
        throw invalid("Spec JSON 'kind' must be 'spec'");
      }
      const title =
        parsed.options.get("--title") ??
        (typeof specObj.title === "string" ? specObj.title : undefined);
      if (!title || !title.trim()) {
        throw invalid("ui render --mode spec requires --title <text> (or 'title' in JSON spec)");
      }
      const description =
        parsed.options.get("--description") ??
        (typeof specObj.description === "string" ? specObj.description : undefined);
      const interactionMode =
        parsed.options.get("--interaction") ??
        (typeof specObj.interactionMode === "string" ? specObj.interactionMode : "passive");
      if (interactionMode !== "passive" && interactionMode !== "blocking") {
        throw invalid("--interaction must be 'passive' or 'blocking'");
      }
      const validated = uiCardSpecPayloadSchema.safeParse({
        kind: "spec",
        title,
        ...(description !== undefined ? { description } : {}),
        interactionMode,
        ...(specObj.initialState !== undefined ? { initialState: specObj.initialState } : {}),
        nodes: specObj.nodes,
        ...(specObj.submitLabel !== undefined ? { submitLabel: specObj.submitLabel } : {}),
        ...(specObj.dismissLabel !== undefined ? { dismissLabel: specObj.dismissLabel } : {}),
        ...(specObj.allowDismiss !== undefined ? { allowDismiss: specObj.allowDismiss } : {}),
      });
      if (!validated.success) {
        throw invalid(
          formatUiCardValidationError(validated.error.issues, "Invalid spec card payload"),
        );
      }
      const roomId =
        parsed.options.get("--room") ??
        (typeof specObj.roomId === "string" ? specObj.roomId : undefined);
      createBody = {
        ...validated.data,
        threadId: session.threadId,
        ...(roomId ? { roomId } : {}),
        ...(typeof specObj.turnId === "string" ? { turnId: specObj.turnId } : {}),
        ...(typeof specObj.anchorAfterItemId === "string"
          ? { anchorAfterItemId: specObj.anchorAfterItemId }
          : {}),
      };
    } else {
      let jsonSpec: Record<string, unknown> | undefined;
      if (rawText.trimStart().startsWith("{")) {
        try {
          const candidate: unknown = JSON.parse(rawText);
          if (
            candidate &&
            typeof candidate === "object" &&
            !Array.isArray(candidate) &&
            typeof (candidate as Record<string, unknown>).html === "string"
          ) {
            jsonSpec = candidate as Record<string, unknown>;
          }
        } catch {
          // Treat as raw HTML when not valid JSON.
        }
      }
      const html = jsonSpec ? (jsonSpec.html as string) : rawText;
      if (Buffer.byteLength(html, "utf8") > UI_CARD_MAX_HTML_BYTES) {
        throw invalid(`HTML payload exceeds ${UI_CARD_MAX_HTML_BYTES} UTF-8 bytes`);
      }
      const title =
        parsed.options.get("--title") ??
        (typeof jsonSpec?.title === "string" ? jsonSpec.title : undefined);
      if (!title || !title.trim()) {
        throw invalid("ui render requires --title <text> (or 'title' in JSON spec)");
      }
      const description =
        parsed.options.get("--description") ??
        (typeof jsonSpec?.description === "string" ? jsonSpec.description : undefined);
      const interactionMode =
        parsed.options.get("--interaction") ??
        (typeof jsonSpec?.interactionMode === "string" ? jsonSpec.interactionMode : "passive");
      if (interactionMode !== "passive" && interactionMode !== "blocking") {
        throw invalid("--interaction must be 'passive' or 'blocking'");
      }
      const initialHeight =
        parseOptionalHeight(parsed.options.get("--height")) ??
        (typeof jsonSpec?.initialHeight === "number" ? jsonSpec.initialHeight : undefined);
      const roomId =
        parsed.options.get("--room") ??
        (typeof jsonSpec?.roomId === "string" ? jsonSpec.roomId : undefined);
      createBody = {
        kind: "html",
        threadId: session.threadId,
        title,
        ...(description !== undefined ? { description } : {}),
        interactionMode,
        html,
        ...(initialHeight !== undefined ? { initialHeight } : {}),
        ...(roomId ? { roomId } : {}),
      };
    }
    const created = await postControlRequest<{ card: UiCardRecord }>({
      endpoint: session.endpoint,
      token: session.token,
      route: UI_CARDS_CLI_CREATE,
      body: createBody,
      fetchImpl: input.fetchImpl,
    });
    if (parsed.waitPresent) {
      const waited = await postControlRequest<WaitForUiCardResult>({
        endpoint: session.endpoint,
        token: session.token,
        route: UI_CARDS_CLI_WAIT,
        body: {
          cardId: created.card.cardId,
          threadId: session.threadId,
          ...(parsed.waitSeconds !== undefined ? { timeoutSeconds: parsed.waitSeconds } : {}),
        },
        fetchImpl: input.fetchImpl,
      });
      return formatOutput(format, waited.card, waited.status);
    }
    return formatOutput(format, created.card);
  }

  // withdraw
  rejectUnknownOptions(parsed, ["--reason"]);
  if (parsed.waitPresent) {
    throw invalid("ui withdraw does not support --wait");
  }
  if (parsed.positionals.length !== 1) {
    throw invalid("ui withdraw requires exactly one <cardId> argument");
  }
  const cardId = parsed.positionals[0]!;
  const reason = parsed.options.get("--reason");
  const result = await postControlRequest<{ card: UiCardRecord }>({
    endpoint: session.endpoint,
    token: session.token,
    route: UI_CARDS_CLI_WITHDRAW,
    body: {
      cardId,
      threadId: session.threadId,
      ...(reason !== undefined ? { reason } : {}),
    },
    fetchImpl: input.fetchImpl,
  });
  return formatOutput(format, result.card);
}
