import { describe, expect, it } from "vitest";
import { formatHostDiagnostic } from "../src/host-diagnostic.js";

function traceLine(length: number): string {
  const prefix = "[thread/list] ";
  const render = (padding: number) =>
    `${prefix}${JSON.stringify({ method: "thread/list", items: 1, padding: "x".repeat(padding) })}`;
  return render(length - render(0).length);
}

describe("Host diagnostic formatting", () => {
  it("expands nested errors, causes, and native Harness failure metadata", () => {
    const claude = Object.assign(
      new Error("Claude Code failed", { cause: new Error("spawn failed") }),
      {
        phase: "shutdown",
        exitCode: 1,
        signal: "SIGTERM",
        killed: false,
        stderr: Buffer.from("native stderr"),
      },
    );
    const codeBuddy = Object.assign(new Error("CodeBuddy failed"), {
      stage: "initialize",
      code: "nativeFailure",
    });
    const kimi = Object.assign(new Error("Kimi failed"), {
      kind: "processExited",
      diagnostic: "ACP connection closed",
    });
    const error = new AggregateError(
      [claude, new AggregateError([codeBuddy, kimi], "ACP shutdown failed")],
      "Session close failed",
      { cause: new Error("cleanup failed") },
    );

    expect(formatHostDiagnostic(error, "External Session release").split(" | ")).toEqual([
      "External Session release: Session close failed",
      "cause: cleanup failed",
      "errors[0]: Claude Code failed",
      "phase=shutdown",
      "exitCode=1",
      "signal=SIGTERM",
      "killed=false",
      "stderr=native stderr",
      "cause: spawn failed",
      "errors[1]: ACP shutdown failed",
      "errors[0]: CodeBuddy failed",
      "stage=initialize",
      "code=nativeFailure",
      "errors[1]: Kimi failed",
      "kind=processExited",
      "diagnostic=ACP connection closed",
    ]);
  });

  it("reports cycles and stops expanding causes beyond depth five", () => {
    const cycle = new Error("cycle");
    cycle.cause = cycle;
    const deep = [5, 4, 3, 2, 1].reduce(
      (cause, depth) => new Error(`depth ${depth}`, { cause }),
      new Error("depth 6"),
    );
    const line = formatHostDiagnostic(new AggregateError([cycle, cycle], "outer", { cause: deep }));
    expect(line).toContain("cause: depth 5 | cause: [depth limit]");
    expect(line).toContain(
      "errors[0]: cycle | cause: [already reported] | errors[1]: [already reported]",
    );
    expect(line).not.toContain("depth 6");
  });

  it("flattens control characters and caps fields at 400 characters", () => {
    const error = Object.assign(new Error("before\r\n\t\x1b[31mred\x1b[0m\x00after\u2028now"), {
      stderr: "x".repeat(401),
    });
    expect(formatHostDiagnostic(error)).toBe(`before red after now | stderr=${"x".repeat(399)}…`);
  });

  it("caps the diagnostic body at 4096 characters", () => {
    const errors = Array.from({ length: 12 }, () => new Error("x".repeat(400)));
    const line = formatHostDiagnostic(new AggregateError(errors, "outer"));
    expect(line).toHaveLength(4096);
    expect(line.startsWith("outer | errors[0]: ")).toBe(true);
    expect(line.endsWith("…")).toBe(true);
    expect(line).not.toContain("errors[11]");
  });

  const trace = traceLine(600);
  it.each([
    {
      name: "keeps a 600-character top-level trace JSON intact",
      diagnostic: trace,
      expected: trace,
    },
    {
      name: "keeps the 400-character budget for structured error fields",
      diagnostic: Object.assign(new Error("close failed"), { diagnostic: "x".repeat(600) }),
      expected: `close failed | diagnostic=${"x".repeat(399)}…`,
    },
  ])("$name", ({ diagnostic, expected }) => {
    expect(formatHostDiagnostic(diagnostic)).toBe(expected);
  });

  it.each([
    { bytes: 408, position: 2 },
    { bytes: 408, position: 7 },
    { bytes: 408, position: 8 },
    { bytes: 65536, position: 8 },
    { bytes: 65536, position: 8, fill: "a-" },
  ])(
    "redacts $bytes-byte stderr before keeping its 400-character tail at credential position $position",
    ({ bytes, position, fill = "x" }) => {
      const credential = ["fixture", "value", "3482"].join("-");
      const prefixLength = bytes - 400 - position;
      const beforeKey =
        prefixLength > 0
          ? `${fill.repeat(Math.ceil((prefixLength - 1) / fill.length)).slice(0, prefixLength - 1)} `
          : "";
      const text = `${beforeKey}api_key=${credential} `;
      const stderr = Buffer.from(text + "y".repeat(bytes - text.length));
      expect(stderr).toHaveLength(bytes);
      const line = formatHostDiagnostic(Object.assign(new Error("close failed"), { stderr }));
      const expected = `${beforeKey}api_key=[redacted] ${"y".repeat(bytes - text.length)}`
        .slice(-400)
        .trimStart();
      expect(line).toBe(`close failed | stderr=${expected}`);
      expect(line).not.toContain(credential);
    },
  );

  it("omits stderr above 64 KiB", () => {
    const stderr = Buffer.alloc(65537, "x");
    expect(formatHostDiagnostic(Object.assign(new Error("close failed"), { stderr }))).toBe(
      "close failed | stderr=[diagnostic buffer exceeds 64 KiB]",
    );
  });

  it.each([
    [
      `https://synthetic-user:p,;)'"ass@example.invalid/path?mode=fast&view=full#cursor=last&bare`,
      "https://example.invalid/path?mode=[redacted]&view=[redacted]#cursor=[redacted]&[redacted]",
    ],
    ["https://example.invalid/path#/synthetic-route", "https://example.invalid/path#[redacted]"],
    ["(https://example.invalid);api_key=s", "(https://example.invalid);api_key=[redacted]"],
    ["(http://localhost:3000);api_key=s", "(http://localhost:3000);api_key=[redacted]"],
    [
      "(https://example.invalid/path);api_key=s",
      "(https://example.invalid/path);api_key=[redacted]",
    ],
    [
      "call('https://example.invalid?mode=fast',api_key='s')",
      "call('https://example.invalid?mode=[redacted]',api_key=[redacted])",
    ],
    [
      'call("https://example.invalid/path?mode=fast",api_key="s")',
      'call("https://example.invalid/path?mode=[redacted]",api_key=[redacted])',
    ],
    [
      "call('https://user:pa'ss@example.invalid/path?mode=fast#cursor=last')",
      "call('https://example.invalid/path?mode=[redacted]#cursor=[redacted]')",
    ],
    [
      'call("https://user:pa"ss@example.invalid/path?mode=fast#cursor=last")',
      'call("https://example.invalid/path?mode=[redacted]#cursor=[redacted]")',
    ],
    [
      "call('https://user:pa',ss@example.invalid/path?mode=fast#cursor=last')",
      "call('https://example.invalid/path?mode=[redacted]#cursor=[redacted]')",
    ],
    [
      "call('https://user:pa';ss@example.invalid/path?mode=fast#cursor=last')",
      "call('https://example.invalid/path?mode=[redacted]#cursor=[redacted]')",
    ],
    [
      "call('https://user:pa')ss@example.invalid/path?mode=fast#cursor=last')",
      "call('https://example.invalid/path?mode=[redacted]#cursor=[redacted]')",
    ],
    [
      "call('https://user:pa','ss@example.invalid/path?mode=fast#cursor=last')",
      "call('https://example.invalid/path?mode=[redacted]#cursor=[redacted]')",
    ],
    [
      "call('https://user:123','ss@example.invalid/path?mode=fast#cursor=last')",
      "call('https://example.invalid/path?mode=[redacted]#cursor=[redacted]')",
    ],
    [
      "call('https://user','ss@example.invalid/path?mode=fast#cursor=last')",
      "call('https://example.invalid/path?mode=[redacted]#cursor=[redacted]')",
    ],
    [
      "call('https://user:123':'ss@example.invalid/path?mode=fast#cursor=last')",
      "call('https://example.invalid/path?mode=[redacted]#cursor=[redacted]')",
    ],
    [
      "call('https://user:pa',secret='prefix@fixture-suffix-3482')",
      "call('https://[redacted]',secret=[redacted])",
    ],
    [
      "call('https://user:pa',secret='fixture-value')",
      "call('https://[redacted]',secret=[redacted])",
    ],
    [
      '{"url":"https://example.invalid","token":"prefix@fixture-suffix-3482"}',
      '{"url":"https://example.invalid","token":[redacted]}',
    ],
    [
      "call('https://example.invalid',secret='prefix@fixture-suffix-3482')",
      "call('https://example.invalid',secret=[redacted])",
    ],
    [
      "call('https://example.invalid'api_key='prefix@fixture-suffix-3482')",
      "call('https://example.invalid'api_key=[redacted])",
    ],
    [
      "call('https://user:pa'ss@example.invalid',token='prefix@fixture-suffix-3482')",
      "call('https://example.invalid',token=[redacted])",
    ],
    [
      "call('https://example.invalid', 'person@other.invalid')",
      "call('https://example.invalid', 'person@other.invalid')",
    ],
    ["Authorization: Bearer synthetic-bearer-value", "Authorization: [redacted]"],
    ["Authorization: Basic synthetic-basic-value", "Authorization: [redacted]"],
    ["Authorization: Token synthetic-token-value", "Authorization: [redacted]"],
    [
      'connect https://example.invalid;password="synthetic password with spaces"',
      "connect https://example.invalid;password=[redacted]",
    ],
    ['password="synthetic password with spaces"', "password=[redacted]"],
    [
      "connect https://user:fixture-prefix;token='fixture-suffix@example.invalid/path'",
      "connect https://example.invalid/path'",
    ],
    ["'https://example.invalid/path' and 'other'", "'https://example.invalid/path' and 'other'"],
    ["api_key=https://example.invalid/synthetic-secret?mode=fast", "api_key=[redacted]"],
  ])("redacts credentials and URL values in %s", (input, expected) => {
    expect(formatHostDiagnostic(new Error(input))).toBe(expected);
  });
});
