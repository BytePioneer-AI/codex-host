import { expect, it } from "vitest";
import {
  describeAuthError,
  SanitizedAuthError,
  sanitizeAuthErrorText,
} from "../src/auth-errors.js";

it.each([
  ["UND_ERR_RESPONSE", "Failed to fetch account: HTTP 401"],
  ["UND_ERR_INVALID_ARG", "fetch failed"],
  ["UND_ERR_ABORTED", "fetch failed"],
  ["ABORT_ERR", "Failed to fetch: request cancelled"],
  ["", "Failed to fetch account: HTTP 403"],
  ["", "Failed to fetch: validation error"],
  ["UND_ERR_INVALID_RETURN_VALUE", "fetch failed"],
  ["ERR_CANCELED", "network error"],
])("omits proxy hints for %s %s", (code, message) => {
  const text = sanitizeAuthErrorText({ message, cause: { code } });
  expect(text).toContain(message);
  expect(text).not.toContain("Network Proxy");
});

it.each(["UND_ERR_RESPONSE", "UND_ERR_INVALID_ARG", "UND_ERR_ABORTED"])(
  "does not classify %s alone as a transport failure",
  (code) => {
    expect(sanitizeAuthErrorText({ code })).toBe(`code=${code}`);
  },
);

it.each([
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_PROXY_CONNECTION_FAILED",
])("keeps the proxy hint for %s", (code) => {
  expect(sanitizeAuthErrorText({ code })).toContain("Network Proxy");
});

it("preserves prose and tiny substrings while redacting paths with or without a scheme", () => {
  expect(sanitizeAuthErrorText("Ready? #1", { extraSecrets: ["e", " ad "] })).toBe("Ready? #1");
  expect(sanitizeAuthErrorText("failed at /path?x=sentinel#fragment")).not.toContain("sentinel");
  expect(sanitizeAuthErrorText("Ready? ?code=sentinel-one &key=sentinel-two")).toBe(
    "Ready? ?code=[redacted] &key=[redacted]",
  );
});

it("redacts path segments in hostname + path and absolute targets", () => {
  const hostname = "login.example";
  const path = "/session/sentinel-a/token/sentinel-b?x=sentinel-c#sentinel-d";
  for (const source of [{ hostname, path }, { url: `https://${hostname}${path}` }]) {
    const details = describeAuthError({ message: "failed", ...source });
    expect(details.target).toContain("login.example/session/[redacted]/token/[redacted]");
    expect(JSON.stringify(details)).not.toContain("sentinel");
  }
});

it.each(["providerApiKey", "accessToken", "verifier"])(
  "preserves escaped %s quotes in a JSON error message",
  (key) => {
    const raw = JSON.stringify({ error: `${key}="SYNTHETIC_SECRET"` });
    const result = describeAuthError(new Error(raw));
    expect(JSON.stringify(result)).not.toContain("SYNTHETIC_SECRET");
    expect(JSON.parse(result.message)).toEqual({ error: `${key}="[redacted]"` });
    expect(result.chain).toEqual([result.message]);
  },
);

it("redacts nested cookie fields and serialized headers with arbitrary cookie names", () => {
  const result = describeAuthError(
    new AggregateError(
      [
        new Error('{"headers":[["cookie", "sid=sentinel-tuple; b=sentinel-other"]]}'),
        new Error('{"Cookie":"a=sentinel-json","extra":"ok"}'),
        new Error("cookie: custom=sentinel-header"),
        new Error(JSON.stringify({ headers: { cookie: "sid=sentinel-fallback" } })),
        new Error(
          JSON.stringify({ "set-cookie": ["sid=sentinel-one]", "b=sentinel-two"] }, null, 2),
        ),
        new Error(JSON.stringify({ Cookie: ["sid=sentinel-three"] }, null, 2)),
      ],
      "request failed",
    ),
  );
  expect(JSON.stringify(result)).not.toContain("sentinel");
});

it.each([
  { status: 403 },
  { code: "UND_ERR_RESPONSE" },
  { code: "UND_ERR_INVALID_ARG" },
  { code: "UND_ERR_ABORTED" },
])("honors forwarded rejection evidence %j even after truncating the wrapper", (cause) => {
  const failure = new SanitizedAuthError(new Error("fetch failed " + "x".repeat(5000), { cause }));
  expect(failure.message).not.toContain("Network Proxy");
  expect(failure.message).not.toMatch(/HTTP 403|UND_ERR/u);
  expect(sanitizeAuthErrorText(failure)).not.toContain("Network Proxy");
  const wrapped = new SanitizedAuthError(new Error("fetch failed", { cause: failure }));
  expect(wrapped.message).not.toContain("Network Proxy");
  expect(sanitizeAuthErrorText(wrapped)).not.toContain("Network Proxy");
});

it("recognizes a network failure present only in the forwarded chain", () => {
  const result = describeAuthError({
    message: "Verification failed",
    authDiagnostic: { chain: ["connect ETIMEDOUT"] },
  });
  expect(result.message).toContain("Network Proxy");
});

it("keeps proxy guidance across hops for a native request deadline", async () => {
  const signal = AbortSignal.timeout(1);
  await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
  const failure = new SanitizedAuthError(signal.reason);
  expect(failure.message).toContain("Network Proxy");
  expect(sanitizeAuthErrorText(failure)).toBe(failure.message);
  expect(sanitizeAuthErrorText(signal.reason.message)).toContain("Network Proxy");
});

it.each([
  { statusCode: 401 },
  { status: 403 },
  { name: "AbortError" },
  { name: "ValidationError" },
])("respects explicit rejection metadata %j", (cause) => {
  const message = sanitizeAuthErrorText(new Error("fetch failed", { cause }));
  expect(message).not.toContain("Network Proxy");
  expect(sanitizeAuthErrorText(message)).toBe(message);
});
