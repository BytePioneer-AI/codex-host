import { expect, it } from "vitest";
import {
  CLIENT_CHANNEL_METHODS,
  clientChannelEventSchema,
  DESKTOP_EXTENSION_ICON_MAX_BYTES,
  EXTENSION_LIKES_MAX_PER_EXTENSION,
  HOST_EXTENSION_MANAGEMENT_METHODS,
  HOST_EXTENSION_NOTIFICATION_PERMISSION,
  HOST_EXTENSION_PAGE_API_VERSION,
  HOST_EXTENSION_PAGE_CSS_VARIABLES,
  HOST_EXTENSIONS_RPC,
  WEB_EXTENSION_REGIONS,
  hostExtensionAssetUrl,
  hostExtensionCapabilities,
  hostExtensionCatalogEntrySchema,
  hostExtensionHasPermission,
  hostExtensionListItemSchema,
  hostExtensionManifestV2Schema,
  hostExtensionsListResultSchema,
  hostExtensionTargets,
  hostExtensionsRpcSchemas,
  isHostExtensionManagementMethod,
  parseHostExtensionManifest,
  tryCompareExtensionVersions,
} from "../src/index.js";

const localized = { en: "Fixture", "zh-CN": "测试" };
const header = {
  manifestVersion: 2,
  id: "sample",
  name: localized,
  version: "1.0.0",
  description: localized,
};
const desktop = { apiVersion: 1, script: "desktop.js" };
const web = { apiVersion: 1, style: "web.css" };
const page = { apiVersion: 1, entry: "ui/page.mjs", style: "page.css", title: localized };
const backend = { apiVersion: 1, entry: "backend.mjs" };
const widget = { apiVersion: 1, entry: "widget/index.mjs", style: "widget/style.css" };

it.each([
  ["data:image/png;base64,YQ==", true, true],
  ["data:image/svg+xml;base64,YQ==", false, false],
  ["file:///tmp/screenshot.png", false, false],
  [
    `data:image/png;base64,${"AAAA".repeat(Math.ceil(DESKTOP_EXTENSION_ICON_MAX_BYTES / 3) + 1)}`,
    false,
    true,
  ],
])("validates raster previews (case %#)", (url, iconValid, screenshotValid) => {
  const item = {
    state: "valid",
    id: header.id,
    activationId: "00000000-0000-4000-8000-000000000000",
    digest: "a".repeat(64),
    installedAt: "2026-01-01T00:00:00.000Z",
    enabled: false,
    manifest: { ...header, desktop },
  };
  expect(hostExtensionListItemSchema.safeParse({ ...item, iconDataUrl: url }).success).toBe(
    iconValid,
  );
  expect(
    hostExtensionListItemSchema.safeParse({ ...item, screenshotDataUrls: [url] }).success,
  ).toBe(screenshotValid);
});

it.each([
  [{ desktop }, ["desktop"], [false, false, true, false, false]],
  [{ web }, ["web"], [false, false, false, true, false]],
  [{ page }, ["desktop", "web"], [true, false, false, false, false]],
  [{ widget }, ["desktop", "web"], [false, true, false, false, false]],
  [{ widget, desktop }, ["desktop", "web"], [false, true, true, false, false]],
  [{ backend }, ["desktop", "web"], [false, false, false, false, true]],
  [{ desktop, backend }, ["desktop"], [false, false, true, false, true]],
  [{ page, widget, desktop, web, backend }, ["desktop", "web"], [true, true, true, true, true]],
] as const)(
  "derives the capabilities and targets for %j",
  (entries, targets, [hasPage, hasWidget, hasDesktop, hasWeb, hasBackend]) => {
    const manifest = hostExtensionManifestV2Schema.parse({ ...header, ...entries });
    expect(hostExtensionCapabilities(manifest)).toEqual({
      hasPage,
      hasWidget,
      hasDesktop,
      hasWeb,
      hasBackend,
    });
    expect(hostExtensionTargets(manifest)).toEqual(targets);
  },
);

it.each([
  {},
  { web: { apiVersion: 1 } },
  { page: { apiVersion: 1, style: "page.css" } },
  { page: { ...page, entry: "../x.mjs" } },
  { page: { ...page, entry: "./x.mjs" } },
  { web: { ...web, entry: "C:\\entry.mjs" } },
  { desktop: { ...desktop, script: "app.mjs" } },
  { page: { ...page, entry: "BACKEND.mjs" }, backend },
  { widget: { ...widget, entry: "BACKEND.mjs" }, backend },
  { widget: { ...widget, entry: "widget.js" } },
  { widget: { ...widget, style: "../app.css" } },
  { widget: { ...widget, apiVersion: 2 } },
  { widget: { ...widget, title: localized } },
  { backend: { ...backend, targets: ["web"] } },
  { id: "con", desktop },
])("rejects invalid v2 input %j", (fields) => {
  expect(parseHostExtensionManifest({ ...header, ...fields }).state).toBe("invalid");
});

it("parses explicit notification permissions and defaults to none", () => {
  const parsed = parseHostExtensionManifest({
    ...header,
    backend,
    permissions: [HOST_EXTENSION_NOTIFICATION_PERMISSION],
  });
  expect(parsed).toMatchObject({
    state: "valid",
    manifest: { permissions: [HOST_EXTENSION_NOTIFICATION_PERMISSION] },
  });
  if (parsed.state === "valid")
    expect(
      hostExtensionHasPermission(parsed.manifest, HOST_EXTENSION_NOTIFICATION_PERMISSION),
    ).toBe(true);
  const legacy = hostExtensionManifestV2Schema.parse({ ...header, backend });
  expect(legacy.permissions).toBeUndefined();
  expect(hostExtensionHasPermission(legacy, HOST_EXTENSION_NOTIFICATION_PERMISSION)).toBe(false);
  expect(
    parseHostExtensionManifest({
      ...header,
      backend,
      permissions: [HOST_EXTENSION_NOTIFICATION_PERMISSION, HOST_EXTENSION_NOTIFICATION_PERMISSION],
    }).state,
  ).toBe("invalid");
  expect(
    parseHostExtensionManifest({ ...header, backend, permissions: ["Bad Permission"] }).state,
  ).toBe("invalid");
});

it("validates widget catalog targets", () => {
  const entry = {
    id: header.id,
    name: localized,
    description: localized,
    version: header.version,
    author: "Sample Author",
    repository: "https://example.org/sample",
    sha256: "a".repeat(64),
    format: "codexhost",
    targets: ["desktop", "web"],
    apis: { widget: 1 },
    downloadUrl: "https://example.org/sample.zip",
  };
  expect(hostExtensionCatalogEntrySchema.parse(entry).apis).toEqual({ widget: 1 });
  expect(
    hostExtensionCatalogEntrySchema.safeParse({ ...entry, targets: ["desktop"] }).success,
  ).toBe(false);
});

it("normalizes an existing v1 Desktop manifest and reports future versions", () => {
  const result = parseHostExtensionManifest({
    manifestVersion: 1,
    desktopApi: 1,
    id: "legacy",
    name: "Legacy",
    version: "1",
    description: { en: "Legacy description" },
    desktop: { script: "desktop.js" },
  });
  expect(result).toMatchObject({
    state: "valid",
    manifest: {
      manifestVersion: 2,
      name: { en: "Legacy", "zh-CN": "Legacy" },
      desktop,
      description: { en: "Legacy description", "zh-CN": "Legacy description" },
    },
  });
  if (result.state !== "valid") throw new Error(result.error);
  expect(hostExtensionTargets(result.manifest)).toEqual(["desktop"]);
  expect(parseHostExtensionManifest({ ...header, manifestVersion: 3 }).state).toBe("incompatible");
});

it("registers the entire RPC namespace and its invalidation event on the client channel", () => {
  expect(HOST_EXTENSION_MANAGEMENT_METHODS).toHaveLength(17);
  expect(EXTENSION_LIKES_MAX_PER_EXTENSION).toBe(5);
  for (const method of HOST_EXTENSION_MANAGEMENT_METHODS) {
    expect(isHostExtensionManagementMethod(method)).toBe(true);
    expect(CLIENT_CHANNEL_METHODS).toContain(method);
    expect(hostExtensionsRpcSchemas[method]).toHaveProperty("params");
    expect(hostExtensionsRpcSchemas[method]).toHaveProperty("result");
  }
  expect(isHostExtensionManagementMethod("codexhost/extensions/unknown")).toBe(false);
  expect(
    CLIENT_CHANNEL_METHODS.some((method) => method.startsWith("codexhost/desktop/extensions/")),
  ).toBe(false);
  const event = {
    type: "extensions-changed",
    cursor: { epoch: "00000000-0000-4000-8000-000000000000", sequence: 1 },
    revision: 2,
  };
  expect(clientChannelEventSchema.parse(event)).toEqual(event);
  expect(clientChannelEventSchema.safeParse({ ...event, revision: -1 }).success).toBe(false);
});

it("validates install sources, asset refs, settings revisions, and backend JSON", () => {
  const install = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.install].params;
  for (const source of [
    { type: "catalog", id: "sample" },
    { type: "github", repository: "owner/repo", tag: "v1", asset: "sample.zip" },
    { type: "github", repository: "owner/repo", ref: "feature/test" },
    { type: "zip", base64: "AA==" },
    { type: "zip", localZipPath: "/uploads/sample.zip" },
    { type: "localDir", localDir: "C:\\plugins\\sample" },
  ])
    expect(install.safeParse({ source }).success).toBe(true);
  for (const source of [
    { type: "zip", base64: "AA==", localZipPath: "/uploads/sample.zip" },
    { type: "zip", base64: "%%%=" },
    { type: "github", repository: "owner/.." },
    { type: "localDir", localDir: "/plugins/../outside" },
  ])
    expect(install.safeParse({ source }).success).toBe(false);
  const asset = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.asset];
  const identity = {
    id: "sample",
    activationId: "00000000-0000-4000-8000-000000000000",
    digest: "a".repeat(64),
  };
  expect(asset.params.parse({ ...identity, path: "assets/a b.png" })).toMatchObject(identity);
  expect(hostExtensionAssetUrl({ ...identity, path: "assets/a b.png" })).toBe(
    `/api/extensions/assets/sample/${identity.activationId}/${identity.digest}/assets/a%20b.png`,
  );
  expect(() => hostExtensionAssetUrl({ ...identity, path: "../secret" })).toThrow();
  expect(asset.params.safeParse({ ...identity, digest: "broken", path: "page.mjs" }).success).toBe(
    false,
  );
  expect(
    asset.result.safeParse({ digest: identity.digest, base64: "AA==", mimeType: "image/png" })
      .success,
  ).toBe(true);
  expect(
    asset.result.safeParse({ digest: identity.digest, base64: "@@", mimeType: "image/png" })
      .success,
  ).toBe(false);
  expect(
    hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.settingsSet].params.safeParse({
      id: "sample",
      values: {},
    }).success,
  ).toBe(false);
  expect(
    hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.backendInvoke].result.safeParse({
      result: { ok: true },
    }).success,
  ).toBe(true);
  const like = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.like];
  expect(like.params.safeParse({ id: "sample" }).success).toBe(true);
  expect(like.params.safeParse({ id: "Invalid_ID" }).success).toBe(false);
  expect(like.params.safeParse({ id: "sample", extra: true }).success).toBe(false);
  expect(
    like.result.safeParse({
      id: "sample",
      likes: 12,
      myLikes: 3,
      maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
    }).success,
  ).toBe(true);
  expect(
    like.result.safeParse({
      id: "sample",
      likes: 12,
      myLikes: 5,
      maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
      limitReached: true,
    }).success,
  ).toBe(true);
  expect(
    like.result.safeParse({
      id: "sample",
      likes: 12,
      myLikes: 6,
      maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
    }).success,
  ).toBe(false);
  expect(HOST_EXTENSION_PAGE_API_VERSION).toBe(1);
  expect(Object.values(HOST_EXTENSION_PAGE_CSS_VARIABLES)).toHaveLength(8);
  expect(WEB_EXTENSION_REGIONS).toEqual([
    "app",
    "topbar",
    "sidebar",
    "conversation",
    "composer-dock",
  ]);
});

it("validates optional catalog featured and featuredOrder metadata", () => {
  const baseEntry = {
    id: "featured-sample",
    format: "codexhost" as const,
    name: { en: "Featured Sample", "zh-CN": "精选示例" },
    description: { en: "A sample extension.", "zh-CN": "一个示例插件。" },
    author: "codexhost",
    repository: "https://github.com/owner/repo",
    version: "1.0.0",
    sha256: "a".repeat(64),
    targets: ["desktop", "web"] as const,
    apis: { page: 1 },
    downloadUrl: "https://github.com/owner/repo/releases/download/v1.0.0/sample.zip",
  };
  expect(hostExtensionCatalogEntrySchema.parse(baseEntry)).toMatchObject({ id: "featured-sample" });
  expect(
    hostExtensionCatalogEntrySchema.parse({ ...baseEntry, featured: true, featuredOrder: 0 }),
  ).toMatchObject({ featured: true, featuredOrder: 0 });
  expect(
    hostExtensionCatalogEntrySchema.safeParse({ ...baseEntry, featured: true, featuredOrder: -1 })
      .success,
  ).toBe(false);
  expect(
    hostExtensionCatalogEntrySchema.safeParse({ ...baseEntry, featuredOrder: 1.5 }).success,
  ).toBe(false);
});

it("keeps list result schemas forward-compatible and distinguishes non-semver versions", () => {
  const parsed = hostExtensionsListResultSchema.parse({
    revision: 1,
    configuration: { revision: 1, enabled: [] },
    diagnostics: [],
    futureEnvelopeField: true,
    extensions: [
      {
        state: "valid",
        id: header.id,
        activationId: "00000000-0000-4000-8000-000000000000",
        digest: "a".repeat(64),
        installedAt: "2026-01-01T00:00:00.000Z",
        enabled: false,
        manifest: { ...header, desktop },
        futureItemField: "ignored",
      },
      {
        state: "invalid",
        id: "broken",
        enabled: false,
        error: "bad manifest",
        futureInvalidField: 123,
      },
    ],
  });
  expect(parsed.extensions).toHaveLength(2);
  expect(tryCompareExtensionVersions("1.0.0", "2.0.0")).toBe(-1);
  expect(tryCompareExtensionVersions("1.0.0", "nightly")).toBeNull();
  expect(tryCompareExtensionVersions("2026.01.01", "2026.02.01")).toBeNull();
});
