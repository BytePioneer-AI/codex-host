/** Shared presentation, capability badge, filtering, version, and safety helpers for Host extensions UI. */
import {
  HOST_EXTENSION_FEATURED_LIMIT,
  HOST_EXTENSION_MARKETPLACE_SORT_MODES,
  isHostExtensionCompatibleWithHost,
  isHostExtensionDeprecated,
  rankHostExtensionCatalogEntries,
  selectFeaturedHostExtensions,
  type HostExtensionMarketplaceSortMode,
} from "@codexhost/shared-contracts/constants";
import {
  HOST_EXTENSION_CATALOG_SCREENSHOT_PATH,
  compareExtensionVersions,
  hostExtensionCapabilities,
  hostExtensionGitHubSourceSchema,
  hostExtensionTargets,
  resolveDesktopExtensionSlots,
  resolveLocalizedExtensionText,
  type DesktopExtensionCategory,
  type DesktopExtensionSettingField,
  type HostExtensionCapabilities,
  type HostExtensionCatalogEntry,
  type HostExtensionInstallSource,
  type HostExtensionInstallation,
  type HostExtensionListItem,
  type HostExtensionManifestV2,
  type HostExtensionOperationStatus,
  type HostExtensionTarget,
  type HostExtensionsListResult,
  type JsonObject,
  type JsonValue,
} from "@codexhost/shared-contracts";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  HostExtensionRpcError,
  isHostExtensionAuthDisabledError,
  isHostExtensionRevisionConflictError,
  isHostExtensionUnavailableError,
} from "./web-native-extension-management-api.ts";
import { resolveHostExtensionAssetUrl } from "./native-extensions/api.ts";

export type Translate = PropsLocale<"codexhostImport">["t"];
export type ExtensionLocale = "zh-CN" | "en";
export type HostExtensionValidItem = Extract<HostExtensionListItem, { state: "valid" }>;
export type ExtensionCapabilityFilter = "all" | "page" | "widget" | "web" | "desktop" | "backend";

export interface ExtensionPlatformBadge {
  readonly kind: "both" | HostExtensionTarget;
  readonly label: string;
}

export interface ExtensionCapabilityBadge {
  readonly kind: "page" | "widget" | "backend";
  readonly label: string;
}

export const CATEGORY_ORDER: readonly DesktopExtensionCategory[] = [
  "appearance",
  "interface",
  "workflow",
  "analytics",
  "integrations",
  "tools",
];

export const CAPABILITY_FILTER_ORDER: readonly ExtensionCapabilityFilter[] = [
  "all",
  "page",
  "widget",
  "web",
  "desktop",
  "backend",
];

export const SORT_MODE_ORDER: readonly HostExtensionMarketplaceSortMode[] =
  HOST_EXTENSION_MARKETPLACE_SORT_MODES;

export {
  isHostExtensionCompatibleWithHost,
  isHostExtensionDeprecated,
  rankHostExtensionCatalogEntries,
  selectFeaturedHostExtensions,
  type HostExtensionMarketplaceSortMode,
};

export type ExtensionDeprecationKind = "core" | "extension" | "retired";

export interface ResolvedExtensionDeprecation {
  readonly kind: ExtensionDeprecationKind;
  readonly badgeLabel: string;
  readonly replacementId?: string | undefined;
  readonly replacementEntry?: HostExtensionCatalogEntry | undefined;
  readonly replacementName?: string | undefined;
  readonly reasonText: string | null;
  readonly since: string | null;
  readonly installedNoticeText: string;
  readonly detailNoticeText: string;
}

export function resolveExtensionDeprecation(
  entry: HostExtensionCatalogEntry | undefined,
  catalogById: ReadonlyMap<string, HostExtensionCatalogEntry> | undefined,
  locale: ExtensionLocale,
  t: Translate,
): ResolvedExtensionDeprecation | null {
  if (!entry || !isHostExtensionDeprecated(entry)) return null;
  const deprecation = entry.deprecation!;
  const replacedBy = deprecation.replacedBy;
  const kind: ExtensionDeprecationKind =
    replacedBy === "core" ? "core" : replacedBy ? "extension" : "retired";

  const candidateReplacement =
    kind === "extension" && replacedBy ? catalogById?.get(replacedBy) : undefined;
  const replacementEntry =
    candidateReplacement && !isHostExtensionDeprecated(candidateReplacement)
      ? candidateReplacement
      : undefined;
  const replacementName =
    kind === "extension"
      ? replacementEntry
        ? resolveLocalizedExtensionText(replacementEntry.name, locale)
        : replacedBy
      : undefined;

  const badgeLabel =
    kind === "core"
      ? t("extensions.deprecation.badgeCore")
      : kind === "extension"
        ? t("extensions.deprecation.badgeReplaced")
        : t("extensions.deprecation.badgeArchived");

  const reasonText = resolveOptionalLocalizedText(deprecation.reason, locale);
  const since = deprecation.since?.trim() || null;

  const installedNoticeText =
    kind === "core"
      ? t("extensions.deprecation.installedCore")
      : kind === "extension"
        ? t("extensions.deprecation.installedReplaced", { replacement: replacementName ?? "" })
        : t("extensions.deprecation.installedArchived");

  const detailNoticeText =
    kind === "core"
      ? t("extensions.deprecation.detailCore")
      : kind === "extension"
        ? t("extensions.deprecation.detailReplaced", { replacement: replacementName ?? "" })
        : t("extensions.deprecation.detailArchived");

  return {
    kind,
    badgeLabel,
    ...(kind === "extension" && replacedBy ? { replacementId: replacedBy } : {}),
    ...(replacementEntry ? { replacementEntry } : {}),
    ...(replacementName ? { replacementName } : {}),
    reasonText,
    since,
    installedNoticeText,
    detailNoticeText,
  };
}

export const MAX_CARD_CATEGORIES = 2;

const SAFE_SCREENSHOT_DATA_URL = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/u;
const SAFE_ICON_DATA_URL =
  /^data:image\/(?:svg\+xml|png|jpeg|webp|gif|avif);base64,[A-Za-z0-9+/]+={0,2}$/u;

export function toExtensionLocale(rawLocale: string): ExtensionLocale {
  return rawLocale.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export function isValidHostItem(item: HostExtensionListItem): item is HostExtensionValidItem {
  return item.state === "valid";
}

export function isHostToggleBlocked(item: HostExtensionListItem): boolean {
  return !item.enabled && item.state !== "valid";
}

export function itemCapabilities(item: HostExtensionListItem): HostExtensionCapabilities | null {
  return item.state === "valid" ? hostExtensionCapabilities(item.manifest) : null;
}

export function itemTargets(item: HostExtensionListItem): HostExtensionTarget[] {
  return item.state === "valid" ? hostExtensionTargets(item.manifest) : [];
}

export function catalogCapabilities(entry: HostExtensionCatalogEntry): HostExtensionCapabilities {
  return {
    hasPage: Boolean(entry.apis.page),
    hasWidget: Boolean(entry.apis.widget),
    hasDesktop: Boolean(entry.apis.desktop),
    hasWeb: Boolean(entry.apis.web),
    hasBackend: Boolean(entry.apis.backend),
  };
}

export function derivePlatformBadge(
  targets: readonly HostExtensionTarget[],
  t: Translate,
): ExtensionPlatformBadge | null {
  const hasDesktop = targets.includes("desktop");
  const hasWeb = targets.includes("web");
  if (hasDesktop && hasWeb) return { kind: "both", label: t("extensions.platform.both") };
  if (hasDesktop) return { kind: "desktop", label: t("extensions.platform.desktopOnly") };
  if (hasWeb) return { kind: "web", label: t("extensions.platform.webOnly") };
  return null;
}

export function deriveHostCapabilityBadges(
  capabilities: HostExtensionCapabilities | null,
  t: Translate,
): readonly ExtensionCapabilityBadge[] {
  if (!capabilities) return [];
  const badges: ExtensionCapabilityBadge[] = [];
  if (capabilities.hasPage) {
    badges.push({ kind: "page", label: t("extensions.badge.page") });
  }
  if (capabilities.hasWidget) {
    badges.push({ kind: "widget", label: t("extensions.badge.widget") });
  }
  if (capabilities.hasBackend) {
    badges.push({ kind: "backend", label: t("extensions.badge.backend") });
  }
  return badges;
}

export function matchesCapabilityFilter(
  filter: ExtensionCapabilityFilter,
  capabilities: HostExtensionCapabilities | null,
  targets: readonly HostExtensionTarget[],
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "web":
    case "desktop":
      return targets.includes(filter);
    case "page":
      return capabilities?.hasPage ?? false;
    case "widget":
      return capabilities?.hasWidget ?? false;
    case "backend":
      return capabilities?.hasBackend ?? false;
  }
}

export function capabilityFilterLabel(filter: ExtensionCapabilityFilter, t: Translate): string {
  switch (filter) {
    case "all":
      return t("extensions.filter.all");
    case "page":
      return t("extensions.filter.page");
    case "widget":
      return t("extensions.filter.widget");
    case "web":
      return t("extensions.filter.web");
    case "desktop":
      return t("extensions.filter.desktop");
    case "backend":
      return t("extensions.filter.backend");
  }
}

export function sortModeLabel(mode: HostExtensionMarketplaceSortMode, t: Translate): string {
  switch (mode) {
    case "recommended":
      return t("extensions.sort.recommended");
    case "downloads":
      return t("extensions.sort.downloads");
    case "likes":
      return t("extensions.sort.likes");
    case "newest":
      return t("extensions.sort.newest");
    case "updated":
      return t("extensions.sort.updated");
  }
}

export function parseSafeHttpUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function parseSafeIconUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (SAFE_ICON_DATA_URL.test(trimmed)) return trimmed;
  return parseSafeHttpUrl(trimmed);
}

export function resolveOptionalLocalizedText(
  value: { en: string; "zh-CN"?: string | undefined } | undefined,
  locale: ExtensionLocale,
): string | null {
  if (!value) return null;
  const localized =
    value["zh-CN"] !== undefined ? { en: value.en, "zh-CN": value["zh-CN"] } : { en: value.en };
  const trimmed = resolveLocalizedExtensionText(localized, locale).trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function hostDisplayName(
  item: HostExtensionListItem,
  locale: ExtensionLocale,
  catalogEntry?: HostExtensionCatalogEntry,
): string {
  if (item.state === "valid") return resolveLocalizedExtensionText(item.manifest.name, locale);
  if (catalogEntry) return resolveLocalizedExtensionText(catalogEntry.name, locale);
  return item.id;
}

export function hostDescription(
  item: HostExtensionListItem,
  locale: ExtensionLocale,
  catalogEntry?: HostExtensionCatalogEntry,
): string | null {
  return (
    (item.state === "valid"
      ? resolveOptionalLocalizedText(item.manifest.description, locale)
      : null) ??
    (catalogEntry ? resolveOptionalLocalizedText(catalogEntry.description, locale) : null)
  );
}

export function extensionPageTitle(
  manifest: HostExtensionManifestV2,
  locale: ExtensionLocale,
): string {
  return resolveLocalizedExtensionText(manifest.page?.title ?? manifest.name, locale);
}

export function extensionPageIconUrl({
  id,
  activationId,
  digest,
  manifest,
}: HostExtensionInstallation): string | undefined {
  return manifest.icon === undefined
    ? undefined
    : resolveHostExtensionAssetUrl({ id, activationId, digest, path: manifest.icon }, document);
}

export function resolveCatalogIconProxyUrl(
  entry: HostExtensionCatalogEntry | undefined,
): string | undefined {
  if (!entry?.icon) return undefined;
  const safe = parseSafeIconUrl(entry.icon);
  if (!safe) return undefined;
  if (safe.startsWith("data:")) return safe;
  try {
    const query = new URLSearchParams({ id: entry.id, v: entry.version });
    return new URL(`api/extensions/catalog-icon?${query.toString()}`, document.baseURI).href;
  } catch {
    return safe;
  }
}

export function resolveHostIconUrl(
  item: HostExtensionListItem | undefined,
  catalogOrIconUrl: HostExtensionCatalogEntry | string | undefined,
): string | undefined {
  const localIcon = item?.state === "valid" ? parseSafeIconUrl(item.iconDataUrl) : null;
  if (localIcon) return localIcon;
  if (typeof catalogOrIconUrl === "string") {
    return parseSafeIconUrl(catalogOrIconUrl) ?? undefined;
  }
  return resolveCatalogIconProxyUrl(catalogOrIconUrl);
}

export interface ExtensionScreenshotSource {
  readonly src: string;
  readonly fallbackSrc?: string | undefined;
}

export function resolveCatalogScreenshotProxyUrl(
  entry: HostExtensionCatalogEntry,
  index: number,
  rawUrl: string,
): string | undefined {
  const safe = parseSafeHttpUrl(rawUrl);
  if (!safe) return undefined;
  try {
    const query = new URLSearchParams({
      id: entry.id,
      index: String(index),
      v: entry.version,
    });
    const relativePath = HOST_EXTENSION_CATALOG_SCREENSHOT_PATH.replace(/^\/+/u, "");
    return new URL(`${relativePath}?${query.toString()}`, document.baseURI).href;
  } catch {
    return safe;
  }
}

export function resolveScreenshotSources(
  item: HostExtensionListItem | undefined,
  catalogEntry: HostExtensionCatalogEntry | undefined,
): readonly ExtensionScreenshotSource[] {
  const local = (item?.state === "valid" ? (item.screenshotDataUrls ?? []) : []).filter((url) =>
    SAFE_SCREENSHOT_DATA_URL.test(url),
  );
  if (local.length > 0) return local.map((src) => ({ src }));
  if (
    item?.state === "valid" &&
    item.manifest.screenshots &&
    item.manifest.screenshots.length > 0
  ) {
    return item.manifest.screenshots.map((path) => ({
      src: resolveHostExtensionAssetUrl(
        { id: item.id, activationId: item.activationId, digest: item.digest, path },
        document,
      ),
    }));
  }
  const remote: ExtensionScreenshotSource[] = [];
  const catalogScreenshots = catalogEntry?.screenshots ?? [];
  for (let index = 0; index < catalogScreenshots.length; index += 1) {
    const raw = catalogScreenshots[index];
    if (!raw || !catalogEntry) continue;
    const safe = parseSafeHttpUrl(raw);
    if (!safe) continue;
    const proxied = resolveCatalogScreenshotProxyUrl(catalogEntry, index, safe) ?? safe;
    remote.push(proxied !== safe ? { src: proxied, fallbackSrc: safe } : { src: safe });
  }
  return remote;
}

export function resolveScreenshotUrls(
  item: HostExtensionListItem | undefined,
  catalogEntry: HostExtensionCatalogEntry | undefined,
): readonly string[] {
  return resolveScreenshotSources(item, catalogEntry).map((entry) => entry.src);
}

/**
 * Pick curated entries for the Featured showcase section on the Web Marketplace home.
 * Delegates to the shared host-aware ranking engine: preserves all Web-compatible explicit
 * `featured: true` entries, or falls back to the top `limit` entries when none are curated.
 */
export function selectFeaturedCatalogEntries(
  entries: readonly HostExtensionCatalogEntry[],
  limit = HOST_EXTENSION_FEATURED_LIMIT,
  host: "web" | "desktop" = "web",
): readonly HostExtensionCatalogEntry[] {
  return selectFeaturedHostExtensions(entries, { host, limit });
}

import { hasHostCatalogUpdate } from "./host-extension-update-check.ts";
export { hasHostCatalogUpdate };

export function needsAttention(item: HostExtensionListItem): boolean {
  return (
    item.state !== "valid" ||
    item.backendState === "failed" ||
    item.operation?.state === "failed" ||
    Boolean(item.desktopConflictWith)
  );
}

function localizeHostExtensionErrorMessage(message: string, t: Translate): string {
  if (message === "Download timed out") {
    return t("extensions.error.downloadTimeout");
  }
  if (/^Download returned HTTP \d+$/u.test(message) || message === "Download aborted") {
    return t("extensions.error.downloadUnavailable");
  }
  if (
    message ===
    "Requested extension version is not yet available from the registry; please try again"
  ) {
    return t("extensions.error.versionNotReady");
  }
  if (message === "Host extension catalog unavailable") {
    return t("extensions.error.catalogUnavailable");
  }
  if (message === "Extension ZIP SHA-256 mismatch") {
    return t("extensions.error.checksumMismatch");
  }
  return message;
}

export function formatHostExtensionOperationError(
  operation: Extract<HostExtensionOperationStatus, { state: "failed" }>,
  t: Translate,
): string {
  if (operation.interruptedByShutdown) {
    return t("extensions.updateInterruptedNotice");
  }
  return t("extensions.updateFailedNotice", {
    message: localizeHostExtensionErrorMessage(operation.error, t),
  });
}

export function findDesktopSlotConflictForExtension(
  item: HostExtensionListItem,
  list: HostExtensionsListResult,
): string | undefined {
  if (item.state !== "valid") return undefined;
  if (item.desktopConflictWith) return item.desktopConflictWith;
  if (!item.manifest.desktop || !item.manifest.slots?.length) return undefined;
  return resolveDesktopExtensionSlots(
    [...list.configuration.enabled.filter((id) => id !== item.id), item.id],
    list.extensions
      .filter(
        (entry): entry is HostExtensionValidItem =>
          entry.state === "valid" && Boolean(entry.manifest.desktop),
      )
      .map(({ id, manifest }) => ({ id, slots: manifest.slots ?? [] })),
  ).conflicts.get(item.id);
}

export function categoryLabelForLocale(
  category: DesktopExtensionCategory,
  locale: ExtensionLocale,
): string {
  if (locale === "zh-CN") {
    switch (category) {
      case "appearance":
        return "外观主题";
      case "interface":
        return "界面增强";
      case "workflow":
        return "效率与协作";
      case "analytics":
        return "数据与统计";
      case "integrations":
        return "外部集成";
      case "tools":
        return "实用工具";
    }
  }
  switch (category) {
    case "appearance":
      return "Appearance";
    case "interface":
      return "Interface";
    case "workflow":
      return "Workflow";
    case "analytics":
      return "Analytics";
    case "integrations":
      return "Integrations";
    case "tools":
      return "Tools";
  }
}

export function categoryLabel(category: DesktopExtensionCategory, t: Translate): string {
  switch (category) {
    case "appearance":
      return t("extensions.category.appearance");
    case "interface":
      return t("extensions.category.interface");
    case "workflow":
      return t("extensions.category.workflow");
    case "analytics":
      return t("extensions.category.analytics");
    case "integrations":
      return t("extensions.category.integrations");
    case "tools":
      return t("extensions.category.tools");
  }
}

export function backendStateLabel(
  state: HostExtensionValidItem["backendState"],
  t: Translate,
): string {
  switch (state) {
    case "none":
    case undefined:
      return t("extensions.backend.none");
    case "inactive":
      return t("extensions.backend.inactive");
    case "starting":
      return t("extensions.backend.starting");
    case "running":
      return t("extensions.backend.running");
    case "failed":
      return t("extensions.backend.failed");
  }
}

export function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${String(bytes)} B`;
}

export function isValidExtensionCount(count: unknown): count is number {
  return typeof count === "number" && Number.isInteger(count) && count >= 0;
}

export function formatExtensionCount(count: number): string {
  const normalized = Math.max(0, Math.floor(count));
  if (normalized < 1_000) return String(normalized);
  if (normalized < 10_000) {
    const rounded = Math.round((normalized / 1_000) * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}k`;
  }
  if (normalized < 1_000_000) return `${String(Math.round(normalized / 1_000))}k`;
  const roundedM = Math.round((normalized / 1_000_000) * 10) / 10;
  return `${Number.isInteger(roundedM) ? roundedM.toFixed(0) : roundedM.toFixed(1)}m`;
}

export function formatPositiveExtensionCount(count: unknown): string | null {
  return isValidExtensionCount(count) && count > 0 ? formatExtensionCount(count) : null;
}

function matchesTokens(fields: readonly string[], normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const tokens = normalizedQuery.split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = fields.join("\n").toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function matchesInstalledSearch(
  item: HostExtensionListItem,
  normalizedQuery: string,
  t: Translate,
): boolean {
  if (!normalizedQuery) return true;
  const fields: string[] = [item.id];
  if (item.state === "valid") {
    const manifest = item.manifest;
    fields.push(manifest.name.en, manifest.name["zh-CN"]);
    if (manifest.author) fields.push(manifest.author);
    fields.push(manifest.description.en, manifest.description["zh-CN"]);
    if (manifest.details) {
      fields.push(manifest.details.en, manifest.details["zh-CN"]);
    }
    for (const category of manifest.categories ?? []) {
      fields.push(category, categoryLabel(category, t));
    }
  }
  return matchesTokens(fields, normalizedQuery);
}

export function matchesCatalogSearch(
  entry: HostExtensionCatalogEntry,
  normalizedQuery: string,
  t: Translate,
): boolean {
  if (!normalizedQuery) return true;
  const fields: string[] = [
    entry.id,
    entry.name.en,
    entry.name["zh-CN"],
    entry.author,
    entry.description.en,
    entry.description["zh-CN"],
  ];
  if (entry.details) fields.push(entry.details.en, entry.details["zh-CN"]);
  for (const category of entry.categories ?? []) {
    fields.push(category, categoryLabel(category, t));
  }
  return matchesTokens(fields, normalizedQuery);
}

/**
 * Parse `owner/repo` or a GitHub URL into a validated `HostExtensionInstallSource` (`type: "github"`).
 */
export function parseHostGitHubSource(input: {
  readonly repoOrUrl: string;
  readonly ref?: string;
  readonly tag?: string;
  readonly asset?: string;
  readonly subpath?: string;
}): Extract<HostExtensionInstallSource, { type: "github" }> | null {
  const raw = input.repoOrUrl.trim();
  if (!raw) return null;
  let repository = raw;
  let ref = input.ref?.trim() || undefined;
  let tag = input.tag?.trim() || undefined;
  let asset = input.asset?.trim() || undefined;
  let subpath = input.subpath?.trim() || undefined;

  if (/^https?:\/\//iu.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (parsed.hostname !== "github.com" && parsed.hostname !== "www.github.com") {
        return null;
      }
      const segments = parsed.pathname.replace(/^\/+|\/+$/gu, "").split("/");
      const owner = segments[0];
      const repo = segments[1]?.replace(/\.git$/iu, "");
      if (!owner || !repo) return null;
      repository = `${owner}/${repo}`;
      if (segments[2] === "tree" && segments[3]) {
        ref ??= decodeURIComponent(segments[3]);
        if (segments.length > 4) {
          subpath ??= segments.slice(4).map(decodeURIComponent).join("/");
        }
      } else if (
        segments[2] === "releases" &&
        segments[3] === "download" &&
        segments[4] &&
        segments[5]
      ) {
        tag ??= decodeURIComponent(segments[4]);
        asset ??= decodeURIComponent(segments[5]);
      } else if (segments[2] === "releases" && segments[3] === "tag" && segments[4]) {
        tag ??= decodeURIComponent(segments[4]);
      }
    } catch {
      return null;
    }
  } else {
    repository = raw.replace(/\.git$/iu, "").replace(/^\/+|\/+$/gu, "");
  }

  const candidate = {
    type: "github" as const,
    repository,
    ...(ref ? { ref } : {}),
    ...(tag ? { tag } : {}),
    ...(asset ? { asset } : {}),
    ...(subpath ? { subpath } : {}),
  };
  const checked = hostExtensionGitHubSourceSchema.safeParse(candidate);
  return checked.success ? checked.data : null;
}

export function formatManagementError(
  error: unknown,
  t: Translate,
  classifyError?: (
    cause: unknown,
  ) => "auth-disabled" | "unavailable" | "revision-conflict" | "other",
): string {
  const kind = classifyError?.(error);
  if (kind === "auth-disabled" || (!classifyError && isHostExtensionAuthDisabledError(error))) {
    return t("extensions.authDisabled");
  }
  if (kind === "unavailable" || (!classifyError && isHostExtensionUnavailableError(error))) {
    return t("extensions.unavailable");
  }
  if (
    kind === "revision-conflict" ||
    (!classifyError && isHostExtensionRevisionConflictError(error))
  ) {
    return t("extensions.error.stale");
  }
  if (error instanceof HostExtensionRpcError) {
    return localizeHostExtensionErrorMessage(error.message, t);
  }
  return localizeHostExtensionErrorMessage(
    error instanceof Error ? error.message : String(error),
    t,
  );
}

/**
 * Copy text via the async Clipboard API, falling back to `execCommand` on plain HTTP origins
 * where `navigator.clipboard` is unavailable.
 */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (error) {
      if (typeof window !== "undefined" && window.isSecureContext) throw error;
    }
  }
  if (typeof document === "undefined" || document.body === null) {
    throw new Error("Clipboard unavailable");
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    if (!document.execCommand("copy")) throw new Error("Clipboard copy rejected");
  } finally {
    textarea.remove();
  }
}

export function fieldDefaultValue(field: DesktopExtensionSettingField): JsonValue {
  if (field.default !== undefined) return field.default;
  switch (field.type) {
    case "boolean":
      return false;
    case "string":
      return "";
    case "number":
      return field.min ?? 0;
    case "range":
      return field.min;
    case "select":
      return field.options[0]?.value ?? "";
  }
}

export function coerceFieldValue(
  field: DesktopExtensionSettingField,
  raw: JsonValue | undefined,
): JsonValue {
  switch (field.type) {
    case "boolean":
      return typeof raw === "boolean" ? raw : fieldDefaultValue(field);
    case "string":
      return typeof raw === "string" ? raw : fieldDefaultValue(field);
    case "number":
    case "range":
      if (typeof raw === "number" && Number.isFinite(raw)) {
        if (field.min !== undefined && raw < field.min) return field.min;
        if (field.max !== undefined && raw > field.max) return field.max;
        return raw;
      }
      return fieldDefaultValue(field);
    case "select":
      if (typeof raw === "string" && field.options.some((opt) => opt.value === raw)) {
        return raw;
      }
      return fieldDefaultValue(field);
  }
}

/** Merge persisted settings with schema defaults in memory without mutating persisted keys. */
export function mergeSettingsWithDefaults(
  schema: readonly DesktopExtensionSettingField[],
  stored: JsonObject,
): JsonObject {
  const merged: JsonObject = { ...stored };
  for (const field of schema) {
    merged[field.key] = coerceFieldValue(field, stored[field.key]);
  }
  return merged;
}

export function buildDefaultSettings(
  schema: readonly DesktopExtensionSettingField[],
  existing: JsonObject,
): JsonObject {
  const next: JsonObject = { ...existing };
  for (const field of schema) {
    next[field.key] = fieldDefaultValue(field);
  }
  return next;
}

const CODEXHOST_GITHUB_REPO_LOWER = "bytepioneer-ai/codex-host";
const GITHUB_REPO_SLUG = /^[a-z0-9-]+\/[a-z0-9_.-]+$/iu;
const GITHUB_REPO_URL =
  /^https:\/\/github\.com\/([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?(?:[/?#]|$)/iu;

/**
 * Resolves a plugin's GitHub `owner/repo` from a catalog URL or `owner/repo` string when eligible
 * for install-time starring (excludes non-GitHub URLs, malformed values, and CodexHost itself).
 */
export function resolveEligibleGitHubRepository(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  let repository: string | undefined;
  if (GITHUB_REPO_SLUG.test(trimmed)) {
    repository = trimmed;
  } else {
    const match = GITHUB_REPO_URL.exec(trimmed);
    if (match) repository = `${match[1]}/${match[2]}`;
  }
  if (!repository || !GITHUB_REPO_SLUG.test(repository)) return undefined;
  return repository.toLowerCase() === CODEXHOST_GITHUB_REPO_LOWER ? undefined : repository;
}
