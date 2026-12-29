import { describe, expect, it } from "vitest";
import type { BrowserSearchEngine } from "../src/browser-settings.ts";
import { parseBrowserAddress } from "../src/client/browser/url.ts";

const bing = (query: string) => `https://www.bing.com/search?${new URLSearchParams({ q: query })}`;

describe("parseBrowserAddress", () => {
  it.each([
    ["百度", "https://www.bing.com/search?q=%E7%99%BE%E5%BA%A6"],
    ["how to use colab", "https://www.bing.com/search?q=how+to+use+colab"],
    ["baidu.com", "https://baidu.com/"],
    ["localhost:3000/app", "http://localhost:3000/app"],
    ["http://127.0.0.1:4400", "http://127.0.0.1:4400/"],
    ["http://localhost:4400", "http://localhost:4400/"],
    ["http://[::1]:4400", "http://[::1]:4400/"],
    ["192.168.1.8:8080", "http://192.168.1.8:8080/"],
    ["nas:5000", "http://nas:5000/"],
    // A trailing root dot does not change the host's class, and the URL keeps it.
    ["printer.local.:8080", "http://printer.local.:8080/"],
    // A backslash ends the host as "/" does, so "@docs" is part of the path.
    ["example.com\\@docs", "https://example.com/@docs"],
    ["http://example.com", "http://example.com/"],
  ])("opens %s as %s", (input, url) => {
    expect(parseBrowserAddress(input)).toMatchObject({ ok: true, target: { url } });
  });

  it.each([
    // The URL parser reads these numbers as IPv4 addresses; only a typed dotted quad is one.
    "404",
    "2026",
    "12306",
    "0x10",
    "1.2",
    // A phrase is a search even when a word holds "@" or ends with ":".
    "npm install @types/node",
    "react @latest",
    "Error: ENOENT",
    "site:github.com codex",
    // A leading "@" names no user.
    "@types/node",
  ])("searches for %s", (input) => {
    expect(parseBrowserAddress(input)).toMatchObject({ ok: true, target: { url: bing(input) } });
  });

  it.each([
    ["google", "https://www.google.com/search?q=colab"],
    ["baidu", "https://www.baidu.com/s?wd=colab"],
    ["duckduckgo", "https://duckduckgo.com/?q=colab"],
    ["unknown", bing("colab")],
  ])("searches with %s", (engine, url) => {
    expect(parseBrowserAddress("colab", engine as BrowserSearchEngine)).toMatchObject({
      ok: true,
      target: { url },
    });
  });

  it.each([
    { label: "an intranet credential", input: "user@intranet", reason: "credentials" },
    // Credentials are refused before any search, even when the port is invalid.
    { label: "a credential with a bad port", input: "user@localhost:99999", reason: "credentials" },
    { label: "a password", input: "123:secret@localhost:99999", reason: "credentials" },
    {
      label: "an underscored user",
      input: "user_name:secret@intranet:99999",
      reason: "credentials",
    },
    // The URL parser skips leading slashes and ends the userinfo at the last "@".
    {
      label: "a credential after slashes",
      input: "//user_name:secret@intranet:99999",
      reason: "credentials",
    },
    {
      label: "a credential after a backslash",
      input: "\\user_name:secret@intranet:99999",
      reason: "credentials",
    },
    {
      label: "a credential after an @",
      input: "@user:secret@intranet:99999",
      reason: "credentials",
    },
    // A phrase's host part ends at its first space; a scheme in front does not hide it.
    {
      label: "a credential before a space",
      input: "user:secret@example.com/path with space",
      reason: "credentials",
    },
    { label: "a user before a space", input: "user@intranet notes", reason: "credentials" },
    {
      label: "a credential after a scheme and before a space",
      input: "ftp://user:secret@example.com/a b",
      reason: "credentials",
    },
    { label: "a script phrase", input: "javascript: alert(1)", reason: "protocol" },
    { label: "a data phrase", input: "data: text/html,hi there", reason: "protocol" },
    { label: "a file phrase", input: "file:///etc/hosts copy", reason: "protocol" },
    { label: "an over-long search", input: "搜".repeat(2_000), reason: "invalid" },
  ])("refuses $label", ({ input, reason }) => {
    expect(parseBrowserAddress(input)).toEqual({ ok: false, reason });
  });
});
