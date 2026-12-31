/**
 * Browser-side locale registry. Bound translation functions retain stable
 * identity for injected consumers. The plugin also registers the Language
 * preference row into the settings General section — the locale feature owns
 * its own settings surface.
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { LocalizedText } from "@deepseek-ai/dsh-package-manifest";
import {
  type BoundActions,
  type LocaleDictOf,
  type LocaleNamespaceMap,
  type Translate,
  type TranslateNS,
} from "@deepseek-ai/dsh-client-ui-slots";
// Type-only: the ctx.configForms Context merge and the settings slot types.
// Cross-plugin collaboration goes through the service, never a value import
// (client bundle purity gate).
import type { ConfigForm } from "@deepseek-ai/dsh-client-ui-settings/client";
import { parseLocaleBootstrap, type LocaleBootstrap, type LocaleBridge } from "./bootstrap.ts";
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import {
  BUILT_IN_LOCALE_ENTRIES,
  resolveBcp47Tag,
  type BuiltInLocaleEntry,
} from "../locale-registry.ts";
import {
  LOCALE_ID_PATTERN,
  LOCALE_PREFERENCE_FIELD,
  LOCALE_SETTINGS_NAMESPACE,
  type BuiltInLocaleId,
  type LocaleId,
  type LocaleSettings,
} from "../locale-settings.ts";
import {
  commonLoaders,
  settingsLoaders,
  type CommonKey,
  type SettingsLocaleKey,
} from "../locales/index.ts";
import type { LanguageRowInjected } from "./LanguageRow.tsx";
import { LanguageRow } from "./LanguageRow.tsx";
import { createLanguageRowStore } from "./settings-store.ts";

export type { LanguageRowComponentProps, LanguageRowInjected } from "./LanguageRow.tsx";
export type { LanguageOptionRow, LanguageRowState } from "./settings-store.ts";
export type { CommonKey } from "../locales/index.ts";
export { BUILT_IN_LOCALE_ENTRIES, resolveBcp47Tag, type BuiltInLocaleEntry };
export type { BuiltInLocaleId, LocaleId, LocaleSettings } from "../locale-settings.ts";

// The translate currency lives in ui-slots (the render machinery synthesizes
// the seat); re-exported here so dictionary owners import one package.
// TranslateNS<'model'> is the namespace-addressed developer-facing form.
export type { Translate, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    /** Shared cross-feature vocabulary, consulted by the lookup chain after the entry's own namespace misses. */
    common: CommonKey;
    /** This feature's own settings-row copy (the Language row). */
    "settings.locale": SettingsLocaleKey;
  }
}

/** Locale dictionary: flat key to template string ({name} placeholders). */
export type LocaleDict = Record<string, string>;

/** Asynchronous loader returning one locale's dictionary on demand. */
export type LocaleDictLoader = () => Promise<LocaleDict>;

/** Map of locale ids to asynchronous dictionary loaders. */
export type LocaleDictLoaders = Readonly<Record<string, LocaleDictLoader>>;

/** Options controlling when lazy dictionary registration begins. */
export interface RegisterLazyOptions {
  /**
   * When `"post-paint"`, registration is deferred until after the browser's
   * first paint so `awaitReady()` never blocks initial render on secondary
   * pages (e.g. GroupChat, Roles, Git).
   */
  readonly defer?: "post-paint";
}

/** Tiered lazy dictionary loaders: `core` loads in Tier-0, `deferred` hydrates after first paint. */
export interface TieredLocaleLoaders {
  readonly core: LocaleDictLoaders;
  readonly deferred: LocaleDictLoaders;
}

/** Input accepted when a language-pack plugin adds a selectable language. */
export interface LanguageRegistration {
  /** Stable BCP 47-style id stored as the locale preference. */
  id: LocaleId;
  /** Display name written in the represented language. */
  label: string;
  /** Registered language consulted when this language lacks a dictionary key. */
  fallback: LocaleId;
}

/** One normalized selectable locale published in snapshots. */
export interface LocaleDefinition {
  /** Stable id persisted by {@link LocaleRuntime.setLocale}. */
  readonly id: LocaleId;
  /** Display name written in the represented language. */
  readonly label: string;
  /** Next language in the per-key fallback chain; absent only for English. */
  readonly fallback?: LocaleId;
}

/** Immutable locale state published on every change. */
export interface LocaleSnapshot {
  /** Active locale id. */
  active: LocaleId;
  /** Selectable locales in display order. */
  locales: readonly LocaleDefinition[];
  /** Monotonic change counter (registry or active changes). */
  revision: number;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    locale: LocaleRuntime;
  }
  interface Events {
    /**
     * The active locale switched. Dictionary registrations do NOT emit this
     * event (listeners may re-register slots in response, and boot registers
     * one namespace per package); continuous render refresh rides the
     * LocaleFace revision instead.
     * @param snapshot - Current immutable locale snapshot.
     * @mode emit
     */
    "locale/change"(snapshot: LocaleSnapshot): void;
  }
}

/**
 * English is both the locale the UI opens in when the browser names no registered
 * language (and for non-browser runs), and the dictionary consulted after the
 * active locale misses a key. One constant serves both because the shipped
 * `zh`/`en` dictionaries carry identical key sets, so neither direction can
 * leave a key unresolved; the residual case points at English rather than
 * zh because a browser naming no registered language is the reader least
 * likely to read Chinese.
 */
export const FALLBACK_LOCALE: BuiltInLocaleId = "en";

/** Shared namespace for shell-level texts. */
export const COMMON_NS = "common";

/** Namespace owning this feature's settings-row copy. */
export const SETTINGS_NS = "settings.locale";

/** Built-in locales shipped by this package (sourced from `locale-registry.ts`). */
const BUILT_IN_LOCALES: readonly LocaleDefinition[] = Object.freeze(
  BUILT_IN_LOCALE_ENTRIES.map((entry) =>
    Object.freeze(
      "fallback" in entry
        ? { id: entry.id, label: entry.label, fallback: entry.fallback }
        : { id: entry.id, label: entry.label },
    ),
  ),
);

/** Schedule work past the browser's first paint (or next macrotask in Node). */
function schedulePostPaint(fn: () => void): () => void {
  let cancelled = false;
  let rafId: number | undefined;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const run = (): void => {
    if (cancelled) return;
    fn();
  };
  if (typeof requestAnimationFrame === "function") {
    rafId = requestAnimationFrame(() => {
      rafId = undefined;
      if (!cancelled) timerId = setTimeout(run, 0);
    });
  } else {
    timerId = setTimeout(run, 0);
  }
  return () => {
    cancelled = true;
    if (rafId !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    if (timerId !== undefined) clearTimeout(timerId);
  };
}

/** Case-insensitive key for BCP 47-style ids. */
function localeKey(value: string): string {
  return value.toLowerCase();
}

/** Validate and detach a language-pack contribution from its mutable input. */
function normalizeLanguage(input: LanguageRegistration): Readonly<LanguageRegistration> {
  if (!LOCALE_ID_PATTERN.test(input.id)) {
    throw new Error(`locale id "${input.id}" is not a BCP 47-style tag`);
  }
  if (input.label.trim() === "") throw new Error("locale label must not be empty");
  if (!LOCALE_ID_PATTERN.test(input.fallback)) {
    throw new Error(`locale fallback "${input.fallback}" is not a BCP 47-style tag`);
  }
  return Object.freeze({ id: input.id, label: input.label, fallback: input.fallback });
}

/**
 * Point `<html lang>` at the active locale, keeping the served document in
 * sync with locale snapshot changes.
 * @param snapshot - current locale state, including the active definition.
 */
function syncDocumentLanguage(snapshot: LocaleSnapshot): void {
  // Non-browser runs (node boots of the client tree) have no document.
  if (typeof document === "undefined") return;
  const language = resolveBcp47Tag(snapshot.active);
  if (document.documentElement.lang !== language) document.documentElement.lang = language;
}

/**
 * Dictionary registry plus locale preference. Lookup walks the active
 * language's declared fallback chain in the entry namespace, then repeats it
 * in the shared common namespace before showing the key itself. Reads go
 * through {@link getLocale}; preferences change only through
 * {@link setLocale}, while language packs extend the catalog through
 * {@link addLanguage}. Continuous sync uses the `locale/change` event or
 * the LocaleFace getSnapshot/subscribe pair installed through
 * `ctx.slots.installLocale`.
 */
export class LocaleRuntime {
  private dicts = new Map<string, Map<string, LocaleDict>>();
  private lazyLoaders = new Map<string, Map<string, LocaleDictLoader>>();
  private pendingLoads = new Map<string, Promise<void>>();
  private bound = new Map<string, Translate>();
  private catalog = new Map<string, LocaleDefinition>();
  private fallbackChains = new Map<string, readonly LocaleId[]>();
  private snapshot: LocaleSnapshot;
  private listeners = new Set<() => void>();
  private readonly ctx: ClientContext;
  private readonly host: ConfigForm<LocaleSettings> | undefined;
  /** Browser-derived locale standing wherever no explicit Host selection does. */
  private provisional: LocaleId;
  /** Last explicit selection, including one awaiting an external registration. */
  private preference: LocaleId | undefined;

  /**
   * @param ctx - owning context (change events are emitted on it; the scope
   * listener is released through ctx.effect on dispose).
   * @param host - durable preference scope owned by the providing plugin;
   * absent compositions (standalone dictionary registries) stay process-local.
   * @param bootstrap - native initialization; absent in ordinary browsers.
   */
  constructor(
    ctx: ClientContext,
    host?: ConfigForm<LocaleSettings>,
    private readonly bootstrap?: LocaleBootstrap,
  ) {
    this.ctx = ctx;
    this.host = host;
    for (const locale of BUILT_IN_LOCALES) this.catalog.set(localeKey(locale.id), locale);
    const locales = this.localeList();
    this.provisional = resolveInitialLocale(locales, bootstrap?.languages);
    this.preference = bootstrap?.preference ?? undefined;
    this.snapshot = Object.freeze({ active: this.resolveActive(), locales, revision: 0 });
    if (host !== undefined) {
      ctx.effect(
        () =>
          host.subscribe(() => {
            this.adopt(host);
          }),
        "locale: settings scope adoption",
      );
      this.adopt(host);
    }
  }

  /**
   * Read the current immutable locale snapshot.
   * @returns the current snapshot (stable reference until the next change).
   */
  getLocale(): LocaleSnapshot {
    return this.snapshot;
  }

  /**
   * Resolve package text through the active language's declared fallback chain.
   * Plain strings stay verbatim; maps do not consult registered dictionaries.
   * @param text - package text whose locale keys are lowercase and include English.
   * @returns the first available translation, including an empty string.
   */
  resolveText(text: LocalizedText): string {
    if (typeof text === "string") return text;
    return this.fallbackChain(this.snapshot.active).reduceRight(
      (resolved, locale) => text[localeKey(locale)] ?? resolved,
      text.en,
    );
  }

  /**
   * LocaleFace getSnapshot: the current snapshot (carries `revision`; stable
   * reference between changes, uSES-safe).
   * @returns the current snapshot.
   */
  getSnapshot(): LocaleSnapshot {
    return this.snapshot;
  }

  /**
   * LocaleFace subscribe: notified on every snapshot change (locale switch
   * or dictionary registration — registrations bump the revision so already
   * rendered outlets pick up late-arriving dictionaries and locale definitions).
   * @param fn - change callback.
   * @returns unsubscribe.
   */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /**
   * Switch the active locale — the only user preference write entry.
   *
   * The durable write happens even when the id already matches the active
   * locale, because the active value may be a provisional browser-derived or
   * fallback resolution that nothing has stored yet. Picking the language
   * already on screen is still an explicit choice, and it must survive a
   * reload in this browser. Only the render notification
   * is conditional: republishing an unchanged locale would churn every
   * subscriber for nothing.
   * @param id - a registered locale id; unknown ids throw.
   */
  setLocale(id: string): void {
    const match = this.catalog.get(localeKey(id));
    if (match === undefined) throw new Error(`locale "${id}" is not registered`);
    this.preference = match.id;
    if (this.snapshot.active !== match.id) {
      this.publish(match.id, true);
      void this.ensureLocale(match.id);
    }
    void this.host?.set(LOCALE_PREFERENCE_FIELD, match.id);
  }

  /**
   * Add one selectable language to the shared catalog. Its fallback must
   * already be registered, and following fallback definitions must terminate
   * at English. Dictionaries may register before or after this definition.
   * Registration rechecks an unresolved Host preference and the browser's
   * ordered language list. The caller owns the returned disposer; removing an
   * active language falls back without clearing the stored id.
   * @param input - stable id, self-described label, and fallback language id.
   * @returns idempotent disposer removing this exact definition.
   * @throws when fields are malformed, the id is occupied, or the fallback
   * target is unknown or creates a cycle.
   */
  addLanguage(input: LanguageRegistration): () => void {
    const candidate = normalizeLanguage(input);
    const key = localeKey(candidate.id);
    if (this.catalog.has(key)) throw new Error(`locale "${candidate.id}" is already registered`);
    const fallback = this.catalog.get(localeKey(candidate.fallback));
    if (fallback === undefined) {
      throw new Error(`locale fallback "${candidate.fallback}" is not registered`);
    }
    const language = Object.freeze({ ...candidate, fallback: fallback.id });
    this.catalog.set(key, language);
    try {
      this.assertFallbackChain(language.id);
    } catch (error) {
      this.catalog.delete(key);
      throw error;
    }
    this.publishCatalog();
    return () => {
      if (this.catalog.get(key) !== language) return;
      this.catalog.delete(key);
      this.publishCatalog();
    };
  }

  /**
   * Adopt the scope's accepted durable selection without writing it back; an
   * absent selection returns to the browser-derived locale.
   * @param host - the constructor-narrowed scope driving this adoption.
   */
  private adopt(host: ConfigForm<LocaleSettings>): void {
    const section = host.getSnapshot().value;
    if (section === undefined) return;
    this.preference = section.preference;
    const target = this.resolveActive();
    if (this.snapshot.active === target) return;
    this.publish(target, true);
    void this.ensureLocale(target);
  }

  /** Recompute browser fallback and publish the current catalog. */
  private publishCatalog(): void {
    this.fallbackChains.clear();
    const locales = this.localeList();
    this.provisional = resolveInitialLocale(locales, this.bootstrap?.languages);
    const active = this.resolveActive();
    this.publish(active, active !== this.snapshot.active, locales);
    void this.ensureLocale(active);
  }

  /** Resolve an explicit preference only while its definition is available. */
  private resolveActive(): LocaleId {
    if (this.preference === undefined) return this.provisional;
    return this.catalog.get(localeKey(this.preference))?.id ?? this.provisional;
  }

  /** Snapshot the catalog in registration order. */
  private localeList(): readonly LocaleDefinition[] {
    return Object.freeze([...this.catalog.values()]);
  }

  /** Fail a new definition whose complete fallback path does not reach English. */
  private assertFallbackChain(start: LocaleId): void {
    const seen = new Set<string>();
    let current = this.catalog.get(localeKey(start));
    while (current !== undefined) {
      const key = localeKey(current.id);
      if (seen.has(key)) throw new Error(`locale fallback cycle includes "${current.id}"`);
      seen.add(key);
      if (key === localeKey(FALLBACK_LOCALE)) return;
      /* v8 ignore next -- English is the only built-in terminal and every
       * language accepted by addLanguage has a required fallback. */
      if (current.fallback === undefined) {
        throw new Error(
          `locale "${current.id}" fallback chain does not reach "${FALLBACK_LOCALE}"`,
        );
      }
      const next = this.catalog.get(localeKey(current.fallback));
      if (next === undefined) {
        throw new Error(`locale fallback "${current.fallback}" is not registered`);
      }
      current = next;
    }
  }

  /** Resolve a lookup chain, falling directly to English across an unload gap. */
  private fallbackChain(start: LocaleId): readonly LocaleId[] {
    const startKey = localeKey(start);
    const cached = this.fallbackChains.get(startKey);
    if (cached !== undefined) return cached;
    const chain: LocaleId[] = [];
    const seen = new Set<string>();
    let current = this.catalog.get(startKey);
    while (current !== undefined && !seen.has(localeKey(current.id))) {
      const key = localeKey(current.id);
      seen.add(key);
      chain.push(current.id);
      current =
        current.fallback === undefined ? undefined : this.catalog.get(localeKey(current.fallback));
    }
    if (!seen.has(localeKey(FALLBACK_LOCALE))) chain.push(FALLBACK_LOCALE);
    const resolved = Object.freeze(chain);
    this.fallbackChains.set(startKey, resolved);
    return resolved;
  }

  /**
   * Register a declared namespace's dictionaries, all locales in one call —
   * the typed form: each dictionary is checked against the namespace's
   * {@link LocaleNamespaceMap} key union (a missing or extra key is a
   * compile error), and every shipped locale is required (bilingual balance
   * enforced at registration). Duplicate (ns, locale) throws (single occupant; a
   * namespace's texts have one owner). Registration bumps the revision so
   * mounted outlets pick up late-arriving dictionaries.
   * @param ns - a namespace merged into LocaleNamespaceMap.
   * @param dicts - complete dictionaries keyed by built-in locale id.
   * @returns disposer removing every locale registered by this call (idempotent).
   */
  register<N extends Extract<keyof LocaleNamespaceMap, string>>(
    ns: N,
    dicts: Record<BuiltInLocaleId, LocaleDictOf<N>>,
  ): () => void;
  /**
   * Single-locale untyped form for language-pack contributions and namespaces
   * outside the merge table.
   * @param ns - namespace.
   * @param locale - locale tag.
   * @param dict - dictionary.
   * @returns disposer (idempotent).
   * @throws when locale is not a BCP 47-style tag.
   */
  register(ns: string, locale: string, dict: LocaleDict): () => void;
  register(
    ns: string,
    localeOrDicts: string | Record<string, LocaleDict>,
    dict?: LocaleDict,
  ): () => void {
    const pairs: [string, LocaleDict][] =
      typeof localeOrDicts === "string"
        ? // Overload guarantees dict on the single-locale arm.
          [[localeOrDicts, dict as LocaleDict]]
        : Object.entries(localeOrDicts);
    for (const [locale] of pairs) {
      if (!LOCALE_ID_PATTERN.test(locale)) {
        throw new Error(`locale id "${locale}" is not a BCP 47-style tag`);
      }
    }
    let locales = this.dicts.get(ns);
    if (!locales) {
      locales = new Map();
      this.dicts.set(ns, locales);
    }
    for (const [locale] of pairs) {
      if (locales.has(localeKey(locale))) {
        throw new Error(`locale namespace "${ns}" already has locale "${locale}"`);
      }
    }
    for (const [locale, entries] of pairs) locales.set(localeKey(locale), entries);
    this.publish(this.snapshot.active, false);
    return () => {
      const owner = this.dicts.get(ns);
      /* v8 ignore next -- defensive: a namespace's locales map is created on
       * first register and never removed, so the disposer always finds it. */
      if (!owner) return;
      let removed = false;
      for (const [locale, entries] of pairs) {
        const key = localeKey(locale);
        if (owner.get(key) === entries) {
          owner.delete(key);
          removed = true;
        }
      }
      if (removed) this.publish(this.snapshot.active, false);
    };
  }

  /**
   * Register lazy per-locale dictionary loaders for a namespace. Only the currently
   * active locale (or its nearest declared fallback) is fetched immediately; alternate
   * locales are fetched on demand when {@link setLocale} or Host preference adoption
   * selects them. Passing `{ defer: "post-paint" }` postpones registration past first
   * paint so secondary-page dictionaries never block {@link awaitReady}.
   * @param ns - dictionary namespace.
   * @param loaders - async dictionary factories keyed by locale id.
   * @param options - optional loading-tier scheduling.
   * @returns idempotent disposer removing the registered loaders and loaded dicts.
   */
  registerLazy(ns: string, loaders: LocaleDictLoaders, options?: RegisterLazyOptions): () => void {
    const entries = Object.entries(loaders);
    for (const [locale] of entries) {
      if (!LOCALE_ID_PATTERN.test(locale)) {
        throw new Error(`locale id "${locale}" is not a BCP 47-style tag`);
      }
    }
    if (options?.defer === "post-paint") {
      let innerDispose: (() => void) | undefined;
      const cancelSchedule = schedulePostPaint(() => {
        innerDispose = this.registerLazy(ns, loaders);
      });
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        cancelSchedule();
        innerDispose?.();
      };
    }
    let nsLoaders = this.lazyLoaders.get(ns);
    if (!nsLoaders) {
      nsLoaders = new Map();
      this.lazyLoaders.set(ns, nsLoaders);
    }
    const existingDicts = this.dicts.get(ns);
    for (const [locale] of entries) {
      const key = localeKey(locale);
      if (nsLoaders.has(key) || existingDicts?.has(key)) {
        throw new Error(`locale namespace "${ns}" already has locale "${locale}"`);
      }
    }
    for (const [locale, loader] of entries) nsLoaders.set(localeKey(locale), loader);
    let disposed = false;
    void this.ensureNamespaceLocale(ns, this.fallbackChain(this.snapshot.active));
    return () => {
      if (disposed) return;
      disposed = true;
      const ownerLoaders = this.lazyLoaders.get(ns);
      const ownerDicts = this.dicts.get(ns);
      let removed = false;
      for (const [locale, loader] of entries) {
        const key = localeKey(locale);
        if (ownerLoaders?.get(key) === loader) ownerLoaders.delete(key);
        if (ownerDicts?.has(key)) {
          ownerDicts.delete(key);
          removed = true;
        }
        this.pendingLoads.delete(`${ns}\0${key}`);
      }
      if (removed) this.publish(this.snapshot.active, false);
    };
  }

  /**
   * Register a tiered namespace whose `core` keys load eagerly in Tier-0 (blocking
   * {@link awaitReady}) while its `deferred` keys hydrate into the same namespace
   * after first paint without dropping already-loaded core keys or duplicating
   * core network fetches.
   */
  registerTieredLazy(ns: string, tiers: TieredLocaleLoaders): () => void {
    const coreByKey = new Map<string, LocaleDictLoader>();
    const deferredByKey = new Map<string, LocaleDictLoader>();
    const canonicalIds = new Map<string, string>();
    for (const [locale, loader] of Object.entries(tiers.core)) {
      if (!LOCALE_ID_PATTERN.test(locale)) {
        throw new Error(`locale id "${locale}" is not a BCP 47-style tag`);
      }
      const key = localeKey(locale);
      coreByKey.set(key, loader);
      canonicalIds.set(key, locale);
    }
    for (const [locale, loader] of Object.entries(tiers.deferred)) {
      if (!LOCALE_ID_PATTERN.test(locale)) {
        throw new Error(`locale id "${locale}" is not a BCP 47-style tag`);
      }
      const key = localeKey(locale);
      deferredByKey.set(key, loader);
      if (!canonicalIds.has(key)) canonicalIds.set(key, locale);
    }

    let disposed = false;
    let hydrated = false;
    const coreCache = new Map<string, Promise<LocaleDict>>();
    const fullCache = new Map<string, Promise<LocaleDict>>();

    const loadCore = (key: string): Promise<LocaleDict> => {
      let pending = coreCache.get(key);
      if (pending === undefined) {
        const loader = coreByKey.get(key);
        pending = loader !== undefined ? loader() : Promise.resolve({});
        coreCache.set(key, pending);
      }
      return pending;
    };

    const loadFull = (key: string): Promise<LocaleDict> => {
      let pending = fullCache.get(key);
      if (pending === undefined) {
        const extraLoader = deferredByKey.get(key);
        pending =
          extraLoader !== undefined
            ? Promise.all([loadCore(key), extraLoader()]).then(([coreDict, extraDict]) => ({
                ...coreDict,
                ...extraDict,
              }))
            : loadCore(key);
        fullCache.set(key, pending);
      }
      return pending;
    };

    const loaders: Record<string, LocaleDictLoader> = {};
    for (const [key, id] of canonicalIds) {
      loaders[id] = () => (hydrated ? loadFull(key) : loadCore(key));
    }

    const disposeLazy = this.registerLazy(ns, loaders);

    const hydrateLoadedLocales = (): void => {
      if (disposed) return;
      hydrated = true;
      const loadedKeys = new Set<string>(this.dicts.get(ns)?.keys() ?? []);
      const activeKey = localeKey(this.snapshot.active);
      if (canonicalIds.has(activeKey)) loadedKeys.add(activeKey);
      for (const key of loadedKeys) {
        if (!deferredByKey.has(key)) continue;
        void loadFull(key)
          .then((fullDict) => {
            if (disposed) return;
            let locales = this.dicts.get(ns);
            if (!locales) {
              locales = new Map();
              this.dicts.set(ns, locales);
            }
            locales.set(key, fullDict);
            this.publish(this.snapshot.active, false);
          })
          .catch((error: unknown) => {
            console.error(`locale: failed to hydrate deferred "${ns}" (${key}) dictionary:`, error);
          });
      }
    };

    const cancelSchedule = schedulePostPaint(hydrateLoadedLocales);

    return () => {
      if (disposed) return;
      disposed = true;
      cancelSchedule();
      disposeLazy();
    };
  }

  /**
   * Ensure all lazy dictionaries registered for `localeId` are loaded into memory.
   * When a namespace has no dictionary for the target locale — no loader registered,
   * or its load failed — the declared fallback chain is loaded instead (e.g. `zh`
   * then `en` for `zh-TW`), so lookup resolves to the nearest available language.
   * @param localeId - target locale (defaults to the currently active locale).
   */
  async ensureLocale(localeId: LocaleId = this.snapshot.active): Promise<void> {
    const chain = this.fallbackChain(localeId);
    const tasks: Promise<void>[] = [];
    for (const ns of this.lazyLoaders.keys()) {
      if (!this.dicts.get(ns)?.has(localeKey(localeId))) {
        tasks.push(this.ensureNamespaceLocale(ns, chain));
      }
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }

  /** Load the first dictionary along the fallback chain that a namespace offers. */
  private async ensureNamespaceLocale(ns: string, chain: readonly LocaleId[]): Promise<void> {
    for (const locale of chain) {
      const key = localeKey(locale);
      if (this.dicts.get(ns)?.has(key)) return;
      if (!this.lazyLoaders.get(ns)?.has(key)) continue;
      await this.loadNamespaceLocale(ns, key);
      if (this.dicts.get(ns)?.has(key)) return;
    }
  }

  /**
   * Wait for all in-flight lazy dictionary loads for the active locale to settle.
   * @param localeId - optional target locale (defaults to active).
   */
  async awaitReady(localeId: LocaleId = this.snapshot.active): Promise<void> {
    await this.ensureLocale(localeId);
  }

  private loadNamespaceLocale(ns: string, targetKey: string): Promise<void> {
    const loadKey = `${ns}\0${targetKey}`;
    const existing = this.pendingLoads.get(loadKey);
    if (existing !== undefined) return existing;
    const loader = this.lazyLoaders.get(ns)?.get(targetKey);
    if (loader === undefined) return Promise.resolve();
    const task = loader()
      .then((dict) => {
        // Guard against disposal while the async import was in flight.
        if (this.lazyLoaders.get(ns)?.get(targetKey) !== loader) return;
        let locales = this.dicts.get(ns);
        if (!locales) {
          locales = new Map();
          this.dicts.set(ns, locales);
        }
        if (!locales.has(targetKey)) {
          locales.set(targetKey, dict);
          this.publish(this.snapshot.active, false);
        }
      })
      .catch((error: unknown) => {
        console.error(`locale: failed to load "${ns}" (${targetKey}) dictionary:`, error);
      })
      .finally(() => {
        if (this.pendingLoads.get(loadKey) === task) this.pendingLoads.delete(loadKey);
      });
    this.pendingLoads.set(loadKey, task);
    return task;
  }

  /**
   * Bind a declared namespace to a translate function typed to its
   * dictionary key union (plus the shared common vocabulary) — the same key
   * domain the framework-injected `t` seat carries. The returned reference
   * is stable per namespace (repeat binds return the same function), so it
   * can ride inject surfaces without breaking memoization.
   * @param ns - a namespace merged into LocaleNamespaceMap.
   * @returns the typed translate function (reads the active locale at call time).
   */
  bind<N extends Extract<keyof LocaleNamespaceMap, string>>(ns: N): TranslateNS<N>;
  /**
   * Untyped form for namespaces outside the merge table (dynamic
   * composition, tests).
   * @param ns - namespace.
   * @returns the translate function.
   */
  bind(ns: string): Translate;
  bind(ns: string): Translate {
    let t = this.bound.get(ns);
    if (!t) {
      t = (key, params) => this.translate(ns, key, params);
      this.bound.set(ns, t);
      return t;
    }
    return t;
  }

  private translate(ns: string, key: string, params?: Record<string, unknown>): string {
    const chain = this.fallbackChain(this.snapshot.active);
    const resolved =
      this.lookup(ns, key, chain) ??
      (ns !== COMMON_NS ? this.lookup(COMMON_NS, key, chain) : undefined);
    if (resolved === undefined) {
      // Sparse-dictionary self-healing: if the active dict missed `key`, load
      // the next unloaded fallback dictionary along the chain so subscribers
      // re-render with the fallback wording instead of exposing raw keys.
      this.triggerFallbackLoad(ns, chain);
      if (ns !== COMMON_NS) this.triggerFallbackLoad(COMMON_NS, chain);
    }
    const template = resolved ?? key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name: string) =>
      name in params ? String(params[name]) : match,
    );
  }

  private triggerFallbackLoad(ns: string, chain: readonly LocaleId[]): void {
    const nsLoaders = this.lazyLoaders.get(ns);
    if (nsLoaders === undefined) return;
    const loaded = this.dicts.get(ns);
    for (const locale of chain) {
      const key = localeKey(locale);
      if (loaded?.has(key)) continue;
      if (!nsLoaders.has(key)) continue;
      if (this.pendingLoads.has(`${ns}\0${key}`)) return;
      void this.loadNamespaceLocale(ns, key);
      return;
    }
  }

  private lookup(ns: string, key: string, chain: readonly LocaleId[]): string | undefined {
    const locales = this.dicts.get(ns);
    for (const locale of chain) {
      const value = locales?.get(localeKey(locale))?.[key];
      if (value !== undefined) return value;
    }
    return undefined;
  }

  /**
   * Advance the snapshot revision and notify LocaleFace subscribers (render
   * refresh). Only an active-locale switch additionally emits
   * `locale/change` — dictionary registrations stay off the event so
   * registration-heavy boot cannot storm event listeners (which may
   * re-register slots in response).
   */
  private publish(
    active: LocaleId,
    localeChanged: boolean,
    locales: readonly LocaleDefinition[] = this.snapshot.locales,
  ): void {
    this.snapshot = Object.freeze({
      active,
      locales,
      revision: this.snapshot.revision + 1,
    });
    if (localeChanged) this.ctx.emit("locale/change", this.snapshot);
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch (error) {
        // One throwing subscriber must not strand the rest on a stale
        // revision (outlets would keep the previous language).
        console.error("locale subscriber crashed:", error);
      }
    }
  }
}

/**
 * The browser's own language wins over {@link FALLBACK_LOCALE}; an explicit
 * Host preference may replace this provisional value after plugin activation.
 */
function resolveInitialLocale(
  locales: readonly LocaleDefinition[],
  languages?: readonly string[],
): LocaleId {
  return detectBrowserLocale(locales, languages) ?? FALLBACK_LOCALE;
}

/**
 * The first registered locale the browser asks for. Each browser tag first
 * matches a locale id exactly, then its primary subtag, so an exact regional
 * registration wins before a language-wide fallback.
 * `window` is the browser test, not `navigator`: Node exposes a global
 * `navigator` reporting the machine's own language, which must not decide the
 * locale for non-browser runs. `navigator.language` trails the ordered
 * `languages` list and covers hosts exposing only the single tag.
 * @param locales - definitions currently available to the browser.
 * @param languages - native system language order, when supplied by a shell.
 * @returns the first matching locale id, or undefined.
 */
function detectBrowserLocale(
  locales: readonly LocaleDefinition[],
  languages?: readonly string[],
): LocaleId | undefined {
  if (languages === undefined) {
    if (typeof window === "undefined") return undefined;
    // Embedders and older WebViews may omit the DOM-typed `languages` property.
    const browserLanguages = (navigator as { readonly languages?: readonly string[] }).languages;
    languages = [...(browserLanguages ?? []), navigator.language];
  }
  for (const tag of languages) {
    const requested = localeKey(tag);
    const exact = locales.find((locale) => localeKey(locale.id) === requested);
    if (exact !== undefined) return exact.id;
    // Traditional Chinese regions/scripts (zh-HK, zh-MO, zh-Hant*) map to zh-TW
    // instead of the Simplified zh a primary-subtag match would pick.
    if (/^zh-(?:hant|hk|mo)(?:-|$)/u.test(requested)) {
      const traditional = locales.find((locale) => localeKey(locale.id) === "zh-tw");
      if (traditional !== undefined) return traditional.id;
    }
    const primary = requested.split("-")[0];
    const match = locales.find((locale) => localeKey(locale.id).split("-")[0] === primary);
    if (match !== undefined) return match.id;
  }
  return undefined;
}

/** Required services: slot registration plus the settings transport. */
export const inject = ["slots", "remote", "configForms"];

/**
 * Client plugin body: provide the locale service with base dictionaries and
 * register the feature-owned Language preference row into the General
 * section's item slot (a feature owns its settings surface).
 * @param ctx - client cordis context.
 * @returns resolves after native language initialization and plugin registration.
 */
export async function apply(ctx: ClientContext): Promise<void> {
  const bridge = (globalThis as { __DSH_LOCALE__?: LocaleBridge }).__DSH_LOCALE__;
  let bootstrap: LocaleBootstrap | undefined;
  if (bridge !== undefined) {
    let value: unknown;
    try {
      value = await bridge.read();
    } catch (error) {
      if (ctx.fiber.uid === null) return;
      throw error;
    }
    if (ctx.fiber.uid === null) return;
    bootstrap = parseLocaleBootstrap(value);
  }
  const host = ctx.configForms.get<LocaleSettings>(LOCALE_SETTINGS_NAMESPACE);
  const locale = new LocaleRuntime(ctx, host, bootstrap);
  ctx.effect(() => locale.registerLazy(COMMON_NS, commonLoaders), "locale: common dictionaries");
  ctx.effect(
    () => locale.registerLazy(SETTINGS_NS, settingsLoaders),
    "locale: settings dictionaries",
  );
  await locale.awaitReady();
  ctx.provide("locale", locale);
  if (bridge !== undefined) {
    ctx.on("locale/change", (snapshot) => {
      bridge.onChange(snapshot.active);
    });
    bridge.onChange(locale.getSnapshot().active);
  }
  // The service IS the LocaleFace (bind + getSnapshot/subscribe): install it
  // so the render machinery can synthesize the `t` standard seat.
  ctx.slots.installLocale(locale);

  const store = createLanguageRowStore();
  let bound: BoundActions<typeof store> | undefined;
  const sync = (): void => {
    const snapshot = locale.getSnapshot();
    syncDocumentLanguage(snapshot);
    bound?.sync(
      snapshot.active,
      snapshot.locales.map((l) => ({ id: l.id, label: l.label })),
      snapshot.revision,
    );
  };
  ctx.effect(() => locale.subscribe(sync), "locale: language row and document synchronization");
  // The served markup declares one language; the resolved locale may differ
  // (browser detection, or a stored preference adopted after activation), so
  // state it once at activation rather than waiting for the first change.
  sync();
  const injected = (actions: BoundActions<typeof store>): LanguageRowInjected => {
    bound = actions;
    // Re-sync from the getter so no event is lost between registration and
    // first render (the store's revision guard drops stale duplicates).
    sync();
    return {
      setLocale: (id) => {
        locale.setLocale(id);
      },
    };
  };
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "language",
        order: 0,
        store,
        locale: SETTINGS_NS,
        inject: injected,
      },
      LanguageRow,
    ),
  );
}
