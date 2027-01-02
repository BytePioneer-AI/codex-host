import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";

import {
  ARTIFACT_ERROR_CODES,
  ARTIFACT_INLINE_FILE_MAX_BYTES,
  formatArtifactLink,
  inferArtifactKindFromPath,
  type ArtifactAgentPolicyApplyResult,
  type ArtifactAgentPolicyScanResult,
  type ArtifactCommentRecord,
  type ArtifactCommentsListResult,
  type ArtifactDetail,
  type ArtifactImportWorkspaceBatchResult,
  type ArtifactListResult,
  type ArtifactListVersionsResult,
  type ArtifactPolicyAgentId,
  type ArtifactReadFileResult,
  type ArtifactScanSessionsResult,
  type ArtifactSummary,
  type ArtifactVersionSummary,
} from "@codexhost/shared-contracts";

import {
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
  DELEGATION_THREAD_ID_ENV,
  NATIVE_CODEX_THREAD_ID_ENV,
  DelegationControlError,
  type DelegationControlErrorCode,
} from "../delegation-types.js";
import { missingHostEnvironment } from "../delegation-runtime-connection.js";
import {
  ARTIFACTS_CLI_COMMENTS_LIST,
  ARTIFACTS_CLI_COMMENTS_REPLY,
  ARTIFACTS_CLI_COMMENTS_RESOLVE,
  ARTIFACTS_CLI_CREATE,
  ARTIFACTS_CLI_DELETE,
  ARTIFACTS_CLI_LIST,
  ARTIFACTS_CLI_POLICY_APPLY,
  ARTIFACTS_CLI_POLICY_SCAN,
  ARTIFACTS_CLI_READ,
  ARTIFACTS_CLI_RESTORE,
  ARTIFACTS_CLI_SESSIONS_IMPORT,
  ARTIFACTS_CLI_SESSIONS_SCAN,
  ARTIFACTS_CLI_UPDATE,
  ARTIFACTS_CLI_VERSIONS,
} from "./control-routes.js";
import type {
  CliArtifactDiskFileInput,
  CliArtifactInlineFileInput,
  DeleteArtifactFromCliResult,
} from "./service.js";

export const ARTIFACT_CLI_HELP = `usage: codexhost artifact <create|update|read|list|versions|restore|delete|comments|policy|scan-sessions> [options]

Create, read, patch, version, restore, remove, and respond to comments on CodexHost Artifacts inside a managed session.
Requires CODEXHOST_THREAD_ID (or CODEX_THREAD_ID in native Codex), CODEXHOST_RUNTIME_TOKEN, and CODEXHOST_RUNTIME_ENDPOINT.

Commands:
  create    Create a new Artifact (default kind: document, entry: document.md)
  update    Create a new version via targeted patches, file replacements, removals, or title update
  read      Read an Artifact file (entry file by default) and metadata
  list      List Artifacts with optional filters
  versions  List version history for an Artifact
  restore   Append a new version restored from a prior version
  delete    Unregister a workspace-bound Artifact or move a self-hosted Artifact to Trash
  comments       List, reply to, or resolve sent user comments on an Artifact
  policy         Scan local Agents or apply/disable Artifacts auto-bind policy
  scan-sessions  Scan historical sessions for deliverables and optionally bind them

Run \`codexhost artifact <command> --help\` for detailed usage.
`;

const ARTIFACT_SUBCOMMAND_HELP: Readonly<Record<string, string>> = {
  create: `usage: codexhost artifact create --title <text> [--kind document|diagram|web|data|image] [--file <path|-> | --content <text> | --files-dir <dir>] [--entry <relPath>] [--bind-workspace [relPath]] [--note <text>] [--room <roomId>] [--json]
`,
  update: `usage: codexhost artifact update <artifactId> --base-version <N> [--patch-file <relPath>] [--old <text> --new <text>] [--patches-stdin] [--file <localPath|relPath=localPath>] [--files-dir <dir>] [--remove <relPath>] [--title <text>] [--note <text>] [--room <roomId>] [--json]
`,
  read: `usage: codexhost artifact read <artifactId> [--version <N>] [--path <relPath>] [--offset <N>] [--limit <N>] [--json]
`,
  list: `usage: codexhost artifact list [--kind document|diagram|web|data|image] [--query <text>] [--thread <id>] [--room <id>] [--limit <N>] [--cursor <token>] [--json]
`,
  versions: `usage: codexhost artifact versions <artifactId> [--json]
`,
  restore: `usage: codexhost artifact restore <artifactId> --version <targetN> --base-version <headN> [--note <text>] [--room <roomId>] [--json]
`,
  delete: `usage: codexhost artifact delete <artifactId> [--json]

Unregister a workspace-bound Artifact immediately (never deletes local project files),
or move a self-hosted Artifact to Trash (30-day retention).
`,
  comments: `usage:
  codexhost artifact comments <artifactId> list [--all] [--room <roomId>] [--json]
  codexhost artifact comments reply <commentId> --text <text> [--room <roomId>] [--json]
  codexhost artifact comments resolve <commentId> [--reopen] [--room <roomId>] [--json]
`,
};

export function artifactCliHelp(args: readonly string[]): string | undefined {
  if (args.length === 0) return ARTIFACT_CLI_HELP;
  const [first, second] = args;
  if (first === "--help" || first === "-h") return ARTIFACT_CLI_HELP;
  if (first === "help") {
    return second ? (ARTIFACT_SUBCOMMAND_HELP[second] ?? ARTIFACT_CLI_HELP) : ARTIFACT_CLI_HELP;
  }
  if (args.includes("--help") || args.includes("-h")) {
    return (first ? ARTIFACT_SUBCOMMAND_HELP[first] : undefined) ?? ARTIFACT_CLI_HELP;
  }
  return undefined;
}

function invalid(message: string, details?: Record<string, unknown>): DelegationControlError {
  return new DelegationControlError("INVALID_ARGUMENT", message, details);
}

const VALUE_FLAGS = new Set([
  "--title",
  "--kind",
  "--file",
  "--content",
  "--files-dir",
  "--entry",
  "--note",
  "--room",
  "--base-version",
  "--patch-file",
  "--old",
  "--new",
  "--remove",
  "--version",
  "--target-version",
  "--path",
  "--offset",
  "--limit",
  "--query",
  "--thread",
  "--cursor",
  "--sort",
  "--format",
  "--text",
]);

const BOOLEAN_FLAGS = new Set(["--json", "--patches-stdin", "--all", "--reopen"]);
const OPTIONAL_VALUE_FLAGS = new Set(["--bind-workspace"]);

interface ParsedArtifactArgs {
  readonly positionals: string[];
  readonly options: Map<string, string>;
  readonly repeated: Map<string, string[]>;
  readonly flags: Set<string>;
}

function parseArtifactArguments(args: readonly string[]): ParsedArtifactArgs {
  const positionals: string[] = [];
  const options = new Map<string, string>();
  const repeated = new Map<string, string[]>();
  const flags = new Set<string>();

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (BOOLEAN_FLAGS.has(token)) {
      flags.add(token);
      continue;
    }
    if (token.startsWith("--")) {
      const eqIndex = token.indexOf("=");
      const name = eqIndex === -1 ? token : token.slice(0, eqIndex);
      if (OPTIONAL_VALUE_FLAGS.has(name)) {
        if (eqIndex !== -1) {
          const value = token.slice(eqIndex + 1);
          if (value.length === 0) throw invalid(`Missing value for ${name}`);
          options.set(name, value);
          const list = repeated.get(name) ?? [];
          list.push(value);
          repeated.set(name, list);
        } else {
          const next = args[i + 1];
          if (next !== undefined && !next.startsWith("--") && next !== "-h") {
            options.set(name, next);
            const list = repeated.get(name) ?? [];
            list.push(next);
            repeated.set(name, list);
            i += 1;
          } else {
            flags.add(name);
          }
        }
        continue;
      }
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
      const list = repeated.get(name) ?? [];
      list.push(value);
      repeated.set(name, list);
      continue;
    }
    positionals.push(token);
  }

  return { positionals, options, repeated, flags };
}

function rejectUnknownOptions(
  parsed: ParsedArtifactArgs,
  allowedOptions: readonly string[],
  allowedFlags: readonly string[] = [],
): void {
  const optSet = new Set([...allowedOptions, "--format"]);
  for (const key of parsed.options.keys()) {
    if (!optSet.has(key)) throw invalid(`Unknown option '${key}'`);
  }
  const flagSet = new Set([...allowedFlags, "--json"]);
  for (const flag of parsed.flags) {
    if (!flagSet.has(flag)) throw invalid(`Unknown option '${flag}'`);
  }
}

function parsePositiveInt(raw: string | undefined, name: string): number {
  const n = raw && /^[0-9]+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw invalid(`${name} must be a positive integer`);
  }
  return n;
}

function parseNonNegativeInt(raw: string | undefined, name: string): number {
  const n = raw && /^[0-9]+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw invalid(`${name} must be a non-negative integer`);
  }
  return n;
}

async function readStdinBuffer(
  stdin: (Readable & { isTTY?: boolean }) | undefined,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const stream = stdin ?? process.stdin;
  if (stream.isTTY) {
    throw invalid(`${label} cannot read from an interactive terminal; pipe input or use a heredoc`);
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > maxBytes) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        `${label} exceeds inline limit of ${maxBytes} bytes; write to a file and pass --file <path> or --files-dir <dir>`,
        { code: ARTIFACT_ERROR_CODES.INLINE_TOO_LARGE, maxInlineBytes: maxBytes },
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function requireManagedSession(environment: NodeJS.ProcessEnv): {
  readonly endpoint: string;
  readonly token: string;
  readonly threadId: string;
} {
  const token = environment[DELEGATION_RUNTIME_TOKEN_ENV]?.trim();
  const endpoint = environment[DELEGATION_RUNTIME_ENDPOINT_ENV]?.trim();
  const threadId =
    environment[DELEGATION_THREAD_ID_ENV]?.trim() ||
    environment[NATIVE_CODEX_THREAD_ID_ENV]?.trim() ||
    "";
  if (!threadId || !endpoint || !token) {
    const missing = [
      ...(!threadId ? [DELEGATION_THREAD_ID_ENV] : []),
      ...(!endpoint ? [DELEGATION_RUNTIME_ENDPOINT_ENV] : []),
      ...(!token ? [DELEGATION_RUNTIME_TOKEN_ENV] : []),
    ];
    throw missingHostEnvironment(missing, false);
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

function defaultEntryForKind(kind: string): string {
  if (kind === "web") return "index.html";
  if (kind === "diagram") return "diagram.mmd";
  if (kind === "data") return "data.json";
  if (kind === "image") return "image.png";
  return "document.md";
}

function inferSafeBasename(rawPath: string, fallback: string): string {
  const base = path.basename(rawPath.replaceAll("\\", "/"));
  if (base.length > 0 && !base.startsWith(".") && !base.includes(":")) {
    return base;
  }
  return fallback;
}

function inferReactEntryName(rawPath: string): string {
  const base = path.basename(rawPath.replaceAll("\\", "/"));
  if (
    base.length > 0 &&
    !base.startsWith(".") &&
    !base.includes(":") &&
    /\.(?:tsx|jsx)$/iu.test(base)
  ) {
    return base;
  }
  return /\.jsx$/iu.test(rawPath) ? "App.jsx" : "App.tsx";
}

function inferKindForCreate(
  explicitKind: string | undefined,
  explicitEntry: string | undefined,
  fileSpecs: readonly string[],
): string {
  if (explicitKind !== undefined) return explicitKind;
  if (explicitEntry !== undefined) {
    const fromEntry = inferArtifactKindFromPath(explicitEntry);
    if (fromEntry !== null) return fromEntry;
  }
  for (const spec of fileSpecs) {
    const eqIndex = spec.indexOf("=");
    if (eqIndex > 0) {
      const relPath = spec.slice(0, eqIndex);
      const source = spec.slice(eqIndex + 1);
      const inferred =
        inferArtifactKindFromPath(relPath) ??
        (source !== "-" ? inferArtifactKindFromPath(source) : null);
      if (inferred !== null) return inferred;
    } else if (spec !== "-") {
      const inferred = inferArtifactKindFromPath(spec);
      if (inferred !== null) return inferred;
    }
  }
  return "document";
}

function inferDefaultEntryForCreate(kind: string, fileSpecs: readonly string[]): string {
  if (fileSpecs.length === 1) {
    const spec = fileSpecs[0]!;
    const eqIndex = spec.indexOf("=");
    const explicitRel = eqIndex > 0 ? spec.slice(0, eqIndex) : null;
    const candidate = explicitRel ?? (spec === "-" ? "" : spec);

    if (kind === "document") {
      if (/\.(?:pdf|docx|pptx)$/iu.test(candidate)) {
        return explicitRel ?? inferSafeBasename(candidate, "document.pdf");
      }
      if (explicitRel && /\.(?:md|markdown)$/iu.test(explicitRel)) {
        return explicitRel;
      }
      return "document.md";
    }

    if (kind === "diagram") {
      if (/\.svg$/iu.test(candidate)) {
        return explicitRel ?? "diagram.svg";
      }
      if (/\.excalidraw$/iu.test(candidate)) {
        return explicitRel ?? inferSafeBasename(candidate, "diagram.excalidraw");
      }
      if (explicitRel && /\.(?:mmd|mermaid|html|htm)$/iu.test(explicitRel)) {
        return explicitRel;
      }
      return "diagram.mmd";
    }

    if (kind === "web") {
      if (/\.(?:tsx|jsx)$/iu.test(candidate)) {
        return explicitRel ?? inferReactEntryName(candidate);
      }
      if (explicitRel && /\.(?:html|htm)$/iu.test(explicitRel)) {
        return explicitRel;
      }
      return "index.html";
    }

    if (kind === "data") {
      if (/\.(?:csv|tsv|xlsx|xls|json|yaml|yml|toml|xml)$/iu.test(candidate)) {
        return explicitRel ?? inferSafeBasename(candidate, "data.json");
      }
      return "data.json";
    }

    if (kind === "image") {
      if (/\.(?:png|jpg|jpeg|webp|gif)$/iu.test(candidate)) {
        return explicitRel ?? inferSafeBasename(candidate, "image.png");
      }
      return "image.png";
    }
  }

  if (fileSpecs.length > 1) {
    const explicitRelPaths = fileSpecs
      .map((spec) => {
        const eqIndex = spec.indexOf("=");
        return eqIndex > 0 ? spec.slice(0, eqIndex) : null;
      })
      .filter((rel): rel is string => rel !== null);

    if (kind === "web") {
      for (const relPath of explicitRelPaths) {
        if (/(?:^|\/)App\.(?:tsx|jsx)$/iu.test(relPath)) return relPath;
      }
      for (const relPath of explicitRelPaths) {
        if (/\.(?:tsx|jsx)$/iu.test(relPath)) return relPath;
      }
    } else if (kind === "document") {
      if (explicitRelPaths.includes("document.md")) return "document.md";
      const matched = explicitRelPaths.find((rel) =>
        /\.(?:md|markdown|pdf|docx|pptx)$/iu.test(rel),
      );
      if (matched) return matched;
    } else if (kind === "diagram") {
      for (const preferred of [
        "diagram.mmd",
        "diagram.svg",
        "diagram.excalidraw",
        "diagram.html",
      ]) {
        if (explicitRelPaths.includes(preferred)) return preferred;
      }
      const matched = explicitRelPaths.find((rel) =>
        /\.(?:mmd|mermaid|svg|excalidraw)$/iu.test(rel),
      );
      if (matched) return matched;
    } else if (kind === "data") {
      const matched = explicitRelPaths.find((rel) =>
        /\.(?:csv|tsv|xlsx|xls|json|yaml|yml|toml|xml)$/iu.test(rel),
      );
      if (matched) return matched;
    } else if (kind === "image") {
      const matched = explicitRelPaths.find((rel) => /\.(?:png|jpg|jpeg|webp|gif)$/iu.test(rel));
      if (matched) return matched;
    }
  }

  return defaultEntryForKind(kind);
}

function parseFileArgSpec(
  spec: string,
  defaultRelPath: string,
): {
  readonly relPath: string;
  readonly source: string;
} {
  const eqIndex = spec.indexOf("=");
  if (eqIndex > 0) {
    return {
      relPath: spec.slice(0, eqIndex),
      source: spec.slice(eqIndex + 1),
    };
  }
  return {
    relPath: defaultRelPath,
    source: spec,
  };
}

// Control server enforces a 2 MiB JSON request body limit; keep combined inline payloads
// (after base64 expansion and per-entry JSON framing) within 1.5 MiB so >= 512 KiB stays free
// for request metadata and patches.
const CLI_INLINE_TOTAL_ENCODED_BUDGET_BYTES = Math.min(ARTIFACT_INLINE_FILE_MAX_BYTES, 1_572_864);

function base64EncodedByteLength(rawByteLength: number): number {
  return Math.ceil(rawByteLength / 3) * 4;
}

function maxRawBytesForBase64Budget(encodedBudgetBytes: number): number {
  if (encodedBudgetBytes <= 0) return 0;
  return Math.floor(encodedBudgetBytes / 4) * 3;
}

function inlineFileJsonEntryOverheadBytes(relPath: string, encoding: "utf8" | "base64"): number {
  return Buffer.byteLength(JSON.stringify({ path: relPath, content: "", encoding }), "utf8") + 1;
}

async function resolveFileInputs(input: {
  readonly specs: readonly string[];
  readonly defaultRelPath: string;
  readonly cwd: string;
  readonly stdin: (Readable & { isTTY?: boolean }) | undefined;
  readonly initialUsedInlineBytes?: number | undefined;
}): Promise<{
  readonly inlineFiles: CliArtifactInlineFileInput[];
  readonly diskFiles: CliArtifactDiskFileInput[];
  readonly sourceDiskPaths: Map<string, string>;
}> {
  const inlineFiles: CliArtifactInlineFileInput[] = [];
  const diskFiles: CliArtifactDiskFileInput[] = [];
  const sourceDiskPaths = new Map<string, string>();
  let remainingInlineBudget = Math.max(
    0,
    CLI_INLINE_TOTAL_ENCODED_BUDGET_BYTES - (input.initialUsedInlineBytes ?? 0),
  );

  for (const spec of input.specs) {
    const { relPath, source } = parseFileArgSpec(spec, input.defaultRelPath);
    const entryOverhead = inlineFileJsonEntryOverheadBytes(relPath, "base64");
    if (source === "-") {
      const availableEncodedBytes = remainingInlineBudget - entryOverhead;
      if (availableEncodedBytes < 0) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          `--file - exceeds remaining inline payload budget (${CLI_INLINE_TOTAL_ENCODED_BUDGET_BYTES} encoded bytes total); write to a file and pass --file <path> or --files-dir <dir>`,
          {
            code: ARTIFACT_ERROR_CODES.INLINE_TOO_LARGE,
            maxInlineBytes: 0,
            maxInlineEncodedBytes: CLI_INLINE_TOTAL_ENCODED_BUDGET_BYTES,
          },
        );
      }
      const maxStdinRawBytes = Math.min(
        ARTIFACT_INLINE_FILE_MAX_BYTES,
        maxRawBytesForBase64Budget(availableEncodedBytes),
      );
      const buf = await readStdinBuffer(input.stdin, maxStdinRawBytes, "--file -");
      remainingInlineBudget = Math.max(
        0,
        remainingInlineBudget - (base64EncodedByteLength(buf.byteLength) + entryOverhead),
      );
      inlineFiles.push({
        path: relPath,
        content: buf.toString("base64"),
        encoding: "base64",
      });
      continue;
    }
    const resolved = path.resolve(input.cwd, source);
    const info = await stat(resolved).catch((error: unknown) => {
      throw invalid(
        `Could not read file '${source}': ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    if (!info.isFile()) {
      throw invalid(`File '${source}' must be a regular file`);
    }
    sourceDiskPaths.set(relPath, resolved);
    const estimatedEncodedBytes = base64EncodedByteLength(info.size) + entryOverhead;
    if (
      info.size > ARTIFACT_INLINE_FILE_MAX_BYTES ||
      estimatedEncodedBytes > remainingInlineBudget
    ) {
      diskFiles.push({ path: relPath, diskPath: resolved });
      continue;
    }
    const data = await readFile(resolved);
    const actualEncodedBytes = base64EncodedByteLength(data.byteLength) + entryOverhead;
    if (
      data.byteLength > ARTIFACT_INLINE_FILE_MAX_BYTES ||
      actualEncodedBytes > remainingInlineBudget
    ) {
      diskFiles.push({ path: relPath, diskPath: resolved });
      continue;
    }
    remainingInlineBudget -= actualEncodedBytes;
    inlineFiles.push({
      path: relPath,
      content: data.toString("base64"),
      encoding: "base64",
    });
  }

  return { inlineFiles, diskFiles, sourceDiskPaths };
}

function formatDetailText(detail: ArtifactDetail): string {
  const link = formatArtifactLink({
    artifactId: detail.artifact.id,
    version: detail.version.version,
  });
  return (
    [
      `id: ${detail.artifact.id}`,
      `title: ${detail.artifact.title}`,
      `kind: ${detail.artifact.kind}`,
      `version: ${detail.version.version}`,
      `entryPath: ${detail.artifact.entryPath}`,
      `link: ${link}`,
    ].join("\n") + "\n"
  );
}

function formatListText(result: ArtifactListResult): string {
  if (result.items.length === 0) return "No artifacts found.\n";
  const lines = result.items.map(
    (item) =>
      `${item.id}  v${item.headVersion}  [${item.kind}]  ${item.title}  (${formatArtifactLink({ artifactId: item.id })})`,
  );
  if (result.nextCursor) lines.push(`nextCursor: ${result.nextCursor}`);
  return `${lines.join("\n")}\n`;
}

function formatVersionsText(result: ArtifactListVersionsResult): string {
  if (result.versions.length === 0) return `No versions found for ${result.artifactId}.\n`;
  const lines = result.versions.map((v) => {
    const restored = v.restoredFromVersion ? ` (restored from v${v.restoredFromVersion})` : "";
    const note = v.note ? ` — ${v.note}` : "";
    return `v${v.version}  ${v.authorKind}  ${v.createdAt}  ${v.totalBytes}B${restored}${note}`;
  });
  return `${lines.join("\n")}\n`;
}

function formatCommentText(comment: ArtifactCommentRecord): string {
  const anchorSummary =
    comment.anchor.kind === "document_text"
      ? `${comment.anchor.filePath} "${comment.anchor.quote.slice(0, 60)}"`
      : comment.anchor.kind === "web_element"
        ? `${comment.anchor.filePath} ${comment.anchor.selector}`
        : comment.anchor.kind === "diagram_region"
          ? `${comment.anchor.filePath} ${comment.anchor.label ?? comment.anchor.nodeId ?? "region"}`
          : (comment.anchor.filePath ?? "general");
  const lines = [
    `${comment.id}  [${comment.status}]  (anchor:${comment.anchorStatus} v${comment.anchorVersion})  ${anchorSummary}`,
    `  ${comment.body}`,
  ];
  for (const reply of comment.replies) {
    lines.push(`  - [${reply.authorKind}] ${reply.body}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatCommentsListText(result: ArtifactCommentsListResult): string {
  if (result.comments.length === 0) return "No comments found.\n";
  return result.comments.map((comment) => formatCommentText(comment).trimEnd()).join("\n") + "\n";
}

export async function runArtifactCli(input: {
  readonly command: string | undefined;
  readonly arguments: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd?: string | undefined;
  readonly stdin?: (Readable & { isTTY?: boolean }) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}): Promise<string> {
  const fullArgs = input.command !== undefined ? [input.command, ...input.arguments] : [];
  const help = artifactCliHelp(fullArgs);
  if (help !== undefined) return help;

  const command = input.command;
  if (
    command !== "create" &&
    command !== "update" &&
    command !== "read" &&
    command !== "list" &&
    command !== "versions" &&
    command !== "restore" &&
    command !== "delete" &&
    command !== "comments" &&
    command !== "policy" &&
    command !== "scan-sessions"
  ) {
    throw invalid(
      `Unknown artifact command '${command ?? ""}'. Run \`codexhost artifact --help\`.`,
    );
  }

  const session = requireManagedSession(input.environment);
  const cwd = input.cwd ?? process.cwd();
  const parsed = parseArtifactArguments(input.arguments);
  const formatOpt = parsed.options.get("--format");
  if (formatOpt !== undefined && formatOpt !== "json" && formatOpt !== "text") {
    throw invalid("--format must be json or text");
  }
  const asJson = parsed.flags.has("--json") || formatOpt === "json";

  if (command === "create") {
    rejectUnknownOptions(
      parsed,
      [
        "--title",
        "--kind",
        "--file",
        "--content",
        "--files-dir",
        "--entry",
        "--bind-workspace",
        "--note",
        "--room",
      ],
      ["--bind-workspace"],
    );
    if (parsed.positionals.length > 0) {
      throw invalid("artifact create takes no positional arguments");
    }
    const title = parsed.options.get("--title");
    if (!title || !title.trim()) throw invalid("artifact create requires --title <text>");
    const fileSpecs = parsed.repeated.get("--file") ?? [];
    const explicitEntry = parsed.options.get("--entry");
    const kind = inferKindForCreate(parsed.options.get("--kind"), explicitEntry, fileSpecs);
    const entryPath = explicitEntry ?? inferDefaultEntryForCreate(kind, fileSpecs);
    const inlineContent = parsed.options.get("--content");
    const filesDir = parsed.options.get("--files-dir");
    const explicitBindPath = parsed.options.get("--bind-workspace");
    const bindWorkspaceFlag = parsed.flags.has("--bind-workspace");

    const inlineFiles: CliArtifactInlineFileInput[] = [];
    const diskFiles: CliArtifactDiskFileInput[] = [];
    let sourceDiskPaths = new Map<string, string>();

    let usedInlineBudgetBytes = 0;
    if (inlineContent !== undefined) {
      const rawContentBytes = Buffer.byteLength(inlineContent, "utf8");
      const encodedEntryBytes =
        Buffer.byteLength(
          JSON.stringify({ path: entryPath, content: inlineContent, encoding: "utf8" }),
          "utf8",
        ) + 1;
      if (
        rawContentBytes > ARTIFACT_INLINE_FILE_MAX_BYTES ||
        encodedEntryBytes > CLI_INLINE_TOTAL_ENCODED_BUDGET_BYTES
      ) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          `--content exceeds inline limit of ${ARTIFACT_INLINE_FILE_MAX_BYTES} bytes; use --file <path> or --files-dir <dir>`,
          {
            code: ARTIFACT_ERROR_CODES.INLINE_TOO_LARGE,
            maxInlineBytes: ARTIFACT_INLINE_FILE_MAX_BYTES,
          },
        );
      }
      usedInlineBudgetBytes += encodedEntryBytes;
      inlineFiles.push({ path: entryPath, content: inlineContent, encoding: "utf8" });
    }
    if (fileSpecs.length > 0) {
      const resolved = await resolveFileInputs({
        specs: fileSpecs,
        defaultRelPath: entryPath,
        cwd,
        stdin: input.stdin,
        initialUsedInlineBytes: usedInlineBudgetBytes,
      });
      inlineFiles.push(...resolved.inlineFiles);
      diskFiles.push(...resolved.diskFiles);
      sourceDiskPaths = resolved.sourceDiskPaths;
    }
    if (inlineFiles.length === 0 && diskFiles.length === 0 && !filesDir) {
      throw invalid(
        "artifact create requires --file <path|->, --content <text>, or --files-dir <dir>",
      );
    }

    let sourceDiskPath: string | undefined;
    if (explicitBindPath === undefined && bindWorkspaceFlag) {
      sourceDiskPath =
        sourceDiskPaths.get(entryPath) ??
        (sourceDiskPaths.size === 1 ? [...sourceDiskPaths.values()][0] : undefined);
      if (!sourceDiskPath) {
        throw invalid(
          "--bind-workspace without a path requires a local --file <path> (or pass --bind-workspace <relPath>)",
        );
      }
    }

    const detail = await postControlRequest<ArtifactDetail>({
      endpoint: session.endpoint,
      token: session.token,
      route: ARTIFACTS_CLI_CREATE,
      body: {
        threadId: session.threadId,
        kind,
        title,
        entryPath,
        ...(inlineFiles.length > 0 ? { inlineFiles } : {}),
        ...(diskFiles.length > 0 ? { diskFiles } : {}),
        ...(filesDir !== undefined ? { diskDir: path.resolve(cwd, filesDir) } : {}),
        ...(explicitBindPath !== undefined ? { workspaceSyncPath: explicitBindPath } : {}),
        ...(explicitBindPath === undefined && bindWorkspaceFlag
          ? { bindWorkspace: true, sourceDiskPath }
          : {}),
        ...(parsed.options.get("--note") !== undefined
          ? { note: parsed.options.get("--note") }
          : {}),
        ...(parsed.options.get("--room") !== undefined
          ? { roomId: parsed.options.get("--room") }
          : {}),
      },
      fetchImpl: input.fetchImpl,
    });
    return asJson ? `${JSON.stringify(detail, null, 2)}\n` : formatDetailText(detail);
  }

  if (command === "update") {
    rejectUnknownOptions(
      parsed,
      [
        "--base-version",
        "--patch-file",
        "--old",
        "--new",
        "--file",
        "--files-dir",
        "--remove",
        "--title",
        "--entry",
        "--note",
        "--room",
      ],
      ["--patches-stdin"],
    );
    const artifactId = parsed.positionals[0];
    if (parsed.positionals.length !== 1 || !artifactId) {
      throw invalid("artifact update requires exactly one <artifactId>");
    }
    const baseVersion = parsePositiveInt(parsed.options.get("--base-version"), "--base-version");

    const patches: Array<{ path?: string; old: string; new: string }> = [];
    const oldValues = parsed.repeated.get("--old") ?? [];
    const newValues = parsed.repeated.get("--new") ?? [];
    const patchFileValues = parsed.repeated.get("--patch-file") ?? [];
    if (oldValues.length !== newValues.length) {
      throw invalid("--old and --new must be provided in matching pairs");
    }
    if (patchFileValues.length > 0 && oldValues.length === 0) {
      throw invalid("--patch-file requires --old and --new");
    }
    for (let i = 0; i < oldValues.length; i += 1) {
      const targetFile = patchFileValues[i] ?? patchFileValues[0];
      patches.push({
        ...(targetFile !== undefined ? { path: targetFile } : {}),
        old: oldValues[i]!,
        new: newValues[i]!,
      });
    }

    if (parsed.flags.has("--patches-stdin")) {
      const rawBuf = await readStdinBuffer(
        input.stdin,
        ARTIFACT_INLINE_FILE_MAX_BYTES,
        "--patches-stdin",
      );
      let parsedPatches: unknown;
      try {
        parsedPatches = JSON.parse(rawBuf.toString("utf8"));
      } catch (error) {
        throw invalid(
          `Invalid --patches-stdin JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (!Array.isArray(parsedPatches)) {
        throw invalid("--patches-stdin must be a JSON array of patch objects");
      }
      for (const item of parsedPatches) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw invalid("Each patch in --patches-stdin must be an object");
        }
        const obj = item as Record<string, unknown>;
        if (typeof obj.old !== "string" || typeof obj.new !== "string") {
          throw invalid("Each patch in --patches-stdin must have string 'old' and 'new'");
        }
        patches.push({
          ...(typeof obj.path === "string" ? { path: obj.path } : {}),
          old: obj.old,
          new: obj.new,
        });
      }
    }

    const fileSpecs = parsed.repeated.get("--file") ?? [];
    let defaultRelPath = parsed.options.get("--entry");
    const hasBareFileSpec = fileSpecs.some((spec) => {
      const eqIdx = spec.indexOf("=");
      return eqIdx <= 0;
    });
    if (defaultRelPath === undefined && hasBareFileSpec) {
      const current = await postControlRequest<{ artifact: ArtifactSummary }>({
        endpoint: session.endpoint,
        token: session.token,
        route: ARTIFACTS_CLI_READ,
        body: {
          threadId: session.threadId,
          artifactId,
          version: baseVersion,
          limit: 1,
        },
        fetchImpl: input.fetchImpl,
      });
      defaultRelPath = current.artifact.entryPath;
    }
    const patchesJsonBytes =
      patches.length > 0 ? Buffer.byteLength(JSON.stringify(patches), "utf8") : 0;
    const resolvedFiles =
      fileSpecs.length > 0
        ? await resolveFileInputs({
            specs: fileSpecs,
            defaultRelPath: defaultRelPath ?? "document.md",
            cwd,
            stdin: input.stdin,
            initialUsedInlineBytes: patchesJsonBytes,
          })
        : { inlineFiles: [], diskFiles: [] };
    const filesDir = parsed.options.get("--files-dir");
    const removePaths = parsed.repeated.get("--remove") ?? [];

    const detail = await postControlRequest<ArtifactDetail>({
      endpoint: session.endpoint,
      token: session.token,
      route: ARTIFACTS_CLI_UPDATE,
      body: {
        threadId: session.threadId,
        artifactId,
        baseVersion,
        ...(parsed.options.get("--title") !== undefined
          ? { title: parsed.options.get("--title") }
          : {}),
        ...(parsed.options.get("--entry") !== undefined
          ? { entryPath: parsed.options.get("--entry") }
          : {}),
        ...(patches.length > 0 ? { patches } : {}),
        ...(resolvedFiles.inlineFiles.length > 0 ? { inlineFiles: resolvedFiles.inlineFiles } : {}),
        ...(resolvedFiles.diskFiles.length > 0 ? { diskFiles: resolvedFiles.diskFiles } : {}),
        ...(filesDir !== undefined ? { diskDir: path.resolve(cwd, filesDir) } : {}),
        ...(removePaths.length > 0 ? { removePaths } : {}),
        ...(parsed.options.get("--note") !== undefined
          ? { note: parsed.options.get("--note") }
          : {}),
        ...(parsed.options.get("--room") !== undefined
          ? { roomId: parsed.options.get("--room") }
          : {}),
      },
      fetchImpl: input.fetchImpl,
    });
    return asJson ? `${JSON.stringify(detail, null, 2)}\n` : formatDetailText(detail);
  }

  if (command === "read") {
    rejectUnknownOptions(parsed, ["--version", "--path", "--offset", "--limit"]);
    const artifactId = parsed.positionals[0];
    if (parsed.positionals.length !== 1 || !artifactId) {
      throw invalid("artifact read requires exactly one <artifactId>");
    }
    const result = await postControlRequest<{
      artifact: ArtifactSummary;
      version: ArtifactVersionSummary;
      file: ArtifactReadFileResult;
    }>({
      endpoint: session.endpoint,
      token: session.token,
      route: ARTIFACTS_CLI_READ,
      body: {
        threadId: session.threadId,
        artifactId,
        ...(parsed.options.get("--version") !== undefined
          ? { version: parsePositiveInt(parsed.options.get("--version"), "--version") }
          : {}),
        ...(parsed.options.get("--path") !== undefined
          ? { path: parsed.options.get("--path") }
          : {}),
        ...(parsed.options.get("--offset") !== undefined
          ? { offset: parseNonNegativeInt(parsed.options.get("--offset"), "--offset") }
          : {}),
        ...(parsed.options.get("--limit") !== undefined
          ? { limit: parsePositiveInt(parsed.options.get("--limit"), "--limit") }
          : {}),
      },
      fetchImpl: input.fetchImpl,
    });
    if (asJson) return `${JSON.stringify(result, null, 2)}\n`;
    return result.file.content.endsWith("\n") ? result.file.content : `${result.file.content}\n`;
  }

  if (command === "list") {
    rejectUnknownOptions(parsed, [
      "--kind",
      "--query",
      "--thread",
      "--room",
      "--limit",
      "--cursor",
      "--sort",
    ]);
    if (parsed.positionals.length > 0) {
      throw invalid("artifact list takes no positional arguments");
    }
    const result = await postControlRequest<ArtifactListResult>({
      endpoint: session.endpoint,
      token: session.token,
      route: ARTIFACTS_CLI_LIST,
      body: {
        threadId: session.threadId,
        ...(parsed.options.get("--kind") !== undefined
          ? { kind: parsed.options.get("--kind") }
          : {}),
        ...(parsed.options.get("--query") !== undefined
          ? { query: parsed.options.get("--query") }
          : {}),
        ...(parsed.options.get("--thread") !== undefined
          ? { originThreadId: parsed.options.get("--thread") }
          : {}),
        ...(parsed.options.get("--room") !== undefined
          ? { originRoomId: parsed.options.get("--room") }
          : {}),
        ...(parsed.options.get("--sort") !== undefined
          ? { sortBy: parsed.options.get("--sort") }
          : {}),
        ...(parsed.options.get("--limit") !== undefined
          ? { limit: parsePositiveInt(parsed.options.get("--limit"), "--limit") }
          : {}),
        ...(parsed.options.get("--cursor") !== undefined
          ? { cursor: parsed.options.get("--cursor") }
          : {}),
      },
      fetchImpl: input.fetchImpl,
    });
    return asJson ? `${JSON.stringify(result, null, 2)}\n` : formatListText(result);
  }

  if (command === "versions") {
    rejectUnknownOptions(parsed, []);
    const artifactId = parsed.positionals[0];
    if (parsed.positionals.length !== 1 || !artifactId) {
      throw invalid("artifact versions requires exactly one <artifactId>");
    }
    const result = await postControlRequest<ArtifactListVersionsResult>({
      endpoint: session.endpoint,
      token: session.token,
      route: ARTIFACTS_CLI_VERSIONS,
      body: {
        threadId: session.threadId,
        artifactId,
      },
      fetchImpl: input.fetchImpl,
    });
    return asJson ? `${JSON.stringify(result, null, 2)}\n` : formatVersionsText(result);
  }

  if (command === "restore") {
    rejectUnknownOptions(parsed, [
      "--version",
      "--target-version",
      "--base-version",
      "--note",
      "--room",
    ]);
    const artifactId = parsed.positionals[0];
    if (parsed.positionals.length !== 1 || !artifactId) {
      throw invalid("artifact restore requires exactly one <artifactId>");
    }
    const targetVersion = parsePositiveInt(
      parsed.options.get("--version") ?? parsed.options.get("--target-version"),
      "--version",
    );
    const baseVersion = parsePositiveInt(parsed.options.get("--base-version"), "--base-version");
    const detail = await postControlRequest<ArtifactDetail>({
      endpoint: session.endpoint,
      token: session.token,
      route: ARTIFACTS_CLI_RESTORE,
      body: {
        threadId: session.threadId,
        artifactId,
        targetVersion,
        baseVersion,
        ...(parsed.options.get("--note") !== undefined
          ? { note: parsed.options.get("--note") }
          : {}),
        ...(parsed.options.get("--room") !== undefined
          ? { roomId: parsed.options.get("--room") }
          : {}),
      },
      fetchImpl: input.fetchImpl,
    });
    return asJson ? `${JSON.stringify(detail, null, 2)}\n` : formatDetailText(detail);
  }

  if (command === "delete") {
    rejectUnknownOptions(parsed, []);
    const artifactId = parsed.positionals[0];
    if (parsed.positionals.length !== 1 || !artifactId) {
      throw invalid("artifact delete requires exactly one <artifactId>");
    }
    const result = await postControlRequest<DeleteArtifactFromCliResult>({
      endpoint: session.endpoint,
      token: session.token,
      route: ARTIFACTS_CLI_DELETE,
      body: {
        threadId: session.threadId,
        artifactId,
      },
      fetchImpl: input.fetchImpl,
    });
    if (asJson) return `${JSON.stringify(result, null, 2)}\n`;
    return result.disposition === "unregistered"
      ? `Unregistered artifact ${result.artifact.id} ("${result.artifact.title}") from library (local project file untouched).\n`
      : `Moved self-hosted artifact ${result.artifact.id} ("${result.artifact.title}") to Trash (30-day retention).\n`;
  }

  if (command === "comments") {
    const pos = parsed.positionals;
    let sub: "list" | "reply" | "resolve";
    let artifactId: string | undefined;
    let commentId: string | undefined;

    if (pos.length === 2 && pos[1] === "list") {
      sub = "list";
      artifactId = pos[0];
    } else if (pos.length === 2 && pos[0] === "list") {
      sub = "list";
      artifactId = pos[1];
    } else if (pos.length === 2 && pos[0] === "reply") {
      sub = "reply";
      commentId = pos[1];
    } else if (pos.length === 3 && pos[1] === "reply") {
      sub = "reply";
      commentId = pos[2];
    } else if (pos.length === 2 && pos[0] === "resolve") {
      sub = "resolve";
      commentId = pos[1];
    } else if (pos.length === 3 && pos[1] === "resolve") {
      sub = "resolve";
      commentId = pos[2];
    } else {
      throw invalid(
        "Invalid comments subcommand. Run `codexhost artifact comments --help` for usage.",
      );
    }

    if (sub === "list") {
      rejectUnknownOptions(parsed, ["--room"], ["--all"]);
      const result = await postControlRequest<ArtifactCommentsListResult>({
        endpoint: session.endpoint,
        token: session.token,
        route: ARTIFACTS_CLI_COMMENTS_LIST,
        body: {
          threadId: session.threadId,
          ...(artifactId !== undefined ? { artifactId } : {}),
          includeResolved: parsed.flags.has("--all"),
          ...(parsed.options.get("--room") !== undefined
            ? { roomId: parsed.options.get("--room") }
            : {}),
        },
        fetchImpl: input.fetchImpl,
      });
      return asJson ? `${JSON.stringify(result, null, 2)}\n` : formatCommentsListText(result);
    }

    if (sub === "reply") {
      rejectUnknownOptions(parsed, ["--text", "--room"]);
      const text = parsed.options.get("--text");
      if (!text || !text.trim()) {
        throw invalid("artifact comments reply requires --text <text>");
      }
      const result = await postControlRequest<ArtifactCommentRecord>({
        endpoint: session.endpoint,
        token: session.token,
        route: ARTIFACTS_CLI_COMMENTS_REPLY,
        body: {
          threadId: session.threadId,
          commentId,
          body: text,
          ...(parsed.options.get("--room") !== undefined
            ? { roomId: parsed.options.get("--room") }
            : {}),
        },
        fetchImpl: input.fetchImpl,
      });
      return asJson ? `${JSON.stringify(result, null, 2)}\n` : formatCommentText(result);
    }

    rejectUnknownOptions(parsed, ["--room"], ["--reopen"]);
    const result = await postControlRequest<ArtifactCommentRecord>({
      endpoint: session.endpoint,
      token: session.token,
      route: ARTIFACTS_CLI_COMMENTS_RESOLVE,
      body: {
        threadId: session.threadId,
        commentId,
        resolved: !parsed.flags.has("--reopen"),
        ...(parsed.options.get("--room") !== undefined
          ? { roomId: parsed.options.get("--room") }
          : {}),
      },
      fetchImpl: input.fetchImpl,
    });
    return asJson ? `${JSON.stringify(result, null, 2)}\n` : formatCommentText(result);
  }

  if (command === "policy") {
    const sub = parsed.positionals[0];
    if (sub === "scan") {
      rejectUnknownOptions(parsed, [], ["--json", "--format"]);
      const result = await postControlRequest<ArtifactAgentPolicyScanResult>({
        endpoint: session.endpoint,
        token: session.token,
        route: ARTIFACTS_CLI_POLICY_SCAN,
        body: { threadId: session.threadId },
        fetchImpl: input.fetchImpl,
      });
      if (asJson) return `${JSON.stringify(result, null, 2)}\n`;
      return result.agents
        .map((a) => `${a.id}\t${a.status}\t${a.configPath}`)
        .join("\n")
        .concat("\n");
    }
    if (sub === "apply") {
      rejectUnknownOptions(parsed, ["--enable", "--disable", "--format"], ["--json"]);
      const parseIds = (raw: string | undefined): ArtifactPolicyAgentId[] =>
        (raw ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter((s): s is ArtifactPolicyAgentId => s.length > 0);
      const enableAgentIds = parseIds(parsed.options.get("--enable"));
      const disableAgentIds = parseIds(parsed.options.get("--disable"));
      if (enableAgentIds.length === 0 && disableAgentIds.length === 0) {
        throw invalid("artifact policy apply requires --enable <ids> and/or --disable <ids>");
      }
      const result = await postControlRequest<ArtifactAgentPolicyApplyResult>({
        endpoint: session.endpoint,
        token: session.token,
        route: ARTIFACTS_CLI_POLICY_APPLY,
        body: { threadId: session.threadId, enableAgentIds, disableAgentIds },
        fetchImpl: input.fetchImpl,
      });
      if (asJson) return `${JSON.stringify(result, null, 2)}\n`;
      return result.updated
        .map((u) => `${u.id}: ${u.action} (${u.configPath})`)
        .join("\n")
        .concat("\n");
    }
    throw invalid(
      "Usage: codexhost artifact policy <scan|apply> [--enable a,b] [--disable c] [--json]",
    );
  }

  if (command === "scan-sessions") {
    rejectUnknownOptions(parsed, ["--since", "--format"], ["--apply", "--json"]);
    const sinceRaw = parsed.options.get("--since");
    let sinceDays: number | null = null;
    if (sinceRaw && sinceRaw !== "all") {
      const m = /^(\d+)d?$/u.exec(sinceRaw.trim());
      if (!m) throw invalid("--since must be <N>d, <N>, or all");
      sinceDays = Number(m[1]);
    }
    const scanResult = await postControlRequest<ArtifactScanSessionsResult>({
      endpoint: session.endpoint,
      token: session.token,
      route: ARTIFACTS_CLI_SESSIONS_SCAN,
      body: { threadId: session.threadId, sinceDays },
      fetchImpl: input.fetchImpl,
    });
    if (!parsed.flags.has("--apply")) {
      if (asJson) return `${JSON.stringify(scanResult, null, 2)}\n`;
      const lines: string[] = [];
      for (const s of scanResult.sessions) {
        lines.push(`${s.projectPath} (${s.candidates.length} files)`);
        for (const c of s.candidates) {
          lines.push(
            `  [${c.alreadyBound ? "bound" : c.bindable ? "bindable" : "self-hosted"}] ${c.relPath} (${c.kind})`,
          );
        }
      }
      return lines.length > 0 ? `${lines.join("\n")}\n` : "No candidate deliverables found.\n";
    }
    const items = scanResult.sessions.flatMap((s) =>
      s.candidates
        .filter((c) => !c.alreadyBound)
        .map((c) => ({
          projectPath: s.projectPath,
          relPath: c.relPath,
          title: c.title,
          kind: c.kind,
          originThreadId: s.threadId,
          bindWorkspace: c.bindable,
        })),
    );
    if (items.length === 0) {
      return asJson
        ? `${JSON.stringify({ imported: [], skipped: [], failed: [] }, null, 2)}\n`
        : "All candidate deliverables are already bound.\n";
    }
    const importResult = await postControlRequest<ArtifactImportWorkspaceBatchResult>({
      endpoint: session.endpoint,
      token: session.token,
      route: ARTIFACTS_CLI_SESSIONS_IMPORT,
      body: { threadId: session.threadId, items },
      fetchImpl: input.fetchImpl,
    });
    if (asJson) return `${JSON.stringify(importResult, null, 2)}\n`;
    return `Imported: ${importResult.imported.length}, Skipped: ${importResult.skipped.length}, Failed: ${importResult.failed.length}\n`;
  }

  throw invalid(`Unknown artifact command '${command}'. Run \`codexhost artifact --help\`.`);
}
