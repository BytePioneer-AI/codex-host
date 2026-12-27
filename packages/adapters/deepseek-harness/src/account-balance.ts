import { lstat, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";

import {
  harnessAccountSnapshotSchema,
  type AccountBalanceSnapshot,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";

import {
  DEEPSEEK_ACCOUNT_BALANCE_ENDPOINT,
  DEEPSEEK_ACCOUNT_ISSUER,
  DEEPSEEK_ACCOUNT_TOKEN_HEADER,
  fetchDeepSeekAccountBalances,
  hasAccountPlatformPatch,
  projectDeepSeekAccountBalances,
  readDeepSeekAccountGrant,
  readDeepSeekAccountGrantToken,
} from "./account-platform-balance.js";

export {
  DEEPSEEK_ACCOUNT_BALANCE_ENDPOINT,
  DEEPSEEK_ACCOUNT_ISSUER,
  DEEPSEEK_ACCOUNT_TOKEN_HEADER,
  fetchDeepSeekAccountBalances,
  hasAccountPlatformPatch,
  projectDeepSeekAccountBalances,
  readDeepSeekAccountGrant,
  readDeepSeekAccountGrantToken,
};

/**
 * DSH authenticates either with a standard `DEEPSEEK_API_KEY` or a browser-signed-in DeepSeek
 * Platform account grant. Each credential is sent only to its own official balance endpoint.
 */
export const DEEPSEEK_BALANCE_ENDPOINT = "https://api.deepseek.com/user/balance";
const DEEPSEEK_API_KEY_REF = "DEEPSEEK_API_KEY";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BALANCE_ACCOUNTS = 4;

export function dshHome(environment: NodeJS.ProcessEnv): string {
  const configured = environment.DSH_HOME?.trim();
  if (configured) return configured;
  return path.join(environment.HOME || environment.USERPROFILE || os.homedir(), ".dsh");
}

function unquote(value: string): string {
  const trimmed = value.trim();
  // A quoted value may be followed by a comment: `"sk-…" # primary`.
  const quoted = /^(["'])(.*?)\1\s*(?:#.*)?$/u.exec(trimmed);
  if (quoted) return (quoted[2] ?? "").trim();
  return trimmed.replace(/(?:^|\s+)#.*$/u, "").trim();
}

export function parseInlineYamlMapping(
  text: string,
): Array<{ key: string; rawValue: string }> | undefined {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let start = -1;
  let end = -1;
  let depth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
      } else if (quote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && start === -1) return undefined;
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
      if (depth < 0) return undefined;
    }
  }
  if (start === -1 || end === -1 || depth !== 0) return undefined;
  const trailing = text.slice(end + 1).trim();
  if (trailing && !trailing.startsWith("#")) return undefined;

  const inner = text.slice(start + 1, end).trim();
  if (!inner) return [];

  const parts: string[] = [];
  let tokenStart = 0;
  let nested = 0;
  quote = null;
  escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
      } else if (quote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{" || ch === "[") nested += 1;
    else if (ch === "}" || ch === "]") nested -= 1;
    else if (ch === "," && nested === 0) {
      parts.push(inner.slice(tokenStart, i));
      tokenStart = i + 1;
    }
  }
  parts.push(inner.slice(tokenStart));

  const entries: Array<{ key: string; rawValue: string }> = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    let sep = -1;
    let q: '"' | "'" | null = null;
    let esc = false;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (q) {
        if (q === '"' && esc) esc = false;
        else if (q === '"' && ch === "\\") esc = true;
        else if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        q = ch;
        continue;
      }
      if (ch === ":") {
        sep = i;
        break;
      }
    }
    if (sep <= 0) return undefined;
    const rawKey = trimmed.slice(0, sep).trim();
    const key = unquote(rawKey);
    const rawValue = trimmed.slice(sep + 1).trim();
    if (!key) return undefined;
    entries.push({ key, rawValue });
  }
  return entries;
}

/** `refs.<name>` of a `version: 1` credentials document, or a legacy flat entry. */
export function readCredentialRef(text: string, name: string): string | undefined {
  const lines = text.split(/\r?\n/u);
  const entry = new RegExp(`^(\\s*)${name}\\s*:(.*)$`, "u");
  let inRefs = false;
  let refsIndent = -1;
  const versioned = lines.some((line) => /^version\s*:/u.test(line));
  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      const inlineRefs = /^refs\s*:\s*(\{.*)$/u.exec(line);
      if (inlineRefs) {
        const parsed = parseInlineYamlMapping(inlineRefs[1] ?? "");
        const matched = parsed?.find((item) => item.key === name);
        if (matched) return unquote(matched.rawValue) || undefined;
        inRefs = false;
        refsIndent = -1;
        continue;
      }
      inRefs = /^refs\s*:\s*(?:#.*)?$/u.test(line);
      refsIndent = -1;
      if (!versioned) {
        const flat = entry.exec(line);
        if (flat) return unquote(flat[2] ?? "") || undefined;
      }
      continue;
    }
    if (!inRefs) continue;
    if (refsIndent === -1) refsIndent = indent;
    if (indent !== refsIndent) continue;
    const match = entry.exec(line);
    if (match) return unquote(match[2] ?? "") || undefined;
  }
  return undefined;
}

async function readOptional(file: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    signal?.throwIfAborted();
    // Credential sources are files, not devices or pipes that can wait indefinitely.
    if (!(await stat(file)).isFile()) throw new Error("Expected a regular DSH configuration file");
    return await readFile(file, { encoding: "utf8", ...(signal ? { signal } : {}) });
  } catch (error) {
    // Missing files are normal; a file we cannot read is not an authoritative absence.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const UNSAFE_PATCH_EXPRESSION =
  /!!js\/|https?:\/\/|\b(?:base_?url|endpoint|api_?key|credential|refs|deepseek_api_key|deepseek_base_url)\b/iu;
const UNSAFE_PATCH_TARGET =
  /(?:^|\s)(?:id|name)\s*:\s*["']?[^\n#]*(?:llm[-_]|provider|credential|proxy|deepseek-official)/iu;

/**
 * DSH writes benign UI and default-model settings into `cordis.patch.yml` during normal use.
 * Skip the official balance query only when a patch can alter the provider endpoint, credentials,
 * or evaluates arbitrary `!!js` expressions.
 */
function hasProviderOrCredentialPatch(text: string): boolean {
  const meaningful = text
    .split(/\r?\n/u)
    .map((line) => line.replace(/#.*$/u, "").trimEnd())
    .filter((line) => line.trim().length > 0);
  if (meaningful.length === 0) return false;
  if (meaningful.length === 1 && meaningful[0]!.trim() === "[]") return false;
  const joined = meaningful.join("\n");
  if (UNSAFE_PATCH_EXPRESSION.test(joined)) return true;
  if (UNSAFE_PATCH_TARGET.test(joined)) return true;
  return !meaningful[0]!.trimStart().startsWith("-");
}

/** Read and parse `~/.dsh/.env` if present. */
export async function readDshDotEnv(
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<NodeJS.Dict<string>> {
  const content = await readOptional(path.join(dshHome(environment), ".env"), signal);
  return content ? parseEnv(content) : {};
}

/** Read `DEEPSEEK_API_KEY` from `~/.dsh/.env` if present and non-empty. */
export async function readDshDotEnvApiKey(
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const dotEnv = await readDshDotEnv(environment, signal);
  return dotEnv[DEEPSEEK_API_KEY_REF]?.trim() || undefined;
}

async function readCredentialsOptional(
  file: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    signal?.throwIfAborted();
    const stats = await lstat(file);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error("Expected a regular DSH credentials file");
    }
    return await readFile(file, { encoding: "utf8", ...(signal ? { signal } : {}) });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function isOfficialApiKeyAllowed(
  home: string,
  environment: NodeJS.ProcessEnv,
  dotEnv: NodeJS.Dict<string>,
  signal?: AbortSignal,
): Promise<boolean> {
  const baseUrl = environment.DEEPSEEK_BASE_URL ?? dotEnv.DEEPSEEK_BASE_URL;
  if (baseUrl !== undefined) {
    const endpoint = URL.parse(baseUrl);
    if (
      endpoint?.protocol !== "https:" ||
      endpoint.origin !== new URL(DEEPSEEK_BALANCE_ENDPOINT).origin
    ) {
      return false;
    }
  }
  for (const directory of [home, path.join(home, "profiles", "web")]) {
    const patch = await readOptional(path.join(directory, "cordis.patch.yml"), signal);
    if (patch !== undefined && hasProviderOrCredentialPatch(patch)) return false;
  }
  return true;
}

/** Resolve the standard API-key reference only for the public API. */
export async function readDeepSeekApiKey(
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const home = dshHome(environment);
  const dotEnv = await readDshDotEnv(environment, signal);
  if (!(await isOfficialApiKeyAllowed(home, environment, dotEnv, signal))) return undefined;
  const credentials = await readCredentialsOptional(path.join(home, ".credentials.yaml"), signal);
  const fromCredentials = credentials
    ? readCredentialRef(credentials, DEEPSEEK_API_KEY_REF)
    : undefined;
  return (
    fromCredentials ||
    environment[DEEPSEEK_API_KEY_REF]?.trim() ||
    dotEnv[DEEPSEEK_API_KEY_REF]?.trim() ||
    undefined
  );
}

type DeepSeekBalanceSource =
  | { readonly kind: "api-key"; readonly apiKey: string }
  | { readonly kind: "dsh-account"; readonly token: string };

/**
 * Matches `auth.ts` precedence: any configured `DEEPSEEK_API_KEY` (credentials file, env, `.env`)
 * owns balance inspection; only when no API key is configured do we fall back to the read-only
 * DSH browser-login Platform grant.
 */
async function resolveDeepSeekBalanceSource(
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<DeepSeekBalanceSource | undefined> {
  const home = dshHome(environment);
  const dotEnv = await readDshDotEnv(environment, signal);
  const credentials = await readCredentialsOptional(path.join(home, ".credentials.yaml"), signal);
  const fromCredentials = credentials
    ? readCredentialRef(credentials, DEEPSEEK_API_KEY_REF)
    : undefined;
  const apiKey =
    fromCredentials ||
    environment[DEEPSEEK_API_KEY_REF]?.trim() ||
    dotEnv[DEEPSEEK_API_KEY_REF]?.trim() ||
    undefined;
  if (apiKey) {
    if (!(await isOfficialApiKeyAllowed(home, environment, dotEnv, signal))) return undefined;
    return { kind: "api-key", apiKey };
  }
  const grantToken = await readDeepSeekAccountGrant(home, signal, credentials);
  return grantToken ? { kind: "dsh-account", token: grantToken } : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function finiteAmount(value: unknown): number | null {
  const amount =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

/**
 * DeepSeek reports one entry per currency. Currencies holding funds are listed;
 * when every entry is empty the first one is kept so an exhausted key still shows 0.
 */
export function projectDeepSeekBalances(payload: unknown): HarnessAccountSnapshot[] {
  const data = record(payload);
  if (!Array.isArray(data.balance_infos)) return [];
  const entries = data.balance_infos.flatMap((value) => {
    const info = record(value);
    const amount = finiteAmount(info.total_balance);
    const currency = typeof info.currency === "string" ? info.currency.trim() : "";
    return amount === null || !currency ? [] : [{ amount, currency }];
  });
  const funded = entries.filter((entry) => entry.amount > 0);
  const shown = (funded.length > 0 ? funded : entries.slice(0, 1)).slice(0, MAX_BALANCE_ACCOUNTS);
  return shown.flatMap(({ amount, currency }) => {
    const parsed = harnessAccountSnapshotSchema.safeParse({
      label: shown.length > 1 ? `DeepSeek API (${currency})` : "DeepSeek API",
      balance: { amount, currency, label: "DeepSeek API" },
    });
    return parsed.success ? [parsed.data] : [];
  });
}

async function fetchDeepSeekApiKeyBalances(
  key: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<HarnessAccountSnapshot[]> {
  signal.throwIfAborted();
  const response = await fetchImpl(DEEPSEEK_BALANCE_ENDPOINT, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return [];
  }
  const payload: unknown = await response.json();
  signal.throwIfAborted();
  return projectDeepSeekBalances(payload);
}

/** Fresh DeepSeek balance for the active DSH credential (API key or Platform account). */
export async function fetchDeepSeekBalances(
  input: {
    environment?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    fetch?: typeof fetch;
    readApiKey?: () => Promise<string | undefined>;
    readAccountGrant?: () => Promise<string | undefined>;
    now?: () => Date;
  } = {},
): Promise<HarnessAccountSnapshot[]> {
  try {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const environment = input.environment ?? process.env;
    const fetchImpl = input.fetch ?? fetch;
    if (input.readApiKey || input.readAccountGrant) {
      const key = input.readApiKey ? await input.readApiKey() : undefined;
      if (key) return await fetchDeepSeekApiKeyBalances(key, signal, fetchImpl);
      const token = input.readAccountGrant ? await input.readAccountGrant() : undefined;
      if (!token) return [];
      return await fetchDeepSeekAccountBalances({
        token,
        environment,
        signal,
        applyTimeout: false,
        fetch: fetchImpl,
        ...(input.now ? { now: input.now } : {}),
      });
    }
    const source = await resolveDeepSeekBalanceSource(environment, signal);
    if (!source) return [];
    if (source.kind === "api-key") {
      return await fetchDeepSeekApiKeyBalances(source.apiKey, signal, fetchImpl);
    }
    return await fetchDeepSeekAccountBalances({
      token: source.token,
      environment,
      signal,
      applyTimeout: false,
      fetch: fetchImpl,
      ...(input.now ? { now: input.now } : {}),
    });
  } catch {
    return [];
  }
}

const BALANCE_REFRESH_INTERVAL_MS = 30_000;

/**
 * Composer-facing cache over {@link fetchDeepSeekBalances}: synchronous reads, one request in
 * flight, and at most one refresh per interval. A failed read clears the value so an
 * invalidated or removed key never keeps showing an old balance.
 */
export class DeepSeekBalanceCache {
  #value: AccountBalanceSnapshot | null = null;
  #fetchedAt = Number.NEGATIVE_INFINITY;
  #flight: Promise<readonly HarnessAccountSnapshot[]> | undefined;
  #generation = 0;
  #closed = false;

  constructor(
    private readonly fetchBalances: () => Promise<readonly HarnessAccountSnapshot[]>,
    private readonly now: () => number = Date.now,
    private readonly intervalMs = BALANCE_REFRESH_INTERVAL_MS,
  ) {}

  read(): AccountBalanceSnapshot | null {
    return this.#closed ? null : this.#value;
  }

  /** Clears cached balance and invalidates any in-flight fetch after credential changes. */
  invalidate(): void {
    this.#generation += 1;
    this.#value = null;
    this.#fetchedAt = Number.NEGATIVE_INFINITY;
    this.#flight = undefined;
  }

  /** Fresh rows for the settings page; also updates the composer value. */
  inspect(): Promise<readonly HarnessAccountSnapshot[]> {
    if (this.#closed) return Promise.resolve([]);
    if (!this.#flight) {
      const generation = this.#generation;
      this.#flight = this.fetchBalances()
        .catch(() => [] as readonly HarnessAccountSnapshot[])
        .then((accounts) => {
          // A result that arrives after close or auth invalidation belongs to no one.
          if (this.#closed || generation !== this.#generation) return [];
          this.#value = accounts[0]?.balance ?? null;
          this.#fetchedAt = this.now();
          return accounts;
        })
        .finally(() => {
          if (generation === this.#generation) {
            this.#flight = undefined;
          }
        });
    }
    return this.#flight;
  }

  async refresh(): Promise<AccountBalanceSnapshot | null> {
    if (this.#closed) return null;
    if (!this.#flight && this.now() - this.#fetchedAt < this.intervalMs) return this.#value;
    await this.inspect();
    return this.read();
  }

  close(): void {
    this.#closed = true;
    this.#value = null;
  }
}
