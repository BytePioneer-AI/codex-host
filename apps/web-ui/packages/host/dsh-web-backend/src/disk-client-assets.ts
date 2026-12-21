/**
 * Disk-backed built-in browser asset registry for production mode.
 *
 * Computes bundle revisions on startup without retaining ~28 MB of raw JS/chunk Buffers in heap,
 * serves built-in combos and chunks via a bounded byte-LRU cache, and never pins source maps in
 * memory. Dynamically installed external packages continue to be owned by ClientModules.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type ClientModules from "@deepseek-ai/dsh-client-modules";
import {
  orderByModuleGraph,
  type ClientArtifactBaseline,
  type WebBootBatch,
  type WebBootBatchPhase,
  type WebBootEntry,
  type WebBootGraph,
} from "@deepseek-ai/dsh-client-modules";
import type { ClientAssets, ClientGraph, ClientSource } from "./client-assets.ts";

const PLUGIN_ROUTE = "/plugins";
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const MAX_COMBO_URL_BYTES = 3 * 1024;
const HASH_REVISION_LENGTH = 12;
const COMBO_REVISION_PLACEHOLDER = "0".repeat(HASH_REVISION_LENGTH);
const CLIENT_MODULES_ID = "@deepseek-ai/dsh-client-modules";
const PARSER_PRELOAD_IDS = [CLIENT_MODULES_ID] as const;
const SOURCE_MAP_TRAILER = /(?:^|\r?\n)\/\/# sourceMappingURL=[^\r\n]*(?:\r?\n)?$/;
const SOURCE_URL_TRAILER = /(?:^|\r?\n)\/\/# sourceURL=([^\r\n]+)(?:\r?\n)?$/;
const CLIENT_CHUNK = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/;

/** Maximum total bytes retained across cached script responses; oversized combos stream from disk. */
const DEFAULT_MAX_CACHE_BYTES = 4 * 1024 * 1024;
/** Individual responses larger than this are assembled on demand and immediately eligible for GC. */
const DEFAULT_MAX_CACHE_ENTRY_BYTES = 1024 * 1024;

interface DiskBuiltinRecord {
  entry: WebBootEntry;
  clientPath: string;
  external: string[];
  immediately: boolean;
  inject?: string[];
  chunkNames: ReadonlySet<string>;
  baseline: ClientArtifactBaseline;
}

interface ComboEntryRef {
  readonly id: string;
  readonly rev: string;
  readonly builtin?: DiskBuiltinRecord;
}

interface ComboDescriptor {
  readonly url: string;
  readonly rev: string;
  readonly entries: readonly ComboEntryRef[];
  readonly sourceMapUrl: string;
}

function shortHash(input: string): string {
  return createHash("sha1").update(input).digest("hex").slice(0, HASH_REVISION_LENGTH);
}

function framedHash(domain: string, parts: readonly string[]): string {
  const hash = createHash("sha1").update(domain).update("\0");
  for (const part of parts) hash.update(`${String(Buffer.byteLength(part))}:`).update(part);
  return hash.digest("hex").slice(0, HASH_REVISION_LENGTH);
}

function comboSearch(ids: readonly string[], rev: string, sourceMap = false): string {
  const resources = ids.map((id) => `${id}/client.js${sourceMap ? ".map" : ""}`).join(",");
  return `??${resources}&rev=${rev}`;
}

function comboUrl(ids: readonly string[], rev: string, sourceMap = false): string {
  return `${PLUGIN_ROUTE}/${comboSearch(ids, rev, sourceMap)}`;
}

function comboReference(ids: readonly string[], rev: string, sourceMap = false): string {
  return comboUrl(ids, rev, sourceMap).slice(1);
}

function chunkUrl(id: string, fileName: string, rev: string, sourceMap = false): string {
  return `${PLUGIN_ROUTE}/${id}/${fileName}${sourceMap ? ".map" : ""}?rev=${rev}`;
}

function chunkMapReference(fileName: string, rev: string): string {
  return `${fileName}.map?rev=${rev}`;
}

function projectedComboUrlBytes(entries: readonly ComboEntryRef[]): number {
  return Buffer.byteLength(
    comboReference(
      entries.map((entry) => entry.id),
      COMBO_REVISION_PLACEHOLDER,
      true,
    ),
  );
}

function partitionComboRefs(entries: readonly ComboEntryRef[]): ComboEntryRef[][] {
  const chunks: ComboEntryRef[][] = [];
  let current: ComboEntryRef[] = [];
  for (const entry of entries) {
    const candidate = [...current, entry];
    if (projectedComboUrlBytes(candidate) <= MAX_COMBO_URL_BYTES) {
      current = candidate;
      continue;
    }
    if (current.length === 0) {
      throw new Error(
        `client-modules: ${entry.id} exceeds the ${String(MAX_COMBO_URL_BYTES)}-byte combo URL limit`,
      );
    }
    chunks.push(current);
    current = [entry];
    if (projectedComboUrlBytes(current) > MAX_COMBO_URL_BYTES) {
      throw new Error(
        `client-modules: ${entry.id} exceeds the ${String(MAX_COMBO_URL_BYTES)}-byte combo URL limit`,
      );
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function comboRevision(entries: readonly ComboEntryRef[]): string {
  return framedHash(
    "combo",
    entries.flatMap((entry) => [entry.id, entry.rev]),
  );
}

function graphRow(
  id: string,
  rev: string,
  fields: { inject?: string[]; external: string[]; immediately: boolean },
): WebBootEntry {
  return {
    id,
    url: comboReference([id], rev),
    rev,
    ...(fields.inject !== undefined ? { inject: fields.inject } : {}),
    ...(fields.immediately ? { immediately: true } : {}),
    ...(fields.external.length > 0 ? { external: fields.external } : {}),
  };
}

/** Hash bundle + sibling chunks without keeping their Buffers alive after hashing. */
function hashClientArtifacts(clientPath: string): {
  rev: string;
  chunkNames: Set<string>;
  baseline: ClientArtifactBaseline;
} {
  const stat = statSync(clientPath);
  const hash = createHash("sha1");
  hash.update(readFileSync(clientPath));
  const chunkNames = new Set<string>();
  const dir = dirname(clientPath);
  for (const name of readdirSync(dir).sort()) {
    if (!CLIENT_CHUNK.test(name)) continue;
    const bytes = readFileSync(join(dir, name));
    chunkNames.add(name);
    hash.update(`\0${name}\0${bytes.length}:`).update(bytes);
  }
  return {
    rev: hash.digest("hex").slice(0, HASH_REVISION_LENGTH),
    chunkNames,
    baseline: { path: clientPath, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size },
  };
}

function prepareSource(
  id: string,
  fileName: string,
  bundle: Buffer,
): { source: string; fallbackSource: string } {
  let source = bundle.toString("utf8");
  const sourceUrl = SOURCE_URL_TRAILER.exec(source)?.[1];
  source = source.replace(SOURCE_URL_TRAILER, "").replace(SOURCE_MAP_TRAILER, "");
  if (!source.endsWith("\n")) source += "\n";
  const fallbackSource =
    sourceUrl === undefined
      ? `/plugins/${id}/${fileName}`
      : /^(?:[A-Za-z][A-Za-z\d+.-]*:|\/)/.test(sourceUrl)
        ? sourceUrl
        : `/${sourceUrl}`;
  return { source, fallbackSource };
}

function newlineCount(value: string): number {
  let count = 0;
  for (const char of value) if (char === "\n") count += 1;
  return count;
}

function readSourceMapFile(clientPath: string): Record<string, unknown> | undefined {
  let body: Buffer;
  try {
    body = readFileSync(`${clientPath}.map`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    const parsed =
      typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
    if (
      parsed === undefined ||
      parsed.version !== 3 ||
      !Array.isArray(parsed.sources) ||
      parsed.sources.some((source) => typeof source !== "string") ||
      !Array.isArray(parsed.names) ||
      parsed.names.some((name) => typeof name !== "string") ||
      typeof parsed.mappings !== "string"
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function comboSectionMap(id: string, original: Record<string, unknown>): Record<string, unknown> {
  const sourcePaths = original.sources as string[];
  const sourceRoot = typeof original.sourceRoot === "string" ? original.sourceRoot : "";
  const base = new URL(`/plugins/${id}/client.js.map`, "http://dsh.invalid");
  const relocated = sourcePaths.map((source) => {
    const separator =
      sourceRoot !== "" && !sourceRoot.endsWith("/") && !source.startsWith("/") ? "/" : "";
    const resolved = new URL(`${sourceRoot}${separator}${source}`, base);
    return resolved.origin === base.origin
      ? `${resolved.pathname}${resolved.search}${resolved.hash}`
      : resolved.href;
  });
  const section: Record<string, unknown> = { ...original, sources: relocated };
  delete section.sourceRoot;
  return section;
}

function identitySectionMap(source: string, sourceUrl: string): Record<string, unknown> {
  const mappings = Array.from({ length: newlineCount(source) }, (_, index) =>
    index === 0 ? "AAAA" : "AACA",
  ).join(";");
  return {
    version: 3,
    names: [],
    sources: [sourceUrl],
    sourcesContent: [source],
    mappings,
  };
}

class BoundedBufferLru {
  private readonly entries = new Map<string, Buffer>();
  private totalBytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly maxEntryBytes: number,
  ) {}

  get(key: string): Buffer | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, value: Buffer): void {
    if (value.byteLength > this.maxEntryBytes || value.byteLength > this.maxBytes) return;
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.totalBytes -= existing.byteLength;
      this.entries.delete(key);
    }
    while (this.totalBytes + value.byteLength > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest !== undefined) this.totalBytes -= oldest.byteLength;
    }
    this.entries.set(key, value);
    this.totalBytes += value.byteLength;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  get bytes(): number {
    return this.totalBytes;
  }
}

export interface DiskClientAssetsOptions {
  readonly sources: readonly ClientSource[];
  readonly externalClients?: ClientModules;
  readonly maxCacheBytes?: number;
  readonly maxCacheEntryBytes?: number;
}

/**
 * Production ClientAssets implementation combining disk-backed built-ins with
 * ClientModules-managed external extensions.
 */
export class DiskBackedClientAssets implements ClientAssets {
  private readonly builtins = new Map<string, DiskBuiltinRecord>();
  private readonly externalClients: ClientModules | undefined;
  private readonly graphListeners = new Set<() => void>();
  private readonly rebuildListeners = new Set<(id: string, rev: string) => void>();
  private readonly scriptCache: BoundedBufferLru;
  private readonly combos = new Map<string, ComboDescriptor>();
  private readonly mapCombos = new Map<string, ComboDescriptor>();
  private previousCombos = new Map<string, ComboDescriptor>();
  private composed: WebBootGraph;
  private readonly unsubscribeExternalGraph: (() => void) | undefined;
  private readonly unsubscribeExternalRebuilt: (() => void) | undefined;

  constructor(options: DiskClientAssetsOptions) {
    this.externalClients = options.externalClients;
    this.scriptCache = new BoundedBufferLru(
      options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES,
      options.maxCacheEntryBytes ?? DEFAULT_MAX_CACHE_ENTRY_BYTES,
    );
    for (const source of options.sources) {
      if (this.builtins.has(source.id)) {
        throw new Error(`client-modules: duplicate browser plugin ${source.id}`);
      }
      const hashed = hashClientArtifacts(source.clientPath);
      const external = source.manifest.external ?? [];
      const immediately = source.manifest.immediately ?? false;
      this.builtins.set(source.id, {
        entry: graphRow(source.id, hashed.rev, {
          ...(source.manifest.inject !== undefined ? { inject: source.manifest.inject } : {}),
          external,
          immediately,
        }),
        clientPath: source.clientPath,
        external,
        immediately,
        ...(source.manifest.inject !== undefined ? { inject: source.manifest.inject } : {}),
        chunkNames: hashed.chunkNames,
        baseline: hashed.baseline,
      });
    }
    this.composed = this.compose();
    this.unsubscribeExternalGraph = this.externalClients?.onGraphChanged(() => {
      this.composed = this.compose();
      this.notifyGraphChanged();
    });
    this.unsubscribeExternalRebuilt = this.externalClients?.onRebuilt((id, rev) => {
      for (const listener of this.rebuildListeners) {
        try {
          listener(id, rev);
        } catch {
          // isolate subscriber failures
        }
      }
    });
  }

  get cachedScriptBytes(): number {
    return this.scriptCache.bytes;
  }

  dispose(): void {
    this.unsubscribeExternalGraph?.();
    this.unsubscribeExternalRebuilt?.();
    this.scriptCache.clear();
    this.graphListeners.clear();
    this.rebuildListeners.clear();
  }

  graph(): ClientGraph {
    return this.composed;
  }

  artifactBaseline(id: string): ClientArtifactBaseline | undefined {
    const builtin = this.builtins.get(id);
    if (builtin !== undefined) return { ...builtin.baseline };
    return this.externalClients?.artifactBaseline(id);
  }

  onGraphChanged(listener: () => void): () => void {
    this.graphListeners.add(listener);
    return () => {
      this.graphListeners.delete(listener);
    };
  }

  onRebuilt(listener: (id: string, rev: string) => void): () => void {
    this.rebuildListeners.add(listener);
    return () => {
      this.rebuildListeners.delete(listener);
    };
  }

  rebuilt(id: string): string | undefined {
    const record = this.builtins.get(id);
    if (record === undefined) return this.externalClients?.rebuilt(id);
    const hashed = hashClientArtifacts(record.clientPath);
    if (hashed.rev === record.entry.rev) return hashed.rev;
    record.baseline = hashed.baseline;
    record.chunkNames = hashed.chunkNames;
    record.entry = graphRow(id, hashed.rev, {
      ...(record.inject !== undefined ? { inject: record.inject } : {}),
      external: record.external,
      immediately: record.immediately,
    });
    this.scriptCache.clear();
    this.composed = this.compose();
    // Disk-backed builtins do not keep previous file snapshots in memory, so drop stale
    // immutable combo descriptors once a builtin changes on disk.
    this.previousCombos.clear();
    for (const listener of this.rebuildListeners) {
      try {
        listener(id, hashed.rev);
      } catch {
        // isolate subscriber failures
      }
    }
    this.notifyGraphChanged();
    return hashed.rev;
  }

  async fetchBundle(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405 });
    }
    const resource = this.resolveResource(request.url, request.method === "HEAD");
    if (resource === undefined) return new Response(null, { status: 404 });
    return new Response(resource.body === undefined ? null : Uint8Array.from(resource.body), {
      status: 200,
      headers: {
        "content-type": resource.contentType,
        "cache-control": IMMUTABLE_CACHE,
      },
    });
  }

  readBundle(url: string): { body: Buffer; contentType: string } | undefined {
    const resource = this.resolveResource(url, false);
    if (resource === undefined || resource.body === undefined) return undefined;
    return { body: resource.body, contentType: resource.contentType };
  }

  private notifyGraphChanged(): void {
    for (const listener of this.graphListeners) {
      try {
        listener();
      } catch {
        // isolate subscriber failures
      }
    }
  }

  private compose(): WebBootGraph {
    const externalEntries = this.externalClients?.graph().entries ?? [];
    for (const ext of externalEntries) {
      if (this.builtins.has(ext.id)) {
        throw new Error(`client-modules: duplicate browser plugin ${ext.id}`);
      }
    }
    const allRawEntries: WebBootEntry[] = [
      ...[...this.builtins.values()].map((record) => record.entry),
      ...externalEntries,
    ];
    const entries = orderByModuleGraph(allRawEntries);
    const refFor = (entry: WebBootEntry): ComboEntryRef => ({
      id: entry.id,
      rev: entry.rev,
      ...(this.builtins.has(entry.id) ? { builtin: this.builtins.get(entry.id) } : {}),
    });
    const entryById = new Map(entries.map((entry) => [entry.id, entry]));
    const bootstrap = PARSER_PRELOAD_IDS.map((id) => entryById.get(id))
      .filter((entry): entry is WebBootEntry => entry !== undefined)
      .map(refFor);
    const bootstrapIds = new Set(bootstrap.map((entry) => entry.id));
    const application = entries.filter((entry) => !bootstrapIds.has(entry.id)).map(refFor);

    const nextCombos = new Map<string, ComboDescriptor>();
    const nextMapCombos = new Map<string, ComboDescriptor>();
    const batches: WebBootBatch[] = [];

    const registerCombo = (
      refs: readonly ComboEntryRef[],
      revision?: string,
      phase?: WebBootBatchPhase,
    ): void => {
      const rev = revision ?? comboRevision(refs);
      const ids = refs.map((ref) => ref.id);
      const url = comboUrl(ids, rev);
      const sourceMapUrl = comboUrl(ids, rev, true);
      const descriptor: ComboDescriptor = { url, rev, entries: refs, sourceMapUrl };
      if (!nextCombos.has(url)) nextCombos.set(url, descriptor);
      if (!nextMapCombos.has(sourceMapUrl)) nextMapCombos.set(sourceMapUrl, descriptor);
      if (phase !== undefined) {
        batches.push({ phase, url: url.slice(1), rev, entries: ids });
      }
    };

    for (const group of partitionComboRefs(bootstrap)) {
      registerCombo(group, undefined, "bootstrap");
    }
    for (const group of partitionComboRefs(application)) {
      registerCombo(group, undefined, "application");
    }
    for (const entry of entries) {
      registerCombo([refFor(entry)], entry.rev);
    }

    this.previousCombos = new Map(this.combos);
    this.combos.clear();
    for (const [k, v] of nextCombos) this.combos.set(k, v);
    this.mapCombos.clear();
    for (const [k, v] of nextMapCombos) this.mapCombos.set(k, v);

    return { rev: shortHash(JSON.stringify({ entries, batches })), entries, batches };
  }

  private readEntryBytes(ref: ComboEntryRef): Buffer | undefined {
    if (ref.builtin !== undefined) return readFileSync(ref.builtin.clientPath);
    return this.externalClients?.readBundle(`http://x${comboUrl([ref.id], ref.rev)}`)?.body;
  }

  private buildComboScript(combo: ComboDescriptor): Buffer | undefined {
    let source = "";
    for (const ref of combo.entries) {
      const bytes = this.readEntryBytes(ref);
      if (bytes === undefined) return undefined;
      source += `${prepareSource(ref.id, "client.js", bytes).source};\n`;
    }
    const mapSearch = comboSearch(
      combo.entries.map((entry) => entry.id),
      combo.rev,
      true,
    );
    return Buffer.from(`${source}//# sourceMappingURL=${mapSearch}\n`);
  }

  private buildComboSourceMap(combo: ComboDescriptor): Buffer | undefined {
    const sections: { offset: { line: number; column: 0 }; map: Record<string, unknown> }[] = [];
    let line = 0;
    for (const ref of combo.entries) {
      const bytes = this.readEntryBytes(ref);
      if (bytes === undefined) return undefined;
      const prepared = prepareSource(ref.id, "client.js", bytes);
      let section = identitySectionMap(prepared.source, prepared.fallbackSource);
      if (ref.builtin !== undefined) {
        const authored = readSourceMapFile(ref.builtin.clientPath);
        if (authored !== undefined) {
          try {
            section = comboSectionMap(ref.id, authored);
          } catch {
            // Keep identity fallback when authored map has invalid URLs.
          }
        }
      } else {
        const externalMap = this.externalClients?.readBundle(
          `http://x${comboUrl([ref.id], ref.rev, true)}`,
        )?.body;
        if (externalMap !== undefined) {
          try {
            const parsed: unknown = JSON.parse(externalMap.toString("utf8"));
            const firstSection =
              typeof parsed === "object" &&
              parsed !== null &&
              Array.isArray((parsed as { sections?: unknown }).sections)
                ? ((parsed as { sections: Array<{ map?: unknown }> }).sections[0]?.map as
                    Record<string, unknown> | undefined)
                : undefined;
            if (
              firstSection !== undefined &&
              firstSection.version === 3 &&
              Array.isArray(firstSection.sources) &&
              Array.isArray(firstSection.names) &&
              typeof firstSection.mappings === "string"
            ) {
              section = firstSection;
            }
          } catch {
            // Keep identity fallback when external map cannot be parsed.
          }
        }
      }
      sections.push({ offset: { line, column: 0 }, map: section });
      line += newlineCount(`${prepared.source};\n`);
    }
    return Buffer.from(`${JSON.stringify({ version: 3, file: "client.js", sections })}\n`);
  }

  private resolveResource(
    url: string,
    headOnly: boolean,
  ): { contentType: string; body?: Buffer } | undefined {
    const requestUrl = new URL(url, "http://x");
    const resourceUrl = `${requestUrl.pathname}${requestUrl.search}`;

    const scriptCombo = this.combos.get(resourceUrl) ?? this.previousCombos.get(resourceUrl);
    if (scriptCombo !== undefined) {
      const contentType = "text/javascript; charset=utf-8";
      if (headOnly) return { contentType };
      const cached = this.scriptCache.get(resourceUrl);
      if (cached !== undefined) return { contentType, body: cached };
      const built = this.buildComboScript(scriptCombo);
      if (built === undefined) return undefined;
      this.scriptCache.set(resourceUrl, built);
      return { contentType, body: built };
    }

    // Source maps are generated/read on demand and never pinned in heap memory.
    const mapCombo = this.mapCombos.get(resourceUrl);
    if (mapCombo !== undefined) {
      const contentType = "application/json; charset=utf-8";
      if (headOnly) return { contentType };
      const built = this.buildComboSourceMap(mapCombo);
      if (built === undefined) return undefined;
      return { contentType, body: built };
    }

    // Built-in package-local chunks.
    for (const record of this.builtins.values()) {
      const prefix = `/plugins/${record.entry.id}/`;
      if (!requestUrl.pathname.startsWith(prefix)) continue;
      const requested = requestUrl.pathname.slice(prefix.length);
      const sourceMap = requested.endsWith(".map");
      const fileName = sourceMap ? requested.slice(0, -".map".length) : requested;
      if (!CLIENT_CHUNK.test(fileName) || !record.chunkNames.has(fileName)) return undefined;
      if (resourceUrl !== chunkUrl(record.entry.id, fileName, record.entry.rev, sourceMap)) {
        return undefined;
      }
      const chunkPath = join(dirname(record.clientPath), fileName);
      if (sourceMap) {
        const contentType = "application/json; charset=utf-8";
        if (headOnly) return { contentType };
        const bytes = readFileSync(chunkPath);
        const prepared = prepareSource(record.entry.id, fileName, bytes);
        const authored = readSourceMapFile(chunkPath);
        let section = identitySectionMap(prepared.source, prepared.fallbackSource);
        if (authored !== undefined) {
          try {
            section = comboSectionMap(record.entry.id, authored);
          } catch {
            // keep identity fallback
          }
        }
        return {
          contentType,
          body: Buffer.from(
            `${JSON.stringify({ version: 3, file: fileName, sections: [{ offset: { line: 0, column: 0 }, map: section }] })}\n`,
          ),
        };
      }
      const contentType = "text/javascript; charset=utf-8";
      if (headOnly) return { contentType };
      const cached = this.scriptCache.get(resourceUrl);
      if (cached !== undefined) return { contentType, body: cached };
      const bytes = readFileSync(chunkPath);
      const prepared = prepareSource(record.entry.id, fileName, bytes);
      const body = Buffer.from(
        `${prepared.source};\n//# sourceMappingURL=${chunkMapReference(fileName, record.entry.rev)}\n`,
      );
      this.scriptCache.set(resourceUrl, body);
      return { contentType, body };
    }

    // External package-local chunks fall through to ClientModules.
    if (this.externalClients !== undefined) {
      const external = this.externalClients.readBundle(url);
      if (external !== undefined) {
        return headOnly ? { contentType: external.contentType } : external;
      }
    }
    return undefined;
  }
}
