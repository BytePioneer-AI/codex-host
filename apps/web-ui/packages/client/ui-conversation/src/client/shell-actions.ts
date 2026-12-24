import type { ToolCallBlock } from "./contract/records.ts";

type ShellKind =
  | "shellWrite"
  | "copy"
  | "create"
  | "remove"
  | "move"
  | "rename"
  | "check"
  | "info"
  | "hash"
  | "resolve"
  | "split"
  | "joinPath"
  | "cwd"
  | "date"
  | "system"
  | "network"
  | "events"
  | "start"
  | "stop"
  | "wait"
  | "measure"
  | "group"
  | "json"
  | "folder"
  | "filter"
  | "location"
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
  partial?: boolean;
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
      /^(?:"[^"]*[\\/](?:pwsh|powershell)\.exe"|(?:\S*[\\/])?(?:pwsh|powershell)(?:\.exe)?)\s+(?:(?:-NoProfile|-NonInteractive|-NoLogo)\s+)*-(?:Command|c)\s+([\s\S]+)$/i,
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
  ["set-content", "shellWrite"],
  ["add-content", "shellWrite"],
  ["copy-item", "copy"],
  ["new-item", "create"],
  ["remove-item", "remove"],
  ["move-item", "move"],
  ["rename-item", "rename"],
  ["test-path", "check"],
  ["get-item", "info"],
  ["get-itemproperty", "info"],
  ["get-filehash", "hash"],
  ["resolve-path", "resolve"],
  ["split-path", "split"],
  ["join-path", "joinPath"],
  ["get-location", "cwd"],
  ["get-date", "date"],
  ["get-ciminstance", "system"],
  ["get-nettcpconnection", "network"],
  ["get-netipaddress", "network"],
  ["get-winevent", "events"],
  ["start-process", "start"],
  ["stop-process", "stop"],
  ["start-sleep", "wait"],
  ["measure-object", "measure"],
  ["group-object", "group"],
  ["convertfrom-json", "json"],
  ["convertto-json", "json"],
  ["set-location", "location"],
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

// A single pass separates top-level statements and pipeline stages. Never descend
// into script blocks, here-strings or interpolated expressions for actions.
function* statements(body: string) {
  let start = 0,
    quote = "",
    depth = 0;
  let stages: string[] = [];
  for (let i = 0; i <= body.length; i++) {
    const ch = body[i];
    if (ch === undefined && (quote || depth)) {
      yield [];
      return;
    }
    if (ch === "\x60" && quote !== "'") {
      if (i + 1 === body.length) {
        yield [];
        return;
      }
      i++;
      continue;
    }
    if (quote) {
      if (quote === '"' && body.startsWith("$(", i)) {
        yield [];
        return;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (body[i - 1] === "@") {
        yield [];
        return;
      }
      quote = ch;
    } else if (ch === "#" && !depth && !body.slice(start, i).trim()) {
      const end = body.indexOf("\n", i);
      if (end < 0) {
        if (stages.length) yield [];
        return;
      }
      i = end;
      start = i + 1;
    } else if (ch === "#" || body.startsWith("<#", i) || body.startsWith("--%", i)) {
      yield [];
      return;
    } else if (ch === "(" || ch === "{") depth++;
    else if (ch === ")" || ch === "}") {
      if (!depth) {
        yield [];
        return;
      }
      depth--;
    } else if (!depth && (!ch || ch === ";" || ch === "\n" || ch === "|")) {
      if (body.startsWith("||", i)) {
        yield [];
        return;
      }
      const part = body.slice(start, i).trim();
      start = i + 1;
      if (!part && ch === "\n") continue;
      if (part || ch === "|") stages.push(part);
      if (ch !== "|" && stages.length) {
        yield stages;
        stages = [];
      }
    }
  }
}

const aliases = new Map(
  Object.entries({
    dir: "get-childitem",
    ls: "get-childitem",
    cat: "get-content",
    type: "get-content",
    cd: "set-location",
    sl: "set-location",
    pwd: "get-location",
    gl: "get-location",
    cp: "copy-item",
    copy: "copy-item",
    cpi: "copy-item",
    mv: "move-item",
    move: "move-item",
    mi: "move-item",
    rm: "remove-item",
    del: "remove-item",
    ri: "remove-item",
    ps: "get-process",
    gi: "get-item",
    ni: "new-item",
    ren: "rename-item",
    rni: "rename-item",
    ac: "add-content",
    gcm: "get-command",
    gsv: "get-service",
    sleep: "start-sleep",
  }),
);

function summarize(body: string, powershell: boolean) {
  // Only substitute standalone literal arguments. An opaque step can reassign them.
  const variables = new Map<string, string>();
  const actions: Action[] = [];
  let partial = false;
  for (const [head, ...pipes] of statements(body)) {
    if (!head || actions.length === 8 || /^(?:return|throw|exit|break|continue)\b/i.test(head)) {
      partial = true;
      break;
    }
    const assignment = head.match(/^\$(\w+)\s*=\s*(.*)$/s);
    const value = assignment?.[2] ?? head;
    if (assignment && !pipes.length && /^(['"])[^'"$\x60\r\n]*\1$/.test(value)) {
      variables.set(assignment[1]!.toLowerCase(), value);
      continue;
    }
    if (assignment) variables.delete(assignment[1]!.toLowerCase());
    const range = value.match(
      /^\(\s*((?:get-content|gc)\s+[^()]+)\)\s*\[\s*-?\d+(?:\s*\.\.\s*-?\d+)?\s*\]$/i,
    );
    let action = parseStep(range?.[1] ?? value, variables, powershell);
    let incomplete = !action;
    for (const stage of pipes) {
      // Even a projection can reassign variables via -OutVariable or its aliases.
      if (
        variables.size &&
        /\s-(?:ov|pv|ev|wv|iv|(?:out|pipeline|error|warning|information)v\w*)\b/i.test(stage)
      )
        variables.clear();
      if (/^(?:set-content|add-content)\s/i.test(stage)) {
        if (action && actions.length < 7) actions.push(action);
        else incomplete = true;
        action = parseStep(stage, variables, powershell);
        incomplete ||= !action;
        continue;
      }
      if (!action || incomplete) break;
      if (/^(?:select-string|sls)\s/i.test(stage)) {
        const search = parseStep(stage, variables, powershell);
        if (search && (action.kind === "read" || action.kind === "directory")) action = search;
        else incomplete = true;
      } else if (
        /^(?:where-object|where|\?)\s+(?:\{\s*\$_\.)?\w+\s+-(?:eq|ne|match|like|gt|lt)\s+(?:[\w.*-]+|'[^'$]+'|"[^"$]+")\s*\}?$/i.test(
          stage,
        )
      ) {
        const contains = stage.match(/(?:ProcessName|Name)\s+-like\s+['"]\*([\w .-]+)\*['"]/i);
        if (action.kind === "allProcesses" && contains)
          action = { kind: "contains", target: contains[1]! };
        else if (action.target !== "*") action = { kind: "filter", target: action.target };
        else incomplete = true;
      } else if (/^(?:measure-object|measure|group-object|group)(?:\s+[-\w, ]+)?$/i.test(stage)) {
        action = { kind: /^group/i.test(stage) ? "group" : "measure", target: action.target };
      } else if (
        !/^(?:select(?:-object)?|sort(?:-object)?|format-(?:list|table)|fl|ft|convert(?:to|from)-json)(?:\s+[-\w, ]+)?$|^(?:foreach-object|%)\s+(?:name|fullname|line|length|path)$/i.test(
          stage,
        )
      )
        incomplete = true;
    }
    if (action) actions.push(action);
    if (incomplete) {
      partial = true;
      variables.clear();
    }
  }
  const operations = actions.filter((a) => a.kind !== "location");
  if (!operations.length) return !partial && actions.length ? actions : undefined;
  if (partial) operations[0]!.partial = true;
  return operations;
}

const switches = new Set(
  "-recurse -file -directory -force -raw -simplematch -leaf -parent -container -passthru -allmatches -list -nonewwindow".split(
    " ",
  ),
);
const parameters = new Set(
  "-value -encoding -destination -itemtype -newname -algorithm -childpath -classname -filepath -seconds -argumentlist -format -logname -maxevents -state -localport -property -id -name -path -literalpath -pattern -filter -first -tail -totalcount -erroraction".split(
    " ",
  ),
);

function parseStep(
  head: string,
  variables: Map<string, string>,
  powershell: boolean,
): Action | undefined {
  if (head.length > 2048 || /[&<>\x60{}()#\r\n]/.test(head)) return;
  const words = head.match(/'[^']*'|"[^"]*"|[^\s'"]+/g);
  if (!words || words.join(" ").replace(/\s+/g, " ") !== head.trim().replace(/\s+/g, " ")) return;
  // Unquoted splats expand at runtime, including in named parameter values.
  if (words.some((word) => word.startsWith("@"))) return;
  const verb = words[0]!.toLowerCase();
  const kind = kinds.get(powershell ? (aliases.get(verb) ?? verb) : verb);
  if (!kind) return;
  const positional: string[] = [];
  const params = new Map<string, string>();
  const resolve = (word: string) =>
    word.startsWith("$") ? (variables.get(word.slice(1).toLowerCase()) ?? word) : word;
  for (let i = 1; i < words.length; i++) {
    const word = resolve(words[i]!);
    if (!word.startsWith("-")) {
      positional.push(word);
      continue;
    }
    const key = word.toLowerCase();
    if (kind === "directory" && key === "-name") continue;
    if (switches.has(key)) continue;
    const value = resolve(words[++i] ?? "");
    if (!value || value.startsWith("-") || params.has(key) || !parameters.has(key)) return;
    params.set(key, value);
  }
  if (["cwd", "network", "events", "date", "json"].includes(kind)) return { kind, target: "" };
  const path = params.get("-literalpath") ?? params.get("-path");
  if (kind === "create" && params.has("-name") && !path) positional.shift();
  const named =
    path ??
    params.get("-name") ??
    params.get("-classname") ??
    params.get("-filepath") ??
    params.get("-seconds") ??
    (kind === "stop" ? params.get("-id") : undefined);
  let target =
    kind === "search"
      ? (params.get("-pattern") ?? positional.shift())
      : (named ?? positional.shift());
  if (kind === "search" && !named) positional.shift();
  if (["copy", "move", "rename", "shellWrite", "joinPath", "start"].includes(kind))
    positional.shift();
  if (positional.length) return;
  if (kind === "wait" && (!target || !/^\d+(\.\d+)?$/.test(target))) return;
  if (kind === "create" && params.has("-name") && path) target = params.get("-name");
  if (kind === "process" && params.has("-id")) {
    const pid = params.get("-id")!;
    return !target && /^\d+$/.test(pid) ? { kind: "pid", target: pid } : undefined;
  }
  if (kind === "directory" && params.has("-filter")) {
    const filter = params.get("-filter")!.replace(/^(['"])(.*)\1$/, "$2");
    return safe(filter) && !filter.includes("$") ? { kind: "files", target: filter } : undefined;
  }
  if (kind === "directory") target ??= ".";
  if (kind === "process" || kind === "service" || kind === "application") target ??= "*";
  if (!target) return;
  target = target.replace(/^(['"])(.*)\1$/, "$2");
  if (!safe(target) || /[$|]/.test(target)) return;
  if (kind === "create" && /^directory$/i.test(params.get("-itemtype") ?? ""))
    return { kind: "folder", target };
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
  return summarize(body, body !== command);
}
