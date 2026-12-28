import { describe, expect, it } from "vitest";

import { formatUpdateError, sanitizeUpdateErrorText } from "../src/index.js";

describe("formatUpdateError", () => {
  it("preserves plain error messages without extra decoration", () => {
    expect(formatUpdateError(new Error("GitHub download failed"))).toBe("GitHub download failed");
    expect(
      formatUpdateError(
        Object.assign(new Error("The selected update is no longer the current GitHub Release"), {
          code: "stale",
        }),
      ),
    ).toBe("The selected update is no longer the current GitHub Release");
  });

  it("expands TLS and socket causes attached to fetch failed", () => {
    const tlsError = new TypeError("fetch failed", {
      cause: Object.assign(new Error("unable to verify the first certificate"), {
        code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      }),
    });
    expect(formatUpdateError(tlsError)).toBe(
      "fetch failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE: unable to verify the first certificate)",
    );

    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7890"), {
        code: "ECONNREFUSED",
      }),
    });
    expect(formatUpdateError(refused)).toBe("fetch failed (connect ECONNREFUSED 127.0.0.1:7890)");
  });

  it("expands AggregateError causes and deduplicates identical entries", () => {
    const dualStack = new TypeError("fetch failed", {
      cause: Object.assign(
        new AggregateError(
          [
            Object.assign(new Error("connect ECONNREFUSED ::1:7890"), { code: "ECONNREFUSED" }),
            Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7890"), {
              code: "ECONNREFUSED",
            }),
            Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7890"), {
              code: "ECONNREFUSED",
            }),
          ],
          "",
        ),
        { code: "ECONNREFUSED" },
      ),
    });
    expect(formatUpdateError(dualStack)).toBe(
      "fetch failed (connect ECONNREFUSED ::1:7890; connect ECONNREFUSED 127.0.0.1:7890)",
    );
  });

  it("handles nested causes, skips repeated messages, and guards against cycles and excessive depth", () => {
    const nested = new TypeError("fetch failed", {
      cause: new TypeError("fetch failed", {
        cause: new Error("proxy tunnel error", {
          cause: Object.assign(new Error("self-signed certificate in certificate chain"), {
            code: "SELF_SIGNED_CERT_IN_CHAIN",
          }),
        }),
      }),
    });
    expect(formatUpdateError(nested)).toBe(
      "fetch failed (proxy tunnel error: SELF_SIGNED_CERT_IN_CHAIN: self-signed certificate in certificate chain)",
    );

    const cyclicA = new Error("outer");
    const cyclicB = new Error("inner", { cause: cyclicA });
    (cyclicA as Error & { cause?: unknown }).cause = cyclicB;
    expect(formatUpdateError(cyclicA)).toBe("outer (inner)");

    const deep = new Error("l0", {
      cause: new Error("l1", {
        cause: new Error("l2", {
          cause: new Error("l3", {
            cause: new Error("l4", {
              cause: new Error("l5-beyond-cap"),
            }),
          }),
        }),
      }),
    });
    const formattedDeep = formatUpdateError(deep);
    expect(formattedDeep).toContain("l4");
    expect(formattedDeep).not.toContain("l5-beyond-cap");
  });

  it("strips URL userinfo credentials without corrupting scoped packages or addresses", () => {
    const proxyError = new TypeError("fetch failed", {
      cause: Object.assign(
        new Error(
          "Proxy CONNECT failed via http://alice:s3cr3t@proxy.corp.local:8080 and https://u:p@ss@backup.corp:8443/path",
        ),
        { code: "ETIMEDOUT" },
      ),
    });
    const formatted = formatUpdateError(proxyError);
    expect(formatted).not.toContain("alice");
    expect(formatted).not.toContain("s3cr3t");
    expect(formatted).not.toContain("p@ss");
    expect(formatted).toContain("http://proxy.corp.local:8080");
    expect(formatted).toContain("https://backup.corp:8443/path");

    expect(sanitizeUpdateErrorText("http://alice:pa(s)s'word@proxy.corp:8080/connect")).toBe(
      "http://proxy.corp:8080/connect",
    );
    expect(
      sanitizeUpdateErrorText(
        "Request to https://example.com/path?contact=ops@example.com#section@1 failed",
      ),
    ).toBe("Request to https://example.com/path?contact=ops@example.com#section@1 failed");
    expect(
      sanitizeUpdateErrorText("npm error code E404 @codexhost/cli (contact ops@example.com)"),
    ).toBe("npm error code E404 @codexhost/cli (contact ops@example.com)");
  });

  it("bounds output length cleanly and honors fallback", () => {
    const longError = new TypeError("fetch failed", {
      cause: new Error("x".repeat(800)),
    });
    const formatted = formatUpdateError(longError);
    expect(formatted.length).toBeLessThanOrEqual(500);
    expect(formatted.endsWith("...")).toBe(true);
    expect(formatUpdateError(new Error(""), { fallback: "Update operation failed" })).toBe(
      "Update operation failed",
    );
  });
});
