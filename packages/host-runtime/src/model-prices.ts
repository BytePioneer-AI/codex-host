import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { bundledModelPrices } from "./model-prices.generated.js";
import { suggestModelPrices } from "./model-price-suggestions.js";
import type { ModelPrice } from "@codexhost/session-runtime/usage-metering";
export { cacheWrite1hPrice, type ModelPrice } from "@codexhost/session-runtime/usage-metering";

/**
 * USD per million Tokens: [input, output, cacheRead, cacheWrite, canonical]. Cache prices are
 * null when unknown. canonical is `true` when the entry is its model's official listing, or the
 * official `provider/model` ID when it is a resale listing.
 */
export type ModelPriceEntry =
  | readonly [number, number]
  | readonly [number, number, number | null]
  | readonly [number, number, number | null, number | null]
  | readonly [number, number, number | null, number | null, string | true];

export interface ModelPriceTableData {
  fetchedAtMs: number;
  providers: Record<string, Record<string, ModelPriceEntry>>;
}

export const MODELS_DEV_URL = "https://models.dev/api.json";
const HOUR_MS = 60 * 60 * 1000;
/** How old the table may get before it is fetched again. */
const REFRESH_AFTER_MS = 24 * HOUR_MS;
/** How often a running Host looks at that age. */
const CHECK_EVERY_MS = HOUR_MS;
/**
 * A model without a price may be newly listed: once the table, and the last attempt, are this
 * old, it is fetched again early.
 */
const MISSING_AFTER_MS = 6 * HOUR_MS;
const FETCH_TIMEOUT_MS = 30_000;
/** A refreshed table smaller than this is treated as a broken response, not a price change. */
const MINIMUM_PRICED_MODELS = 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function price(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Converts the models.dev catalog into the compact table; throws when it is unusable. */
export function compactModelsDev(api: unknown): ModelPriceTableData["providers"] {
  if (!isRecord(api)) throw new Error("models.dev catalog must be an object");
  const providers: ModelPriceTableData["providers"] = {};
  let count = 0;
  for (const [providerId, provider] of Object.entries(api)) {
    if (!isRecord(provider) || !isRecord(provider.models)) continue;
    for (const [modelId, model] of Object.entries(provider.models)) {
      if (!isRecord(model) || !isRecord(model.cost)) continue;
      const input = price(model.cost.input);
      const output = price(model.cost.output);
      if (input === null || output === null) continue;
      const cacheRead = price(model.cost.cache_read);
      const cacheWrite = price(model.cost.cache_write);
      const canonicalId =
        typeof model.canonical_model_id === "string" && model.canonical_model_id.length > 0
          ? model.canonical_model_id
          : null;
      const canonical =
        canonicalId === null
          ? null
          : canonicalId === `${providerId}/${modelId}`
            ? true
            : canonicalId;
      const entry: ModelPriceEntry =
        canonical !== null
          ? [input, output, cacheRead, cacheWrite, canonical]
          : cacheWrite !== null
            ? [input, output, cacheRead, cacheWrite]
            : cacheRead !== null
              ? [input, output, cacheRead]
              : [input, output];
      (providers[providerId] ??= {})[modelId] = entry;
      count += 1;
    }
  }
  if (count < MINIMUM_PRICED_MODELS) {
    throw new Error(`models.dev catalog has only ${count} priced models`);
  }
  return providers;
}

function isEntry(value: unknown): value is ModelPriceEntry {
  if (!Array.isArray(value) || value.length < 2 || value.length > 5) return false;
  if (price(value[0]) === null || price(value[1]) === null) return false;
  for (const index of [2, 3]) {
    if (value.length > index && value[index] !== null && price(value[index]) === null) return false;
  }
  return value.length < 5 || value[4] === true || typeof value[4] === "string";
}

/** Validates a cached table; returns null for anything unusable. */
export function parseModelPriceTable(value: unknown): ModelPriceTableData | null {
  if (!isRecord(value) || !isRecord(value.providers)) return null;
  if (typeof value.fetchedAtMs !== "number" || !Number.isSafeInteger(value.fetchedAtMs)) {
    return null;
  }
  for (const models of Object.values(value.providers)) {
    if (!isRecord(models) || !Object.values(models).every(isEntry)) return null;
  }
  return value as unknown as ModelPriceTableData;
}

/**
 * The JSON document in the text of `pricing.json`. The file is written by hand, and some Windows
 * tools start a UTF-8 file with a byte order mark, which `JSON.parse` rejects.
 */
export function parseModelPriceOverridesText(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/u, ""));
}

/**
 * User overrides: `{ "models": { "<model>" | "<provider>/<model>": { input, output,
 * cacheRead?, cacheWrite? } } }`, USD per million Tokens. Throws when any entry is invalid.
 */
export function parseModelPriceOverrides(value: unknown): Map<string, ModelPrice> {
  if (!isRecord(value) || !isRecord(value.models)) {
    throw new Error("Price overrides must contain a 'models' object");
  }
  const overrides = new Map<string, ModelPrice>();
  for (const [key, entry] of Object.entries(value.models)) {
    if (key.length === 0 || !isRecord(entry)) {
      throw new Error(`Price override '${key}' is invalid`);
    }
    for (const field of Object.keys(entry)) {
      if (!["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"].includes(field)) {
        throw new Error(`Price override '${key}' contains unknown field '${field}'`);
      }
    }
    const input = price(entry.input);
    const output = price(entry.output);
    if (input === null || output === null) {
      throw new Error(`Price override '${key}' needs non-negative 'input' and 'output'`);
    }
    const resolved: ModelPrice = { input, output };
    for (const field of ["cacheRead", "cacheWrite", "cacheWrite1h"] as const) {
      if (entry[field] === undefined) continue;
      const candidate = price(entry[field]);
      if (candidate === null) throw new Error(`Price override '${key}' has invalid '${field}'`);
      resolved[field] = candidate;
    }
    overrides.set(key, resolved);
  }
  return overrides;
}

function entryPrice(entry: ModelPriceEntry): ModelPrice {
  const [input, output, cacheRead, cacheWrite] = entry;
  return {
    input,
    output,
    ...(cacheRead !== undefined && cacheRead !== null ? { cacheRead } : {}),
    ...(cacheWrite !== undefined && cacheWrite !== null ? { cacheWrite } : {}),
  };
}

function samePrice(left: ModelPrice, right: ModelPrice): boolean {
  return (
    left.input === right.input &&
    left.output === right.output &&
    left.cacheRead === right.cacheRead &&
    left.cacheWrite === right.cacheWrite &&
    left.cacheWrite1h === right.cacheWrite1h
  );
}

/** Exact-match lookup; never guesses between differently priced listings. */
const DATE_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/u;
const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh)$/u;

/** The model name as given, then the other spellings a catalog may list it under, in order. */
export function priceNames(model: string): string[] {
  const names = new Set([model]);
  // Either suffix may come last (`-20250929-high`, `-high-20250929`): drop them in both orders.
  for (const first of [EFFORT_SUFFIX, DATE_SUFFIX]) {
    const second = first === EFFORT_SUFFIX ? DATE_SUFFIX : EFFORT_SUFFIX;
    const once = model.replace(first, "");
    names.add(once);
    names.add(once.replace(second, ""));
  }
  for (const name of [...names]) {
    names.add(name.replace(/(\d)\.(\d)/gu, "$1-$2"));
    // Only short version numbers (`4-6`), never a date's digits.
    if (!DATE_SUFFIX.test(name)) {
      names.add(name.replace(/(?<!\d)(\d{1,2})-(\d{1,2})(?!\d)/gu, "$1.$2"));
    }
  }
  return [...names].filter((name) => name.length > 0);
}

let nextModelPriceLookupRevision = 0;

export class ModelPriceLookup {
  readonly revision: number = ++nextModelPriceLookupRevision;
  readonly #providers: ModelPriceTableData["providers"];
  readonly #overrides: ReadonlyMap<string, ModelPrice>;
  readonly #listings = new Map<string, Array<{ provider: string; entry: ModelPriceEntry }>>();
  readonly #foldedIds = new Map<string, Set<string>>();
  /**
   * Providers that make models, as the catalog itself says: those it marks as the official
   * listing of a model, and the vendors its canonical model IDs name (`openai/...`). Resellers
   * and plans are never among them.
   */
  readonly #vendors = new Set<string>();

  constructor(table: ModelPriceTableData, overrides: ReadonlyMap<string, ModelPrice> = new Map()) {
    this.#providers = table.providers;
    this.#overrides = overrides;
    for (const [provider, models] of Object.entries(table.providers)) {
      for (const [model, entry] of Object.entries(models)) {
        const canonical = entry[4];
        if (canonical === true) this.#vendors.add(provider);
        else if (typeof canonical === "string" && canonical.includes("/")) {
          this.#vendors.add(canonical.slice(0, canonical.indexOf("/")));
        }
        let listings = this.#listings.get(model);
        if (!listings) {
          listings = [];
          this.#listings.set(model, listings);
        }
        listings.push({ provider, entry });
        const folded = model.toLowerCase();
        let ids = this.#foldedIds.get(folded);
        if (!ids) {
          ids = new Set();
          this.#foldedIds.set(folded, ids);
        }
        ids.add(model);
      }
    }
  }

  /**
   * The price of a model as a Harness names it. The name is tried as given, then as the spellings
   * the catalog may list it under: without a date suffix (`-20250929`), without a reasoning
   * effort (`-high`), and with its version written with dots or dashes (`4.6` / `4-6`).
   */
  find(model: string, provider?: string): ModelPrice | null {
    for (const name of priceNames(model)) {
      const price = this.#findSpelled(name, provider);
      if (price) return price;
    }
    return null;
  }

  /** The price the user set for this model ID (or `provider/model`), without any catalog price. */
  userPrice(model: string, provider?: string): ModelPrice | null {
    return (
      (provider ? this.#overrides.get(`${provider}/${model}`) : undefined) ??
      this.#overrides.get(model) ??
      null
    );
  }

  #findSpelled(model: string, provider?: string): ModelPrice | null {
    const exact = this.#find(model, provider);
    if (exact) return exact;
    // A configured ID may differ from the catalog only in case, such as `Deepseek-v4-flash`;
    // use it only when every catalog spelling that has a price agrees on it.
    let found: ModelPrice | null = null;
    for (const catalogId of this.#foldedIds.get(model.toLowerCase()) ?? []) {
      if (catalogId === model) continue;
      const candidate = this.#find(catalogId, provider);
      if (!candidate) continue;
      if (found && !samePrice(found, candidate)) return null;
      found = candidate;
    }
    return found;
  }

  #find(model: string, provider?: string): ModelPrice | null {
    const override =
      (provider ? this.#overrides.get(`${provider}/${model}`) : undefined) ??
      this.#overrides.get(model);
    if (override) return override;
    const exact = provider ? this.#providers[provider]?.[model] : undefined;
    if (exact) return entryPrice(exact);
    const listings = this.#listings.get(model) ?? [];
    const [only] = listings;
    // Even a single listing may be another provider's plan price. Follow its canonical
    // model unless the caller explicitly selected that provider (handled above).
    if (only && listings.length === 1 && typeof only.entry[4] !== "string")
      return entryPrice(only.entry);
    // Canonical listings must lead to one official listing, regardless of their count.
    const officials = new Map<string, ModelPriceEntry | undefined>();
    for (const { provider: listedBy, entry } of listings) {
      const canonical = entry[4];
      if (canonical === true) officials.set(`${listedBy}/${model}`, entry);
      else if (typeof canonical === "string") {
        const official = this.#resolveCanonical(canonical);
        officials.set(official.id, official.entry);
      }
    }
    // When every official ID belongs to one vendor that lists this exact ID itself, the vendor's
    // own price wins, even if resellers disagree on which of its versions the ID names.
    const vendors = new Set([...officials.keys()].map((id) => id.slice(0, id.indexOf("/"))));
    const [vendor] = vendors;
    const vendorListing =
      vendor !== undefined && vendors.size === 1
        ? listings.find(({ provider: listedBy }) => listedBy === vendor)
        : undefined;
    if (vendorListing) return entryPrice(vendorListing.entry);
    // Nothing marks an official listing: the vendors' own listings are the official price, when
    // they agree. Resellers alone, or vendors that disagree, are not guessed between.
    if (officials.size === 0) return this.#vendorPrice(listings);
    const [resolved] = officials;
    if (resolved === undefined || officials.size !== 1) return null;
    const [official, officialEntry] = resolved;
    // The official ID may be absent from the catalog, as for an alias of a newer model; the
    // official provider's own listing of this ID is then the official price.
    const officialProvider = official.slice(0, official.indexOf("/"));
    const entry =
      officialEntry ??
      listings.find(({ provider: listedBy }) => listedBy === officialProvider)?.entry;
    return entry ? entryPrice(entry) : this.#vendorAliasPrice(official);
  }

  #vendorPrice(listings: ReadonlyArray<{ provider: string; entry: ModelPriceEntry }>) {
    let found: ModelPrice | null = null;
    for (const { provider, entry } of listings) {
      if (!this.#vendors.has(provider)) continue;
      const price = entryPrice(entry);
      if (found && !samePrice(found, price)) return null;
      found = price;
    }
    return found;
  }

  /**
   * The vendor's price for an official model it lists only under aliases, such as DeepSeek's
   * `deepseek-flash` and `deepseek-v4-flash` for `deepseek/deepseek-v4.1-flash`; used only when
   * every such alias carries the same price.
   */
  #vendorAliasPrice(official: string): ModelPrice | null {
    const vendor = official.slice(0, official.indexOf("/"));
    let found: ModelPrice | null = null;
    for (const [alias, entry] of Object.entries(this.#providers[vendor] ?? {})) {
      const canonical = entry[4];
      if (typeof canonical !== "string") continue;
      if (this.#resolveCanonical(canonical).id !== official || alias === official) continue;
      const price = entryPrice(entry);
      if (found && !samePrice(found, price)) return null;
      found = price;
    }
    return found;
  }

  /**
   * Follows `canonical_model_id` links to the final official ID, since an official listing may
   * itself point to a newer model. Returns the last listed entry on the way, if any.
   */
  #resolveCanonical(start: string): { id: string; entry: ModelPriceEntry | undefined } {
    let id = start;
    let entry: ModelPriceEntry | undefined;
    const seen = new Set<string>();
    while (!seen.has(id)) {
      seen.add(id);
      const separator = id.indexOf("/");
      const listed = this.#providers[id.slice(0, separator)]?.[id.slice(separator + 1)];
      if (!listed) break;
      entry = listed;
      const next = listed[4];
      if (typeof next !== "string" || next === id) break;
      id = next;
    }
    return { id, entry };
  }
}

export interface ModelPriceCatalogOptions {
  /** Holds the refreshed table cache and the user's `pricing.json`. */
  directory: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  diagnose?: (message: string) => void;
}

export function defaultModelPriceDirectory(environment: NodeJS.ProcessEnv): string {
  const dataDirectory = environment.CODEXHOST_DATA_DIR;
  return dataDirectory ? path.resolve(dataDirectory) : path.join(os.homedir(), ".codexhost");
}

/**
 * Bundled models.dev snapshot with user overrides from `pricing.json`. A running Host checks the
 * table's age at start and every hour, fetching it again once it is a day old, and sooner (six
 * hours) when a request's model has no price. One fetch runs at a time; failures
 * keep the previous table. Overrides live in their own file and are never replaced by a fetch.
 */
export class ModelPriceCatalog {
  readonly #options: ModelPriceCatalogOptions | null;
  readonly #cachePath: string | null;
  readonly #overridesPath: string | null;
  #table: ModelPriceTableData = bundledModelPrices;
  #overrides: ReadonlyMap<string, ModelPrice> = new Map();
  #overridesVersion: string | null = null;
  #lookup: ModelPriceLookup | null = null;
  #defaultLookup: ModelPriceLookup | null = null;
  #started: Promise<void> | null = null;
  #fetching: Promise<void> | null = null;
  #reloadingOverrides: Promise<void> | null = null;
  #lastAttemptMs = 0;
  #timer: NodeJS.Timeout | undefined;

  /** Without options the catalog uses only the bundled snapshot: no disk or network access. */
  constructor(options?: ModelPriceCatalogOptions) {
    this.#options = options ?? null;
    this.#cachePath = options ? path.join(options.directory, "pricing", "models-dev.json") : null;
    this.#overridesPath = options ? path.join(options.directory, "pricing.json") : null;
  }

  /** The user's `pricing.json`; null when the catalog has no data directory. */
  get overridesPath(): string | null {
    return this.#overridesPath;
  }

  /** The price without user overrides, so an override can start from it. */
  defaultPrice(model: string): ModelPrice | null {
    this.#defaultLookup ??= new ModelPriceLookup(this.#table);
    return this.#defaultLookup.find(model);
  }

  /** Search only the already loaded local table; never infer an automatic price alias. */
  similarPrices(model: string): ReturnType<typeof suggestModelPrices> {
    return suggestModelPrices(model, this.#table);
  }

  /** Loads the cached table and schedules a background refresh when it is stale. */
  start(): Promise<void> {
    this.#started ??= this.#start();
    return this.#started;
  }

  async #start(): Promise<void> {
    const options = this.#options;
    const cachePath = this.#cachePath;
    if (!options || !cachePath) return;
    try {
      const cached = parseModelPriceTable(JSON.parse(await readFile(cachePath, "utf8")));
      if (cached && cached.fetchedAtMs > this.#table.fetchedAtMs) this.#setTable(cached);
    } catch {
      // Missing or corrupt cache: the bundled snapshot stays in use.
    }
    this.#checkAge();
    this.#timer = setInterval(() => this.#checkAge(), CHECK_EVERY_MS);
    this.#timer.unref();
  }

  /** Stops the hourly check. */
  close(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /**
   * A request's model had no price. The table may predate the model's listing, so once the table
   * and the last attempt are both six hours old it is fetched again in the background.
   */
  missing(): void {
    if (!this.#started || !this.#options || !this.#cachePath) return;
    const now = this.#now();
    if (now - this.#table.fetchedAtMs < MISSING_AFTER_MS) return;
    if (now - this.#lastAttemptMs < MISSING_AFTER_MS) return;
    void this.#fetchOnce();
  }

  /** Settles a fetch in progress, for tests. */
  async settled(): Promise<void> {
    await this.#fetching;
  }

  #now(): number {
    return this.#options?.now?.() ?? Date.now();
  }

  #checkAge(): void {
    if (this.#now() - this.#table.fetchedAtMs >= REFRESH_AFTER_MS) void this.#fetchOnce();
  }

  #fetchOnce(): Promise<void> {
    const options = this.#options;
    const cachePath = this.#cachePath;
    if (!options || !cachePath) return Promise.resolve();
    this.#fetching ??= (async () => {
      const now = this.#now();
      this.#lastAttemptMs = now;
      try {
        await this.#refresh(options, cachePath, now);
      } finally {
        this.#fetching = null;
      }
    })();
    return this.#fetching;
  }

  async #refresh(options: ModelPriceCatalogOptions, cachePath: string, now: number): Promise<void> {
    try {
      const response = await (options.fetch ?? globalThis.fetch)(MODELS_DEV_URL, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const table: ModelPriceTableData = {
        fetchedAtMs: now,
        providers: compactModelsDev(await response.json()),
      };
      await mkdir(path.dirname(cachePath), { recursive: true });
      const temporary = `${cachePath}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(table));
      await rename(temporary, cachePath);
      this.#setTable(table);
    } catch (error) {
      options.diagnose?.(
        `Model price refresh failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  #setTable(table: ModelPriceTableData): void {
    this.#table = table;
    this.#lookup = null;
    this.#defaultLookup = null;
  }

  /** Current lookup, reloading `pricing.json` when it changed. */
  async lookup(): Promise<ModelPriceLookup> {
    if (this.#overridesPath) await this.#reloadOverrides(this.#overridesPath);
    this.#lookup ??= new ModelPriceLookup(this.#table, this.#overrides);
    return this.#lookup;
  }

  async #reloadOverrides(overridesPath: string): Promise<void> {
    while (this.#reloadingOverrides) {
      await this.#reloadingOverrides;
    }
    const run = this.#reloadOverridesOnce(overridesPath);
    this.#reloadingOverrides = run;
    const clear = (): void => {
      if (this.#reloadingOverrides === run) {
        this.#reloadingOverrides = null;
      }
    };
    void run.then(clear, clear);
    await run;
  }

  async #reloadOverridesOnce(overridesPath: string): Promise<void> {
    let version: string | null;
    try {
      const info = await stat(overridesPath);
      version = `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
    } catch {
      version = null;
    }
    if (version === this.#overridesVersion) return;
    let nextOverrides: ReadonlyMap<string, ModelPrice>;
    if (version === null) {
      nextOverrides = new Map();
    } else {
      try {
        nextOverrides = parseModelPriceOverrides(
          parseModelPriceOverridesText(await readFile(overridesPath, "utf8")),
        );
      } catch (error) {
        nextOverrides = new Map();
        this.#options?.diagnose?.(
          `Ignoring ${overridesPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.#overrides = nextOverrides;
    this.#overridesVersion = version;
    this.#lookup = null;
  }
}
