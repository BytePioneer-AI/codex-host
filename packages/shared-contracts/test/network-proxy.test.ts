import { describe, expect, it } from "vitest";

import { networkProxySetParamsSchema, networkProxySettingsSchema } from "../src/network-proxy.js";

const parse = (proxyUrl: string | null, bypassList: string[] = []) =>
  networkProxySetParamsSchema.safeParse({ proxyUrl, bypassList });

describe("network proxy settings", () => {
  it.each([
    ["http://127.0.0.1:7890", "http://127.0.0.1:7890"],
    [" HTTP://Proxy.Example:8080/ ", "http://proxy.example:8080"],
    ["https://[::1]:8443", "https://[::1]:8443"],
    ["http://proxy.example:80", "http://proxy.example:80"],
    ["https://proxy.example", "https://proxy.example:443"],
  ])("normalizes %s", (input, proxyUrl) => {
    expect(parse(input).data).toEqual({ proxyUrl, bypassList: [] });
  });

  it.each([
    "127.0.0.1:7890",
    "socks5://127.0.0.1:1080",
    "http://user:secret@127.0.0.1:7890",
    "http://127.0.0.1:0",
    "http://127.0.0.1:70000",
    "http://127.0.0.1:7890/path",
    "http://127.0.0.1:7890?x=1",
    "",
  ])("rejects %j as a proxy address", (input) => {
    expect(parse(input).success).toBe(false);
  });

  it("accepts host, wildcard, port and CIDR bypass entries but nothing that splits a list", () => {
    const entries = [
      "localhost",
      "*.corp.example",
      ".internal",
      "a.example:8443",
      "10.0.0.0/8",
      "::1",
    ];
    expect(parse(null, entries).data).toEqual({ proxyUrl: null, bypassList: entries });
    for (const entry of ["", "a,b", "a b", "a\nb", "http://a.example"]) {
      expect(parse(null, [entry]).success, entry).toBe(false);
    }
  });

  it("keeps effective proxy fields optional for backward compatibility", () => {
    const legacy = {
      proxyUrl: null,
      bypassList: [],
      appliedProxyUrl: null,
      appliedBypassList: [],
    };
    expect(networkProxySettingsSchema.parse(legacy)).toEqual(legacy);

    for (const source of ["app", "env", "system", "direct"] as const) {
      const value = {
        ...legacy,
        effectiveProxySource: source,
        effectiveProxyUrl: source === "direct" ? null : "http://127.0.0.1:7890",
      };
      expect(networkProxySettingsSchema.parse(value)).toEqual(value);
    }
  });
});
