import { describe, expect, it } from "vitest";
import {
  isSafeArtifactResolvedHref,
  sanitizeMarkdownUrl,
} from "../src/markdown/MarkdownAnchor.tsx";

const VALID_ID = "art_01JXYZ1234567890ABCDEFGHJK";

describe("MarkdownAnchor artifact link safety", () => {
  it("keeps bare codexhost:// URLs blocked by default allowlist", () => {
    expect(sanitizeMarkdownUrl(`codexhost://artifact/${VALID_ID}`)).toBe("");
    expect(sanitizeMarkdownUrl("javascript:alert(1)")).toBe("");
    expect(sanitizeMarkdownUrl("https://example.com/docs")).toBe("https://example.com/docs");
  });

  it("allows only valid resolved codexhost://artifact/<ulid> destinations", () => {
    expect(isSafeArtifactResolvedHref(`codexhost://artifact/${VALID_ID}`)).toBe(true);
    expect(isSafeArtifactResolvedHref(`codexhost://artifact/${VALID_ID}?v=2#intro`)).toBe(true);
    expect(isSafeArtifactResolvedHref("codexhost://artifact/invalid")).toBe(false);
    expect(isSafeArtifactResolvedHref("codexhost://other/123")).toBe(false);
    expect(isSafeArtifactResolvedHref("javascript:alert(1)")).toBe(false);
    expect(isSafeArtifactResolvedHref(undefined)).toBe(false);
  });
});
