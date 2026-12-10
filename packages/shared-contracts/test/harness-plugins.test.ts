import { describe, expect, it } from "vitest";

import {
  HARNESS_PLUGIN_ROUTE_PREFIX,
  decodeHarnessPluginRoute,
  encodeHarnessPluginRoute,
  harnessPluginConfigurationSchema,
  harnessPluginDescriptorSchema,
  harnessPluginIdSchema,
  harnessPluginListResultSchema,
  harnessPluginManifestSchema,
  harnessPluginRouteSchema,
  installedHarnessPluginIdSchema,
  isHarnessPluginInScope,
} from "../src/index.js";

const manifest = {
  manifestVersion: 1,
  id: "sample-agent",
  name: "Sample Agent",
  version: "1.0.0",
  adapterApiVersion: 1,
  entry: "dist/plugin.js",
};

describe("Harness plugin public contracts", () => {
  it("accepts an arbitrary portable external identity and a future API version as data", () => {
    expect(harnessPluginManifestSchema.parse({ ...manifest, adapterApiVersion: 2 }).id).toBe(
      "sample-agent",
    );
  });

  it("accepts Codex installation without granting an external Harness identity or route", () => {
    expect(installedHarnessPluginIdSchema.parse("codex")).toBe("codex");
    expect(harnessPluginManifestSchema.parse({ ...manifest, id: "codex" }).id).toBe("codex");
    expect(
      harnessPluginConfigurationSchema.parse({ version: 1, enabled: ["codex", "codex-usage"] })
        .enabled,
    ).toEqual(["codex", "codex-usage"]);
    const descriptor = harnessPluginDescriptorSchema.parse({
      id: "codex",
      name: "Codex",
      version: "1.0.0",
    });
    expect(harnessPluginListResultSchema.safeParse({ plugins: [descriptor] }).success).toBe(false);
    expect(harnessPluginIdSchema.safeParse("codex").success).toBe(false);
    expect(harnessPluginRouteSchema.safeParse({ harnessId: "codex" }).success).toBe(false);
  });

  it("keeps the official Codex identity outside the external runtime scope", () => {
    for (const id of ["codex-usage", "sample-agent"])
      expect(isHarnessPluginInScope(id, "external")).toBe(true);
    expect(isHarnessPluginInScope("codex", "external")).toBe(false);
  });

  it.each(["../agent", "UPPER", "", "a/b", "a..b"])("rejects identity %j", (id) => {
    expect(harnessPluginManifestSchema.safeParse({ ...manifest, id }).success).toBe(false);
  });

  it.each([
    "../plugin.js",
    "/plugin.js",
    "C:\\plugin.js",
    "dist/../../plugin.js",
    "file:plugin.js",
    "a//b.js",
    "a.js#fragment",
    "a.js?query",
  ])("rejects resource %j", (entry) => {
    expect(harnessPluginManifestSchema.safeParse({ ...manifest, entry }).success).toBe(false);
  });

  it.each([
    "javascript:alert(1)",
    "file:///private/file",
    "http://example.com",
    "https://user:secret@example.com",
  ])("rejects documentation link %j", (documentation) => {
    expect(
      harnessPluginManifestSchema.safeParse({ ...manifest, links: { documentation } }).success,
    ).toBe(false);
  });

  it("validates plugin-owned localized presentation as display-only data", () => {
    const presentation = {
      ...manifest,
      links: { website: "https://example.com", installation: "https://example.com/install" },
      notice: { en: "Requires native protocol validation", "zh-CN": "需校验原生协议" },
      installation: {
        commands: [{ terminal: "Terminal", command: "native-installer" }],
        before: { en: "Install prerequisites" },
      },
    };
    expect(harnessPluginManifestSchema.parse(presentation)).toEqual(presentation);
    expect(
      harnessPluginManifestSchema.safeParse({
        ...presentation,
        notice: { "zh-CN": "缺少回退文本" },
      }).success,
    ).toBe(false);
    expect(
      harnessPluginManifestSchema.safeParse({
        ...presentation,
        installation: { ...presentation.installation, execute: true },
      }).success,
    ).toBe(false);
    expect(
      harnessPluginManifestSchema.safeParse({
        ...presentation,
        installation: {
          commands: [],
          downloads: [{ label: "installer", url: "javascript:alert(1)" }],
        },
      }).success,
    ).toBe(false);
  });

  it("accepts bounded icon presentation without allowing arbitrary CSS", () => {
    const iconStyle = {
      vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0h4v4z" }] },
      background: "#d8d8e8",
      borderRadius: 22.37,
      paddingRatio: 0.0625,
    };
    expect(harnessPluginManifestSchema.parse({ ...manifest, iconStyle }).iconStyle).toEqual(
      iconStyle,
    );
    for (const invalid of [
      { background: "url(https://example.com/image)" },
      { borderRadius: 51 },
      { paddingRatio: -1 },
      { paddingRatio: 1 },
      { css: "position:fixed" },
      {
        vector: { viewBox: "0 0 24 24", color: "url(https://example.com)", paths: [{ d: "M0 0" }] },
      },
      { vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "<script/>" }] } },
      {
        vector: {
          viewBox: "0 0 24 24",
          color: "currentColor",
          paths: [{ d: "M0 0", onclick: "run()" }],
        },
      },
    ]) {
      expect(
        harnessPluginManifestSchema.safeParse({ ...manifest, iconStyle: invalid }).success,
      ).toBe(false);
    }
  });

  it("rejects duplicate enablement and backend data in the public manifest", () => {
    expect(
      harnessPluginConfigurationSchema.safeParse({
        version: 1,
        enabled: ["sample-agent", "sample-agent"],
      }).success,
    ).toBe(false);
    expect(harnessPluginManifestSchema.safeParse({ ...manifest, apiKey: "secret" }).success).toBe(
      false,
    );
  });
});

describe("versioned browser-safe Harness route", () => {
  it("round trips identity and every configuration field without any Harness-specific codec", () => {
    const route = harnessPluginRouteSchema.parse({
      harnessId: "unknown.plugin",
      model: { id: "opaque-model_1" },
      thinkingOptionId: "high",
      permissionModeId: "ask-first",
      roleSlug: "reviewer",
    });
    expect(decodeHarnessPluginRoute(encodeHarnessPluginRoute(route))).toEqual(route);
    const minimal = harnessPluginRouteSchema.parse({ harnessId: "unknown.plugin" });
    expect(decodeHarnessPluginRoute(encodeHarnessPluginRoute(minimal))).toEqual(minimal);
    const codexRole = harnessPluginRouteSchema.parse({
      harnessId: "codex",
      model: { id: "gpt-5.4" },
      roleSlug: "reviewer",
    });
    expect(decodeHarnessPluginRoute(encodeHarnessPluginRoute(codexRole))).toEqual(codexRole);
    const codexRoleMinimal = harnessPluginRouteSchema.parse({
      harnessId: "codex",
      roleSlug: "reviewer",
    });
    expect(decodeHarnessPluginRoute(encodeHarnessPluginRoute(codexRoleMinimal))).toEqual(
      codexRoleMinimal,
    );
    expect(
      harnessPluginRouteSchema.safeParse({ harnessId: "codex", model: { id: "gpt-5.4" } }).success,
    ).toBe(false);
    // Canonical schema order places `roleSlug` before `prewarm`.
    const withPrewarm = harnessPluginRouteSchema.parse({
      harnessId: "unknown.plugin",
      roleSlug: "reviewer",
      prewarm: true,
    });
    const encoded = encodeHarnessPluginRoute(withPrewarm);
    const decodedJson = Buffer.from(
      encoded.slice(HARNESS_PLUGIN_ROUTE_PREFIX.length),
      "hex",
    ).toString("utf8");
    expect(decodedJson).toBe('{"harnessId":"unknown.plugin","roleSlug":"reviewer","prewarm":true}');
  });

  it.each([undefined, null, 1, "gpt-5", "codexhost/pi-native"])(
    "leaves other protocols untouched (%j)",
    (value) => {
      expect(decodeHarnessPluginRoute(value)).toBeNull();
    },
  );

  it.each(["", "xx", "7", "7B7D", "00", "7b7d", "00".repeat(4096)])(
    "rejects malformed owned route case %#",
    (payload) => {
      expect(() => decodeHarnessPluginRoute(HARNESS_PLUGIN_ROUTE_PREFIX + payload)).toThrow(
        "Invalid Harness plugin route",
      );
    },
  );

  it("rejects reordered, extra, or noncanonical JSON instead of passing it to Codex", () => {
    for (const json of [
      '{ "harnessId": "sample-agent" }',
      '{"harnessId":"sample-agent","extra":true}',
      '{"harnessId":"codex"}',
      '{"harnessId":"sample-agent","harnessId":"other-agent"}',
    ]) {
      const payload = [...json]
        .map((char) => char.charCodeAt(0).toString(16).padStart(2, "0"))
        .join("");
      expect(() => decodeHarnessPluginRoute(HARNESS_PLUGIN_ROUTE_PREFIX + payload)).toThrow(
        "Invalid Harness plugin route",
      );
    }
  });
});
