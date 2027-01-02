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
      "connect https://example.invalid;Authorization: Basic hunter2 pass",
      "connect https://example.invalid;Authorization: [redacted] pass",
    ],
    [
      "connect https://example.invalid?fixture;Authorization: Basic abc-123_xyz",
      "connect https://example.invalid?[redacted];Authorization: [redacted]",
    ],
    [
      "connect https://example.invalid;token: hunter2 pass",
      "connect https://example.invalid;token: [redacted] pass",
    ],
    [
      "connect https://example.invalid:8443/path,Authorization: Bearer hunter2 pass",
      "connect https://example.invalid:8443/path,Authorization: [redacted] pass",
    ],
    [
      "connect https://example.invalid/path?mode=fast#cursor=last;Authorization: Token probe-value; state=closed",
      "connect https://example.invalid/path?mode=[redacted]#cursor=[redacted];Authorization: [redacted]; state=closed",
    ],
    [
      "connect https://user:pass@example.invalid:8443/path;api_key=hunter2 pass",
      "connect https://example.invalid:8443/path;api_key=[redacted] pass",
    ],
    [
      "connect https://example.invalid/path,password=hunter2 pass",
      "connect https://example.invalid/path,password=[redacted] pass",
    ],
    [
      'connect https://example.invalid?mode=fast,password="hunter2, pass" state=closed',
      "connect https://example.invalid?mode=[redacted],password=[redacted] state=closed",
    ],
    [
      "connect https://example.invalid#cursor=last;token='hunter2; pass' state=closed",
      "connect https://example.invalid#cursor=[redacted];token=[redacted] state=closed",
    ],
    [
      '{"url":"https://example.invalid;Authorization: Basic probe-value","ok":false}',
      '{"url":"https://example.invalid;Authorization: [redacted]","ok":false}',
    ],
    [
      "connect https://example.invalid/path;token=fixture@example.invalid",
      "connect https://example.invalid/path;token=[redacted]",
    ],
  ])("redacts a credential adjacent to the URL in %s", (input, expected) => {
    expect(formatHostDiagnostic(new Error(input))).toBe(expected);
  });

  it.each(
    [";", ",", "?", "&", "#", "/"].flatMap((separator) =>
      [
        "Authorization: Basic probe-value",
        "token: probe-value",
        '"Authorization": Basic probe-value',
        '"token": probe-value',
        "--token probe-value",
      ].map((credential) => [separator, credential]),
    ),
  )("redacts a URL-adjacent credential after %s: %s", (separator, credential) => {
    const line = formatHostDiagnostic(`connect https://example.invalid${separator}${credential}`);
    expect(line).not.toContain("probe-value");
    expect(line).toContain("[redacted]");
  });

  it.each([
    ["&Authorization: Basic probe-value", "&Authorization: [redacted]"],
    [
      "https://example.invalid?token=abc&Authorization=Basic probe-value",
      "https://example.invalid?token=[redacted]&Authorization=[redacted]",
    ],
    [
      'https://example.invalid?x=1&token="a"&auth="hello world"',
      "https://example.invalid?x=[redacted]&token=[redacted]&auth=[redacted]",
    ],
    [
      "https://example.invalid?Authorization=Basic probe-value",
      "https://example.invalid?Authorization=[redacted]",
    ],
    [
      "https://example.invalid?x=1&token=abc&view=full",
      "https://example.invalid?x=[redacted]&token=[redacted]&view=[redacted]",
    ],
    [
      "https://example.invalid?token=abc&view=full",
      "https://example.invalid?token=[redacted]&view=[redacted]",
    ],
    ["https://demo-user;token=demo-value@example.invalid", "https://example.invalid"],
    ["https://demo-user,token=demo-value@example.invalid", "https://example.invalid"],
    [
      "https://example.invalid;token=demo-value@example.invalid/a?x=1",
      "https://example.invalid/a?x=[redacted]",
    ],
    ["https://demo-user:pass@example.invalid/a?x=1", "https://example.invalid/a?x=[redacted]"],
    ["'https://demo-user;token=demo-value@example.invalid'", "'https://example.invalid'"],
    ["https://demo-user;token=demo-value@[::1]:8443/a?x=1", "https://[::1]:8443/a?x=[redacted]"],
    [
      "connect https://example.invalid;Authorization: Basic probe-value state=closed",
      "connect https://example.invalid;Authorization: [redacted] state=closed",
    ],
    [
      "connect (https://example.invalid;token=probe-value) code=ECONNREFUSED",
      "connect (https://example.invalid;token=[redacted] code=ECONNREFUSED",
    ],
    [
      "connect https://example.invalid;token=probe-value {state:closed}",
      "connect https://example.invalid;token=[redacted] {state:closed}",
    ],
    [
      "connect https://example.invalid;Authorization: Basic probe-value token=second-value",
      "connect https://example.invalid;Authorization: [redacted] token=[redacted]",
    ],
    [
      "connect https://example.invalid;Authorization: Token probe-value state=closed",
      "connect https://example.invalid;Authorization: [redacted] state=closed",
    ],
    [
      "connect https://example.invalid;Authorization: Basic abc123== state=closed",
      "connect https://example.invalid;Authorization: [redacted] state=closed",
    ],
    [
      "connect https://example.invalid;token=abc== state=closed",
      "connect https://example.invalid;token=[redacted] state=closed",
    ],
    [
      'connect https://example.invalid;token= "probe-value" state=closed',
      "connect https://example.invalid;token= [redacted] state=closed",
    ],
  ])("preserves URL and diagnostic boundaries in %s", (input, expected) => {
    expect(formatHostDiagnostic(input)).toBe(expected);
  });

  it.each([
    ['/a;token="secret"?email=private-value#trace=private-trace', "/a;token=[redacted]"],
    ["/a;token=secret?email=private-value#trace=private-trace", "/a;token=[redacted]"],
    ["/a,token=secret?email=private-value#trace=private-trace", "/a,token=[redacted]"],
    [";token=secret?email=private-value#trace=private-trace", ";token=[redacted]"],
    ['/a;token="secret with space"?email=private-value#trace=private-trace', "/a;token=[redacted]"],
    [
      '/a;token="secret with space";auth="more with space"?email=private-value#trace=private-trace',
      "/a;token=[redacted];auth=[redacted]",
    ],
    [
      '/a,token="secret with space",auth="more with space"?email=private-value#trace=private-trace',
      "/a,token=[redacted],auth=[redacted]",
    ],
    [
      '/a;token="secret with space";mode=fast?email=private-value#trace=private-trace',
      "/a;token=[redacted];mode=fast",
    ],
    [
      '/a;token="secret with space";auth= "more with space"?email=private-value#trace=private-trace',
      "/a;token=[redacted];auth= [redacted]",
    ],
  ])("redacts the URL after an inline credential in %s", (suffix, expectedPath) => {
    const url = "https://example.invalid";
    expect(formatHostDiagnostic(`${url}${suffix}`)).toBe(
      `${url}${expectedPath}?email=[redacted]#trace=[redacted]`,
    );
  });

  it.each([
    [
      'https://example.invalid/a;token="secret"?auth="query secret"#trace=private-trace',
      "https://example.invalid/a;token=[redacted]?auth=[redacted]#trace=[redacted]",
    ],
    [
      'https://example.invalid/a,token=secret?auth="query secret"&email=private-value#trace=private-trace',
      "https://example.invalid/a,token=[redacted]?auth=[redacted]&email=[redacted]#trace=[redacted]",
    ],
    [
      'https://example.invalid/path?token="query secret"&email=private-value#trace=private-trace',
      "https://example.invalid/path?token=[redacted]&email=[redacted]#trace=[redacted]",
    ],
    [
      'https://example.invalid/a?auth=Basic "query secret"#trace=private-trace',
      "https://example.invalid/a?auth=[redacted]#trace=[redacted]",
    ],
    [
      'https://example.invalid/a;token="secret with space"/path?email=private-value#trace=private-trace',
      "https://example.invalid/a;token=[redacted]/path?email=[redacted]#trace=[redacted]",
    ],
    [
      'https://example.invalid/a;token="secret with space"&field=x?email=private-value#trace=private-trace',
      "https://example.invalid/a;token=[redacted]&field=x?email=[redacted]#trace=[redacted]",
    ],
    [
      'https://example.invalid/a;token="secret"?mode=fast,password="query secret"#trace=private-trace',
      "https://example.invalid/a;token=[redacted]?mode=[redacted]#trace=[redacted]",
    ],
    [
      'https://example.invalid/a;token="secret"?mode=fast;password="query secret"#trace=private-trace',
      "https://example.invalid/a;token=[redacted]?mode=[redacted]#trace=[redacted]",
    ],
    [
      'https://example.invalid/a;token="secret"?mode=fast,password="query secret"&email=private-value#trace=private-trace',
      "https://example.invalid/a;token=[redacted]?mode=[redacted]&email=[redacted]#trace=[redacted]",
    ],
    [
      'https://example.invalid/a;token="secret"?mode=fast,password="x"#trace=private-trace',
      "https://example.invalid/a;token=[redacted]?mode=[redacted]#trace=[redacted]",
    ],
    [
      "https://example.invalid/a;token=\"secret\"?mode=fast,password='x'#trace=private-trace",
      "https://example.invalid/a;token=[redacted]?mode=[redacted]#trace=[redacted]",
    ],
    [
      'https://example.invalid/a;token="secret"?mode=fast;password="x"#trace=private-trace',
      "https://example.invalid/a;token=[redacted]?mode=[redacted]#trace=[redacted]",
    ],
  ])("keeps the URL context across a quoted value with whitespace in %s", (input, expected) => {
    expect(formatHostDiagnostic(input)).toBe(expected);
  });

  it.each([
    [
      `call('https://example.invalid/a;token="secret?inside#quote with space"#trace=private-trace') state=closed`,
      "call('https://example.invalid/a;token=[redacted]#trace=[redacted]') state=closed",
    ],
    [
      'https://example.invalid/a;token="secret";auth="more with space"?email=private-value state=closed',
      "https://example.invalid/a;token=[redacted];auth=[redacted]?email=[redacted] state=closed",
    ],
    [
      'https://example.invalid/a;token="secret"?email=private-value#trace=private-trace,Authorization: Basic abc123== state=closed',
      "https://example.invalid/a;token=[redacted]?email=[redacted]#trace=[redacted],Authorization: [redacted] state=closed",
    ],
    [
      'connect (https://example.invalid/path?token="secret with space") code=ECONNREFUSED',
      "connect (https://example.invalid/path?token=[redacted]) code=ECONNREFUSED",
    ],
  ])("keeps the diagnostic boundary after the URL in %s", (input, expected) => {
    expect(formatHostDiagnostic(input)).toBe(expected);
  });

  it("redacts repeated query parameters in a 64 KiB buffer", () => {
    const prefix = "https://example.invalid?token=x";
    const repetitions = Math.floor((65536 - prefix.length) / 8);
    const padding = "x".repeat(65536 - prefix.length - repetitions * 8);
    const stderr = Buffer.from(prefix + padding + "&token=x".repeat(repetitions));
    const expected = (
      "https://example.invalid?token=[redacted]" + "&token=[redacted]".repeat(repetitions)
    )
      .slice(-400)
      .trimStart();
    expect(stderr).toHaveLength(65536);
    expect(formatHostDiagnostic(Object.assign(new Error("close failed"), { stderr }))).toBe(
      `close failed | stderr=${expected}`,
    );
  });

  it("keeps ordinary URL punctuation and masks query and fragment values", () => {
    expect(
      formatHostDiagnostic(
        "https://user:pass@example.invalid:8443/a;b,c?mode=fast&view=full#cursor=last",
      ),
    ).toBe("https://example.invalid:8443/a;b,c?mode=[redacted]&view=[redacted]#cursor=[redacted]");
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
    ['-auth password="synthetic password with spaces"', "-auth password=[redacted]"],
    [
      "connect https://user:fixture-prefix;token='fixture-suffix@example.invalid/path'",
      "connect https://example.invalid/path'",
    ],
    ["'https://example.invalid/path' and 'other'", "'https://example.invalid/path' and 'other'"],
    [
      'https://example.invalid/path?token="a&inner=secret"&ok=1',
      "https://example.invalid/path?token=[redacted]&ok=[redacted]",
    ],
    [
      'https://u1.invalid/a;token="three four",https://demo-user:demo-pass@host2.invalid/x?y=1',
      "https://u1.invalid/a;token=[redacted],https://host2.invalid/x?y=[redacted]",
    ],
    [
      'https://u1.invalid/a;token="secret",https://demo-user:demo-pass@host2.invalid/x?y=1',
      "https://u1.invalid/a;token=[redacted],https://host2.invalid/x?y=[redacted]",
    ],
    [
      'https://example.invalid/a;token="a b"?next=https://nested.invalid/y',
      "https://example.invalid/a;token=[redacted]?next=[redacted]",
    ],
    ["api_key=https://example.invalid/synthetic-secret?mode=fast", "api_key=[redacted]"],
  ])("redacts credentials and URL values in %s", (input, expected) => {
    expect(formatHostDiagnostic(new Error(input))).toBe(expected);
  });

  it.each([
    [
      "connect https://one.example/path,https://alice:synthetic-secret@two.example/path",
      "connect https://one.example/path,https://two.example/path",
    ],
    [
      "connect https://one.example/path;HTTPS://alice:synthetic-secret@two.example/path",
      "connect https://one.example/path;HTTPS://two.example/path",
    ],
    [
      'https://one.example/a;token="secret",HTTPS://alice:synthetic-secret@two.example/x?y=1',
      "https://one.example/a;token=[redacted],HTTPS://two.example/x?y=[redacted]",
    ],
    [
      "https://one.example/path?next=https://alice:synthetic-secret@two.example/path",
      "https://one.example/path?next=[redacted]",
    ],
  ])("ends a URL at a comma-joined URL and redacts its credentials in %s", (input, expected) => {
    expect(formatHostDiagnostic(new Error(input))).toBe(expected);
  });

  it.each([
    ['Authorization: ["Bearer synthetic-bearer-value"]', "Authorization: [redacted]"],
    ["Authorization: [ 'Bearer synthetic-bearer-value' ]", "Authorization: [redacted]"],
    [
      '{"Authorization":["Bearer a\\"b]c","Basic synthetic-basic-value"],"ok":1}',
      '{"Authorization":[redacted],"ok":1}',
    ],
    [
      '{"err":"Authorization: [\\"Bearer synthetic-bearer-value\\"]"}',
      '{"err":"Authorization: [redacted]"}',
    ],
    [
      'connect https://example.invalid;Authorization=["Bearer synthetic-bearer-value"]?email=private-value',
      "connect https://example.invalid;Authorization=[redacted]?email=[redacted]",
    ],
    [
      'connect https://example.invalid/Authorization=["Bearer synthetic-bearer-value"]',
      "connect https://example.invalid/Authorization=[redacted]",
    ],
    [
      "Authorization: [unclosed next [tag] state=ok",
      "Authorization: [redacted] next [tag] state=ok",
    ],
  ])("redacts bracketed credential arrays in %s", (input, expected) => {
    expect(formatHostDiagnostic(new Error(input))).toBe(expected);
  });
});
