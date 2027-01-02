import { describe, expect, it } from "vitest";

import { redactDiagnosticSecrets, redactMultilineSecrets } from "../src/diagnostic-redaction.js";
import { filterAmbientNodeWarnings, sanitizeDiagnosticTail } from "../src/diagnostics.js";

describe("diagnostic output", () => {
  it("preserves OAuth IDs and JSON delimiters while masking prefixed assignments", () => {
    const line = JSON.stringify([
      "oauth:anthropic",
      "oauth=sentinel-oauth",
      "auth=sentinel-auth",
      "PROVIDER_API_KEY=sentinel-key",
    ]);
    expect(JSON.parse(sanitizeDiagnosticTail(line))).toEqual([
      "oauth:anthropic",
      "oauth=[redacted]",
      "auth=[redacted]",
      "PROVIDER_API_KEY=[redacted]",
    ]);
  });

  it.each([sanitizeDiagnosticTail, redactDiagnosticSecrets, redactMultilineSecrets])(
    "keeps JSON valid when masking camelCase and brace-containing credentials (%#)",
    (redact) => {
      const line = JSON.stringify({
        methodId: "oauth:anthropic",
        proxyPassword: 'sentinel "} value',
        chain: [
          "providerApiKey=sentinel-key",
          "proxyAuth=sentinel-proxy",
          "basicAuth=sentinel-basic",
          "proxyPassword=sentinel-password",
          "accessToken=sentinel-access",
          "token=abc}def",
        ],
      });
      expect(JSON.parse(redact(line))).toEqual({
        methodId: "oauth:anthropic",
        proxyPassword: "[redacted]",
        chain: [
          "providerApiKey=[redacted]",
          "proxyAuth=[redacted]",
          "basicAuth=[redacted]",
          "proxyPassword=[redacted]",
          "accessToken=[redacted]",
          "token=[redacted]",
        ],
      });
      expect(redact("token=abc}def next")).toBe("token=[redacted] next");
      const quoted = JSON.stringify([
        'api_key="sentinel one"',
        String.raw`providerApiKey="sentinel \" two"`,
      ]);
      expect(JSON.parse(redact(redact(quoted)))).toEqual([
        'api_key="[redacted]"',
        'providerApiKey="[redacted]"',
      ]);
    },
  );

  it("redacts credentials and keeps only the tail", () => {
    const output = sanitizeDiagnosticTail(
      `${"x".repeat(8_100)}\nAPI_KEY=secret-value Authorization: Bearer token-value`,
    );

    expect(output.length).toBeLessThanOrEqual(8_000);
    expect(output).toContain("API_KEY=[redacted]");
    expect(output).toContain("Authorization: [redacted]");
    expect(output).not.toContain("secret-value");
    expect(output).not.toContain("token-value");
  });
});

describe("ambient Node warning filtering", () => {
  const UNDICI_EHPA_WARNING = [
    "(node:34177) [UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental, expect them to change at any time.",
    "(Use `node --trace-warnings ...` to show where the warning was created)",
  ].join("\n");

  it("drops UNDICI-EHPA warnings and their trace-warnings hint", () => {
    const filtered = filterAmbientNodeWarnings(`${UNDICI_EHPA_WARNING}\n`);
    expect(filtered).toBe("");
  });

  it("keeps substantive stderr when warnings are interleaved", () => {
    const filtered = filterAmbientNodeWarnings(
      `${UNDICI_EHPA_WARNING}\nreal diagnostic failure\n(Use \`node --trace-warnings ...\` to show where the warning was created)\n`,
    );
    expect(filtered).toBe("real diagnostic failure\n");
  });

  it("does not touch output that merely mentions node", () => {
    const filtered = filterAmbientNodeWarnings(
      "error: cannot find module ./node-helper\n(node-inspector) attached\n",
    );
    expect(filtered).toBe("error: cannot find module ./node-helper\n(node-inspector) attached\n");
  });
});
