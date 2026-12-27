import assert from "node:assert/strict";
import { it } from "node:test";
import { parseHttpProxyUrl } from "../src/remote-relay/proxy.ts";

it("parses http proxy URLs case-insensitively with trimming and fallback", () => {
  assert.equal(parseHttpProxyUrl({ HTTPS_PROXY: "http://proxy:8080" })?.href, "http://proxy:8080/");
  assert.equal(parseHttpProxyUrl({ HTTPS_PROXY: "HTTP://proxy:8080" })?.href, "http://proxy:8080/");
  assert.equal(
    parseHttpProxyUrl({ HTTPS_PROXY: "  http://proxy:8080  " })?.href,
    "http://proxy:8080/",
  );
  assert.equal(
    parseHttpProxyUrl({ HTTPS_PROXY: "   ", https_proxy: "http://fallback:8080" })?.href,
    "http://fallback:8080/",
  );
  assert.equal(
    parseHttpProxyUrl({ HTTPS_PROXY: "http://upper:8080", https_proxy: "http://lower:8080" })?.href,
    "http://upper:8080/",
  );
});

it("returns undefined for unsupported schemes and malformed http proxy URLs", () => {
  for (const value of [
    "",
    "   ",
    "https://proxy:8443",
    "socks5://proxy:1080",
    "http://",
    "http://[::1",
    "http://user:pass@",
    "http://bad host:8080",
  ]) {
    assert.equal(
      parseHttpProxyUrl({ HTTPS_PROXY: value }),
      undefined,
      `expected undefined for ${JSON.stringify(value)}`,
    );
  }
  assert.equal(parseHttpProxyUrl({}), undefined);
});
