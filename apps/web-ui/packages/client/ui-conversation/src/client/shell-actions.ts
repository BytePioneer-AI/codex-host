import type { ToolCallBlock } from "./contract/records.ts";

type ShellKind =
  | "read"
  | "search"
  | "directory"
  | "process"
  | "service"
  | "application"
  | "lookup"
  | "allProcesses"
  | "pid"
  | "contains"
  | "files";
interface Action {
  kind: ShellKind;
  target: string;
}

/** Group target-specific wording under the same operation. */
export function shellCategory({ kind }: Action) {
  if (kind === "pid" || kind === "contains" || kind === "allProcesses") return "process";
  return kind === "files" ? "search" : kind;
}

function safe(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    value.length <= 512 &&
    !/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(value)
  );
}

function nativeActions(meta: unknown): Action[] | undefined {
  if (!meta || typeof meta !== "object" || !("commandActions" in meta)) return;
  const actions = meta.commandActions;
  if (!Array.isArray(actions) || !actions.length || actions.length > 8) return;
  if (actions.every((a) => a && ["read", "search", "directory"].includes(a.kind) && safe(a.target)))
    return actions;
}

/** Undo the outer quoting in Codex's serialized PowerShell invocation only. */
export function commandBody(command: string): string {
  const match = command
    .trim()
    .match(
      /^(?:"[^"]*[\\/](?:pwsh|powershell)\.exe"|(?:\S*[\\/])?(?:pwsh|powershell)(?:\.exe)?)\s+(?:(?:-NoProfile|-NonInteractive|-NoLogo)\s+)*-(?:Command|c)\s+(.+)$/i,
    );
  if (!match) return command;
  const body = match[1]!.trim();
  if (body.startsWith("'") && body.endsWith("'"))
    return body.slice(1, -1).replaceAll("'\"'\"'", "'");
  // Preserve literal backslashes in UNC paths, even inside a double-quoted wrapper.
  if (body.startsWith('"') && body.endsWith('"'))
    return body.slice(1, -1).replace(/\\(["$])/g, "$1");
  return body;
}

const kinds = new Map<string, ShellKind>([
  ["get-content", "read"],
  ["gc", "read"],
  ["select-string", "search"],
  ["sls", "search"],
  ["get-childitem", "directory"],
  ["gci", "directory"],
  ["get-process", "process"],
  ["gps", "process"],
  ["get-service", "service"],
  ["get-command", "lookup"],
  ["get-appxpackage", "application"],
]);

// Accept a small, literal-only grammar. An unsupported stage invalidates the entire summary.
function parseStep(step: string): Action | undefined {
  const [head, ...stages] = step.split("|");
  if (
    head &&
    stages.length === 1 &&
    /^(?:get-content|gc)\s/i.test(head.trim()) &&
    /^\s*(?:select-string|sls)\s/i.test(stages[0]!)
  ) {
    if (parseStep(head)?.kind !== "read") return;
    return parseStep(stages[0]!);
  }
  if (
    !head ||
    head.length > 2048 ||
    stages.some(
      (stage) =>
        !/^\s*(?:select|select-object)\s+(?:(?:-skip\s+\d+\s+)?-(?:first|last)\s+\d+\s*|[\w, ]+)$/i.test(
          stage,
        ),
    )
  )
    return;
  const words = head.match(/'[^']*'|"[^"]*"|[^\s'"]+/g);
  if (!words || words.join(" ").replace(/\s+/g, " ") !== head.trim().replace(/\s+/g, " ")) return;
  // Unquoted splats expand at runtime, including in named parameter values.
  if (words.some((word) => word.startsWith("@"))) return;
  const kind = kinds.get(words.shift()!.toLowerCase());
  if (!kind) return;
  const positional: string[] = [];
  const params = new Map<string, string>();
  while (words.length) {
    const word = words.shift()!;
    if (!word.startsWith("-")) {
      positional.push(word);
      continue;
    }
    const key = word.toLowerCase();
    if (["-recurse", "-file", "-directory", "-force", "-raw", "-simplematch"].includes(key))
      continue;
    const value = words.shift();
    if (
      !value ||
      value.startsWith("-") ||
      params.has(key) ||
      ![
        "-id",
        "-name",
        "-path",
        "-literalpath",
        "-pattern",
        "-filter",
        "-first",
        "-tail",
        "-totalcount",
        "-erroraction",
      ].includes(key)
    )
      return;
    params.set(key, value);
  }
  const named = params.get("-name") ?? params.get("-literalpath") ?? params.get("-path");
  let target =
    kind === "search"
      ? (params.get("-pattern") ?? positional.shift())
      : (named ?? positional.shift());
  if (kind === "search" && !named) positional.shift();
  if (positional.length) return;
  if (kind === "process" && params.has("-id")) {
    const pid = params.get("-id")!;
    return !target && /^\d+$/.test(pid) ? { kind: "pid", target: pid } : undefined;
  }
  if (kind === "directory" && params.has("-filter")) {
    const filter = params.get("-filter")!.replace(/^(['"])(.*)\1$/, "$2");
    return safe(filter) ? { kind: "files", target: filter } : undefined;
  }
  if (kind === "directory") target ??= ".";
  if (kind === "process" || kind === "service" || kind === "application") target ??= "*";
  if (!target) return;
  target = target.replace(/^(['"])(.*)\1$/, "$2");
  if (!safe(target)) return;
  if (kind === "process" && target === "*") return { kind: "allProcesses", target };
  if (kind === "process" && /^\*[^*?\[\]]+\*$/.test(target))
    return { kind: "contains", target: target.slice(1, -1) };
  if (kind === "read") target = target.split(/[\\/]/).pop();
  return safe(target) ? { kind, target } : undefined;
}

/** Host success describes dispatch and can accompany a non-zero process exit. */
export function commandFailed(block: ToolCallBlock): boolean {
  if (!("kind" in block)) return false;
  const meta = block.meta;
  return (
    block.isError ||
    (!!meta &&
      typeof meta === "object" &&
      "commandExitCode" in meta &&
      typeof meta.commandExitCode === "number" &&
      meta.commandExitCode !== 0)
  );
}

/** Shared interpretation for settled rows and their group. No evaluation or output parsing. */
export function shellActions(name: string, block: ToolCallBlock): Action[] | undefined {
  if (
    name !== "bash" ||
    commandFailed(block) ||
    typeof block.args.text !== "function" ||
    block.args.text("description")
  )
    return;
  if ("kind" in block) {
    const native = nativeActions(block.meta);
    if (native) return native;
  }
  const command = block.args.text("command");
  if (!command || command.length > 4096 || !block.args.complete?.("command")) return;
  const body = commandBody(command);
  if (/[\r\n&<>$\x60{}()#]|\|\||['"][^'"]*[;|][^'"]*['"]/.test(body)) return;
  const steps = body.split(";").map(parseStep);
  if (steps.length <= 8 && steps.every((step): step is Action => step !== undefined)) return steps;
}
