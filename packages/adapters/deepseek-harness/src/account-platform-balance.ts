import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { isMap, isNode, parseDocument, visit } from "yaml";

import {
  harnessAccountSnapshotSchema,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";

import { DEEPSEEK_NEWEST_VERIFIED_VERSION } from "./generation-selector.js";

/**
 * Official DeepSeek Platform account balance endpoint mirrored from DSH's
 * `@deepseek-ai/dsh-deepseek-account` (`account/getBalance` -> `get_user_summary`).
 * Queries are strictly read-only and never modify `~/.dsh/.credentials.yaml`.
 */
export const DEEPSEEK_ACCOUNT_ISSUER = "https://platform.deepseek.com";
export const DEEPSEEK_ACCOUNT_BALANCE_ENDPOINT = `${DEEPSEEK_ACCOUNT_ISSUER}/api/v0/users/get_user_summary`;
export const DEEPSEEK_ACCOUNT_TOKEN_HEADER = "x-dsh-auth-token";

const DEEPSEEK_ACCOUNT_RECORD_KEY = "deepseek-account-platform/default";
const CREDENTIALS_FILE_NAME = ".credentials.yaml";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PLATFORM_BALANCE_BYTES = 65_536;
const MAX_BALANCE_ACCOUNTS = 4;
const HEADER_SAFE_TOKEN_PATTERN = /^[\x21-\x7e]+$/u;
// Matches DSH `details.ts`: Platform decimal strings may omit integer/fraction digits or use exponents.
const PLATFORM_DECIMAL_PATTERN = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu;
const UNSAFE_ACCOUNT_PATCH_KEYS = new Set([
  "platformorigin",
  "accountrequestheaders",
  "allowloopbackhttp",
  "rewritebrowserorigin",
]);

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeAmount(value: number): number {
  return value === 0 ? 0 : value;
}

function parsePlatformWalletAmount(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!PLATFORM_DECIMAL_PATTERN.test(trimmed)) return null;
  const amount = Number(trimmed);
  return Number.isFinite(amount) ? normalizeAmount(amount) : null;
}

function addPlatformAmounts(left: number, right: number): number | null {
  if (left === 0) return normalizeAmount(right);
  if (right === 0) return normalizeAmount(left);
  const sum = left + right;
  if (!Number.isFinite(sum)) return null;
  return normalizeAmount(Number(sum.toPrecision(12)));
}

/**
 * Extracts the official DSH browser-login grant token from `.credentials.yaml` when the record
 * matches DSH v1 (`kind: grant`, `payload.version: 1`, `issuer: https://platform.deepseek.com`).
 */
export function readDeepSeekAccountGrantToken(text: string): string | undefined {
  const document = parseDocument(text, { logLevel: "silent", prettyErrors: false });
  if (document.errors.length || document.get("version") !== 1) return undefined;
  const account = document.getIn(["records", DEEPSEEK_ACCOUNT_RECORD_KEY]);
  if (!isMap(account) || account.get("kind") !== "grant") return undefined;
  const payload = account.get("payload");
  if (!isMap(payload) || payload.get("version") !== 1) return undefined;
  if (payload.get("issuer") !== DEEPSEEK_ACCOUNT_ISSUER) return undefined;
  const token = payload.get("token");
  if (typeof token !== "string") return undefined;
  const trimmed = token.trim();
  return trimmed.length > 0 && HEADER_SAFE_TOKEN_PATTERN.test(trimmed) ? trimmed : undefined;
}

const JS_YAML_TAG_PATTERN = /^(?:tag:yaml\.org,2002:|!!)js(?:\b|\/|$)/iu;

function hasJsOrUnresolvedTag(document: ReturnType<typeof parseDocument>): boolean {
  if (document.warnings.some((warning) => warning.code === "TAG_RESOLVE_FAILED")) return true;
  let flagged = false;
  visit(document, (_key, node) => {
    if (isNode(node) && typeof node.tag === "string" && JS_YAML_TAG_PATTERN.test(node.tag)) {
      flagged = true;
      return visit.BREAK;
    }
    return undefined;
  });
  return flagged;
}

function containsUnsafeAccountPatchKey(value: unknown, visited: WeakSet<object>): boolean {
  if (value === null || typeof value !== "object") return false;
  if (visited.has(value)) return false;
  visited.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => containsUnsafeAccountPatchKey(item, visited));
  }
  for (const [rawKey, child] of Object.entries(value as Record<string, unknown>)) {
    if (UNSAFE_ACCOUNT_PATCH_KEYS.has(rawKey.trim().toLowerCase())) return true;
    if (containsUnsafeAccountPatchKey(child, visited)) return true;
  }
  return false;
}

/**
 * DSH routinely writes UI, default-model, and `llm-deepseek*` model-override entries into
 * `cordis.patch.yml`. Skip the public Platform balance query only when a patch targets the
 * `deepseek-account` service itself, overrides Platform origin/headers, evaluates `!!js` /
 * `tag:yaml.org,2002:js` tags, or is malformed.
 */
export function hasAccountPlatformPatch(text: string): boolean {
  const document = parseDocument(text, { logLevel: "silent", prettyErrors: false, merge: true });
  if (document.errors.length > 0 || hasJsOrUnresolvedTag(document)) return true;
  if (document.contents === null) return false;

  let resolved: unknown;
  try {
    resolved = document.toJS({ maxAliasCount: 100 });
  } catch {
    return true;
  }
  if (resolved === null || resolved === undefined) return false;
  if (!Array.isArray(resolved)) return true;

  const visited = new WeakSet<object>();
  for (const entry of resolved) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return true;
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim().toLowerCase() : "";
    const name = typeof item.name === "string" ? item.name.trim().toLowerCase() : "";
    if (
      id === "deepseek-account" ||
      name === "@deepseek-ai/dsh-deepseek-account" ||
      name.includes("dsh-deepseek-account")
    ) {
      return true;
    }
    if (containsUnsafeAccountPatchKey(item, visited)) return true;
  }
  return false;
}

async function readRegularFileOptional(
  file: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    signal?.throwIfAborted();
    const stats = await lstat(file);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error("Expected a regular DSH configuration file");
    }
    return await readFile(file, { encoding: "utf8", ...(signal ? { signal } : {}) });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Resolves the DSH browser-login Platform grant only when no custom account-platform patch applies. */
export async function readDeepSeekAccountGrant(
  home: string,
  signal?: AbortSignal,
  credentialsText?: string,
): Promise<string | undefined> {
  for (const directory of [home, path.join(home, "profiles", "web")]) {
    const patch = await readRegularFileOptional(path.join(directory, "cordis.patch.yml"), signal);
    if (patch !== undefined && hasAccountPlatformPatch(patch)) return undefined;
  }
  const credentials =
    credentialsText !== undefined
      ? credentialsText
      : await readRegularFileOptional(path.join(home, CREDENTIALS_FILE_NAME), signal);
  return credentials ? readDeepSeekAccountGrantToken(credentials) : undefined;
}

function platformWireLocale(environment: NodeJS.ProcessEnv): "zh_CN" | "en_US" {
  const raw =
    environment.LC_ALL ||
    environment.LC_MESSAGES ||
    environment.LANG ||
    Intl.DateTimeFormat().resolvedOptions().locale ||
    "en-US";
  return raw.toLowerCase().split(/[-_.]/u)[0] === "zh" ? "zh_CN" : "en_US";
}

function platformAccountHeaders(
  token: string,
  environment: NodeJS.ProcessEnv,
  now: () => Date = () => new Date(),
): Record<string, string> {
  return {
    Accept: "application/json",
    [DEEPSEEK_ACCOUNT_TOKEN_HEADER]: token,
    "x-client-bundle-id": "",
    "x-client-platform": "web",
    "x-client-version": DEEPSEEK_NEWEST_VERIFIED_VERSION,
    "x-client-locale": platformWireLocale(environment),
    "x-client-timezone-offset": String(-now().getTimezoneOffset() * 60),
  };
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const body = response.body;
  if (!body) return undefined;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      totalBytes += next.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8"));
}

/**
 * Projects DeepSeek Platform `get_user_summary` (`normal_wallets` + `bonus_wallets`) into
 * per-currency account balance rows. Funded currencies are listed; when all valid currencies are
 * zero, the first is retained so an exhausted account still displays 0.
 */
export function projectDeepSeekAccountBalances(payload: unknown): HarnessAccountSnapshot[] {
  const envelope = record(payload);
  if (envelope.code !== 0) return [];
  const data = record(envelope.data);
  if (data.biz_code !== 0) return [];
  const bizData = record(data.biz_data);
  if (!Array.isArray(bizData.normal_wallets) || !Array.isArray(bizData.bonus_wallets)) return [];

  const totalsByCurrency = new Map<string, number | null>();
  for (const item of [...bizData.normal_wallets, ...bizData.bonus_wallets]) {
    const wallet = record(item);
    const currency = typeof wallet.currency === "string" ? wallet.currency.trim() : "";
    if (!currency) continue;
    const amount = parsePlatformWalletAmount(wallet.balance);
    if (amount === null || amount < 0) {
      totalsByCurrency.set(currency, null);
      continue;
    }
    const previous = totalsByCurrency.get(currency);
    if (previous === null) continue;
    const combined = previous === undefined ? amount : addPlatformAmounts(previous, amount);
    totalsByCurrency.set(currency, combined);
  }

  const entries = [...totalsByCurrency.entries()].flatMap(([currency, amount]) =>
    amount === null ? [] : [{ currency, amount }],
  );
  const funded = entries.filter((entry) => entry.amount > 0);
  const shown = (funded.length > 0 ? funded : entries.slice(0, 1)).slice(0, MAX_BALANCE_ACCOUNTS);
  return shown.flatMap(({ amount, currency }) => {
    const parsed = harnessAccountSnapshotSchema.safeParse({
      label: shown.length > 1 ? `DeepSeek Account (${currency})` : "DeepSeek Account",
      balance: { amount, currency, label: "DeepSeek Account" },
    });
    return parsed.success ? [parsed.data] : [];
  });
}

/** Read-only query against DeepSeek Platform's wallet summary endpoint. Every failure yields `[]`. */
export async function fetchDeepSeekAccountBalances(input: {
  token: string;
  environment?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  applyTimeout?: boolean;
  fetch?: typeof fetch;
  now?: () => Date;
}): Promise<HarnessAccountSnapshot[]> {
  try {
    const signal =
      input.applyTimeout === false
        ? input.signal
        : (() => {
            const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
            return input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
          })();
    signal?.throwIfAborted();
    const response = await (input.fetch ?? fetch)(DEEPSEEK_ACCOUNT_BALANCE_ENDPOINT, {
      method: "GET",
      headers: platformAccountHeaders(input.token, input.environment ?? process.env, input.now),
      redirect: "error",
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return [];
    }
    const payload = await readBoundedJson(response, MAX_PLATFORM_BALANCE_BYTES);
    signal?.throwIfAborted();
    return projectDeepSeekAccountBalances(payload);
  } catch {
    return [];
  }
}
