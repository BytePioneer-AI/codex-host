import { readFileSync } from "node:fs";
import z from "@deepseek-ai/schemastery";
import { describe, expect, it } from "vitest";
import {
  BROWSER_SETTINGS_NAMESPACE,
  BrowserSettingsFields,
  DEFAULT_BROWSER_ADDRESS_OPENING,
  DEFAULT_BROWSER_SEARCH_ENGINE,
  DEFAULT_BROWSER_VIEWPORT,
} from "../src/browser-settings.ts";

interface SchemaNode {
  readonly dict?: Record<string, number>;
  readonly list?: readonly number[];
  readonly [field: string]: unknown;
}

interface SerializedSchema {
  readonly uid: number;
  readonly refs: Record<string, SchemaNode>;
}

/** Inline every reference so two serializations compare by shape, not by uid numbering. */
function expand(schema: SerializedSchema, uid = schema.uid): unknown {
  const node = schema.refs[String(uid)];
  if (node === undefined) throw new Error(`missing schema ref ${String(uid)}`);
  return {
    ...node,
    ...(node.dict === undefined
      ? {}
      : {
          dict: Object.fromEntries(
            Object.entries(node.dict).map(([key, ref]) => [key, expand(schema, ref)]),
          ),
        }),
    ...(node.list === undefined ? {} : { list: node.list.map((ref) => expand(schema, ref)) }),
    ...(typeof node.inner === "number" ? { inner: expand(schema, node.inner) } : {}),
  };
}

describe("sidebar browser settings", () => {
  it("matches the namespace the Web server describes", () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL(
          "../../../../../../packages/web-server/fixtures/settings-namespaces.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as Array<{ ns: string; schema: SerializedSchema; base: unknown }>;
    const entry = fixture.find((namespace) => namespace.ns === BROWSER_SETTINGS_NAMESPACE);
    const client = z.object(BrowserSettingsFields).default({}) as unknown as {
      toJSON(): SerializedSchema;
    };

    expect(entry).toBeDefined();
    expect(expand(entry!.schema)).toEqual(expand(client.toJSON()));
    expect(entry!.base).toEqual({
      searchEngine: DEFAULT_BROWSER_SEARCH_ENGINE,
      addressOpening: DEFAULT_BROWSER_ADDRESS_OPENING,
      defaultViewport: DEFAULT_BROWSER_VIEWPORT,
      customViewports: [],
    });
  });

  it("fills new viewport fields when reading older settings documents", () => {
    const schema = z.object(BrowserSettingsFields).default({});
    expect(schema({ searchEngine: "google", addressOpening: "new-tab" })).toEqual({
      searchEngine: "google",
      addressOpening: "new-tab",
      defaultViewport: DEFAULT_BROWSER_VIEWPORT,
      customViewports: [],
    });
    expect(
      schema({
        defaultViewport: "custom:custom-1",
        customViewports: [{ id: "custom-1", name: "Laptop", width: 1440, height: 900 }],
      }),
    ).toMatchObject({
      defaultViewport: "custom:custom-1",
      customViewports: [{ id: "custom-1", name: "Laptop", width: 1440, height: 900 }],
    });
    // Legacy oversized or malformed templates must not reject the rest of the settings section.
    expect(
      schema({
        searchEngine: "google",
        customViewports: [
          { id: "legacy", name: "Old", width: 5120, height: 1440 },
          { id: 7, width: "bad" },
        ],
      }),
    ).toMatchObject({
      searchEngine: "google",
      defaultViewport: DEFAULT_BROWSER_VIEWPORT,
      customViewports: [
        { id: "legacy", name: "Old", width: 5120, height: 1440 },
        { id: 7, width: "bad" },
      ],
    });
  });
});
