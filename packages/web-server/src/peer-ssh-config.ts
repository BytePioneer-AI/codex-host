/** Read-only parser for OpenSSH client configuration (`~/.ssh/config`). */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { SshConfigHostEntry } from "@codexhost/shared-contracts";

export interface ReadSshConfigOptions {
  configPath?: string | undefined;
  homeDir?: string | undefined;
}

const MAX_INCLUDE_DEPTH = 4;

/** Expand a leading `~` or `~/` path using `homeDir`. */
export function expandSshHomePath(value: string, homeDir: string): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homeDir, value.slice(2));
  }
  return value;
}

function stripInlineComment(line: string): string {
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "#" && !inQuotes) {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Split an SSH config value list, preserving double-quoted tokens. */
function tokenizeSshArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuotes = false;
  let hasToken = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      hasToken = true;
      continue;
    }
    if (!inQuotes && /\s/u.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function parseDirective(rawLine: string): { key: string; value: string } | undefined {
  const cleaned = stripInlineComment(rawLine).trim();
  if (!cleaned) return undefined;
  const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.*)$/u.exec(cleaned);
  if (!match?.[1] || match[2] === undefined) return undefined;
  const value = match[2].trim();
  if (!value) return undefined;
  return { key: match[1].toLowerCase(), value };
}

function globSegmentToRegExp(segment: string): RegExp {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  const pattern = escaped.replace(/\*/gu, ".*").replace(/\?/gu, ".");
  return new RegExp(`^${pattern}$`, "u");
}

function expandIncludePattern(pattern: string, sshDir: string, homeDir: string): string[] {
  const expanded = expandSshHomePath(pattern, homeDir);
  const target = isAbsolute(expanded) ? expanded : resolve(sshDir, expanded);
  if (!/[*?]/u.test(target)) {
    try {
      return existsSync(target) && statSync(target).isFile() ? [target] : [];
    } catch {
      return [];
    }
  }

  // Expand wildcard segments incrementally (handles `config.d/*` and `conf.d/*.conf`).
  const parent = dirname(target);
  const filePattern = basename(target);
  if (/[*?]/u.test(parent)) {
    const grandParent = dirname(parent);
    const dirPattern = basename(parent);
    if (/[*?]/u.test(grandParent)) return [];
    const dirRegex = globSegmentToRegExp(dirPattern);
    const fileRegex = globSegmentToRegExp(filePattern);
    const matches: string[] = [];
    let dirEntries: string[];
    try {
      dirEntries = readdirSync(grandParent).sort();
    } catch {
      return [];
    }
    for (const dirName of dirEntries) {
      if (!dirRegex.test(dirName)) continue;
      const fullDir = join(grandParent, dirName);
      try {
        if (!statSync(fullDir).isDirectory()) continue;
      } catch {
        continue;
      }
      let files: string[];
      try {
        files = readdirSync(fullDir).sort();
      } catch {
        continue;
      }
      for (const fileName of files) {
        if (!fileRegex.test(fileName)) continue;
        const fullFile = join(fullDir, fileName);
        try {
          if (statSync(fullFile).isFile()) matches.push(fullFile);
        } catch {
          // Ignore unreadable entries.
        }
      }
    }
    return matches;
  }

  const fileRegex = globSegmentToRegExp(filePattern);
  let entries: string[];
  try {
    entries = readdirSync(parent).sort();
  } catch {
    return [];
  }
  const matches: string[] = [];
  for (const name of entries) {
    if (!fileRegex.test(name)) continue;
    const fullPath = join(parent, name);
    try {
      if (statSync(fullPath).isFile()) matches.push(fullPath);
    } catch {
      // Ignore unreadable entries.
    }
  }
  return matches;
}

function isWildcardOrNegatedHost(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?") || pattern.startsWith("!");
}

function unquoteSingleValue(raw: string): string {
  const tokens = tokenizeSshArgs(raw);
  return tokens[0] ?? raw.trim();
}

function parseSshConfigFile(
  filePath: string,
  sshDir: string,
  homeDir: string,
  visited: Set<string>,
  depth: number,
  entriesByAlias: Map<string, SshConfigHostEntry>,
): void {
  const canonical = resolve(filePath);
  if (depth > MAX_INCLUDE_DEPTH || visited.has(canonical)) return;
  let content: string;
  try {
    content = readFileSync(canonical, "utf8");
  } catch {
    return;
  }
  visited.add(canonical);

  let activeAliases: string[] = [];

  for (const line of content.split(/\r?\n/u)) {
    const directive = parseDirective(line);
    if (!directive) continue;

    if (directive.key === "include") {
      for (const pattern of tokenizeSshArgs(directive.value)) {
        for (const included of expandIncludePattern(pattern, sshDir, homeDir)) {
          parseSshConfigFile(included, sshDir, homeDir, visited, depth + 1, entriesByAlias);
        }
      }
      continue;
    }

    if (directive.key === "host") {
      activeAliases = [];
      for (const rawPattern of tokenizeSshArgs(directive.value)) {
        const alias = rawPattern.trim();
        if (!alias || alias.length > 255 || isWildcardOrNegatedHost(alias)) continue;
        if (!entriesByAlias.has(alias)) {
          entriesByAlias.set(alias, { alias });
        }
        activeAliases.push(alias);
      }
      continue;
    }

    if (directive.key === "match") {
      activeAliases = [];
      continue;
    }

    if (activeAliases.length === 0) continue;

    // OpenSSH uses first-match-wins per directive.
    for (const alias of activeAliases) {
      const entry = entriesByAlias.get(alias);
      if (!entry) continue;
      switch (directive.key) {
        case "hostname": {
          if (entry.hostName === undefined) {
            const val = unquoteSingleValue(directive.value).slice(0, 255);
            if (val) entry.hostName = val;
          }
          break;
        }
        case "user": {
          if (entry.user === undefined) {
            const val = unquoteSingleValue(directive.value).slice(0, 128);
            if (val) entry.user = val;
          }
          break;
        }
        case "port": {
          if (entry.port === undefined) {
            const parsed = Number.parseInt(unquoteSingleValue(directive.value), 10);
            if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
              entry.port = parsed;
            }
          }
          break;
        }
        case "identityfile": {
          if (entry.identityFile === undefined) {
            const val = expandSshHomePath(unquoteSingleValue(directive.value), homeDir).slice(
              0,
              1024,
            );
            if (val) entry.identityFile = val;
          }
          break;
        }
        default:
          break;
      }
    }
  }
}

/**
 * Parse `~/.ssh/config` (and any non-cyclic `Include`d files) into selectable host aliases.
 * Wildcard (`*`, `?`) and negated (`!`) patterns are omitted.
 */
export function readSshConfigHosts(options: ReadSshConfigOptions = {}): SshConfigHostEntry[] {
  const homeDir = options.homeDir ?? homedir();
  const configPath = options.configPath ?? join(homeDir, ".ssh", "config");
  const sshDir = dirname(resolve(configPath));
  const entriesByAlias = new Map<string, SshConfigHostEntry>();
  parseSshConfigFile(configPath, sshDir, homeDir, new Set(), 0, entriesByAlias);
  return [...entriesByAlias.values()];
}
