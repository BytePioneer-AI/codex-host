import { describe, expect, it } from "vitest";
import {
  harnessCommandMentionPath,
  restoreDelegationMentionCarriers,
} from "@codexhost/shared-contracts/mentions";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { SessionId } from "@deepseek-ai/dsh-session";
import { formatSessionReferenceMention } from "../../../context/session-reference/src/uri.ts";
import {
  resolveThreadLinkSessionId,
  THREAD_LINK_PATTERN,
} from "../../ui-conversation/src/client/thread-reference.ts";
import { planUserTextRanges } from "../src/user-text-ranges.ts";

describe("planUserTextRanges", () => {
  const commandLink = (invocation: string) =>
    `[@${invocation}](${harnessCommandMentionPath(invocation)})`;

  it("keeps known filenames, paths and recalled sessions without claiming arbitrary names", () => {
    const text =
      "@liuxxxu 普通 @文本。 @notes @Makefile， @MakefileBot @constructor @Dockerfile\n" +
      '@https://example.com/app.ts @README.md， @src/LICENSE @docs/ @"Makefile" @.env @Review';
    const labels = [
      "@Makefile",
      "@Dockerfile",
      "@README.md",
      "@src/LICENSE",
      "@docs/",
      '@"Makefile"',
      "@.env",
      "@Review",
    ];
    expect(planUserTextRanges(text, ["Review"])).toEqual(
      labels.map((label) => ({
        start: text.indexOf(label),
        end: text.indexOf(label) + label.length,
        label,
        kind: label === "@Review" ? "session" : "plain",
      })),
    );
  });

  it("keeps explicit command, skill, and thread references intact after a file token", () => {
    const command = commandLink("/plan");
    const commandText = `@a.txt,${command}`;
    expect(planUserTextRanges(commandText, [])).toEqual([
      { start: 0, end: 6, label: "@a.txt", kind: "plain" },
      {
        start: 7,
        end: commandText.length,
        label: "/plan",
        kind: "command",
        display: "/plan",
      },
    ]);

    const adjacentCommand = `@a.txt${command}`;
    expect(planUserTextRanges(adjacentCommand, [])).toEqual([
      { start: 0, end: 6, label: "@a.txt", kind: "plain" },
      {
        start: 6,
        end: adjacentCommand.length,
        label: "/plan",
        kind: "command",
        display: "/plan",
      },
    ]);

    const skill = '[$eli5](/skills/eli5/SKILL.md "Read this skill")';
    const skillText = `@a.txt,${skill}`;
    expect(planUserTextRanges(skillText, [])).toEqual([
      { start: 0, end: 6, label: "@a.txt", kind: "plain" },
      {
        start: 7,
        end: skillText.length,
        label: skill,
        kind: "skill",
        display: "eli5",
      },
    ]);

    const thread = "[@Feature Thread](thread://t-1?hostId=local)";
    const threadText = `@a.txt,${thread} @notes`;
    expect(planUserTextRanges(threadText, [], [], true)).toEqual([
      { start: 0, end: 6, label: "@a.txt", kind: "plain" },
      {
        start: 7,
        end: 7 + thread.length,
        label: thread,
        kind: "session",
        href: "thread://t-1?hostId=local",
        display: "Feature Thread",
      },
    ]);
  });

  it("keeps plain slash tokens whitespace-bounded against the full text", () => {
    const command = commandLink("/review");
    expect(planUserTextRanges(`/plan${command}`, [], ["plan"])).toEqual([
      {
        start: 5,
        end: 5 + command.length,
        label: "/review",
        kind: "command",
        display: "/review",
      },
    ]);
    expect(planUserTextRanges(`${command}/plan`, [], ["plan"])).toEqual([
      {
        start: 0,
        end: command.length,
        label: "/review",
        kind: "command",
        display: "/review",
      },
    ]);
    expect(planUserTextRanges(`${command} /plan`, [], ["plan"])).toEqual([
      {
        start: 0,
        end: command.length,
        label: "/review",
        kind: "command",
        display: "/review",
      },
      {
        start: command.length + 1,
        end: command.length + 6,
        label: "/plan",
        kind: "plain",
      },
    ]);
  });

  it("preserves literal [ and @[ in DSH session titles and stays linear on missing ) and repeated \\[@ prefixes", () => {
    const dshBracket = formatSessionReferenceMention({
      sessionId: brandString<SessionId>("sess-1"),
      label: "Release [draft",
    });
    expect(planUserTextRanges(`Check ${dshBracket} now`, [])).toEqual([
      {
        start: 6,
        end: 6 + dshBracket.length,
        label: dshBracket,
        kind: "session",
        display: "Release [draft",
      },
    ]);

    const dshAtBracket = formatSessionReferenceMention({
      sessionId: brandString<SessionId>("sess-2"),
      label: "Release @[draft",
    });
    expect(planUserTextRanges(`Check ${dshAtBracket} now`, [])).toEqual([
      {
        start: 6,
        end: 6 + dshAtBracket.length,
        label: dshAtBracket,
        kind: "session",
        display: "Release @[draft",
      },
    ]);

    // 20,000 unclosed `](dsh-session:` prefixes without `)` must stay linear.
    const unclosedDsh = `${"](dsh-session:".repeat(20_000)} ${dshAtBracket}`;
    const startedDsh = performance.now();
    expect(planUserTextRanges(unclosedDsh, [])).toEqual([
      {
        start: unclosedDsh.indexOf(dshAtBracket),
        end: unclosedDsh.indexOf(dshAtBracket) + dshAtBracket.length,
        label: dshAtBracket,
        kind: "session",
        display: "Release @[draft",
      },
    ]);
    expect(performance.now() - startedDsh).toBeLessThan(150);

    const thread = "[@Thread \\[1\\]](thread://t-1?hostId=local)";
    const escapedPrefixes = `${"\\[@".repeat(10_000)} ${thread}`;
    const startedAt = performance.now();
    const ranges = planUserTextRanges(escapedPrefixes, []);
    const elapsedMs = performance.now() - startedAt;
    expect(ranges).toEqual([
      {
        start: escapedPrefixes.indexOf(thread),
        end: escapedPrefixes.indexOf(thread) + thread.length,
        label: thread,
        kind: "session",
        display: "Thread [1]",
      },
    ]);
    expect(elapsedMs).toBeLessThan(150);

    // Even with no valid carrier at the end, 10,000 \[@ prefixes before ](thread:// stays linear.
    const noMatch = `${"\\[@".repeat(10_000)}](thread://t-1?hostId=local)`;
    const startedNoMatch = performance.now();
    expect(planUserTextRanges(noMatch, [])).toEqual([]);
    expect(performance.now() - startedNoMatch).toBeLessThan(150);
  });

  it("resolves GFM web links under the patched autolink boundaries", () => {
    const reference = "[文档][docs]\n\n[docs]: https://example.com/docs";
    expect(planUserTextRanges(reference, [], [], true)).toEqual([
      {
        start: 0,
        end: 10,
        label: "[文档][docs]",
        kind: "web",
        href: "https://example.com/docs",
      },
    ]);
    expect(planUserTextRanges("[文档][missing]", [], [], true)).toEqual([]);
    expect(planUserTextRanges("[文档][ftp]\n\n[ftp]: ftp://example.com/f", [], [], true)).toEqual(
      [],
    );

    // Duplicate identifiers follow CommonMark: the first definition wins.
    const duplicate =
      "[文档][docs]\n\n[docs]: https://example.com/first\n\n[docs]: https://example.com/second";
    expect(planUserTextRanges(duplicate, [], [], true)).toEqual([
      {
        start: 0,
        end: 10,
        label: "[文档][docs]",
        kind: "web",
        href: "https://example.com/first",
      },
    ]);

    const www = "www.example.com/docs。";
    expect(planUserTextRanges(www, [], [], true)).toEqual([
      {
        start: 0,
        end: 20,
        label: "www.example.com/docs",
        kind: "web",
        href: "http://www.example.com/docs",
      },
    ]);

    // HTTP, IPv4/localhost authorities, and uppercase schemes are recognized.
    for (const url of [
      "http://192.168.1.10:8080/x",
      "http://localhost:3000",
      "HTTP://EXAMPLE.COM/A",
    ]) {
      expect(planUserTextRanges(url, [], [], true)).toEqual([
        { start: 0, end: url.length, label: url, kind: "web", href: url },
      ]);
    }

    // Character references in an explicit target are decoded before the
    // protocol check, so the fast path must still parse bracketed text.
    const entity = "[x](http&#58;//example.com/entity)";
    expect(planUserTextRanges(entity, [], [], true)).toEqual([
      {
        start: 0,
        end: entity.length,
        label: entity,
        kind: "web",
        href: "http://example.com/entity",
      },
    ]);

    // The repository patch ends bare autolinks at non-ASCII punctuation, so a
    // full-width bracket terminates the URL instead of joining its path.
    const bracketed = "https://example.com/文档（新版）";
    expect(planUserTextRanges(bracketed, [], [], true)).toEqual([
      {
        start: 0,
        end: 22,
        label: "https://example.com/文档",
        kind: "web",
        href: "https://example.com/文档",
      },
    ]);

    // An explicit Markdown target may still carry full-width brackets.
    const explicit = "[文档](https://example.com/文档（新版）)";
    expect(planUserTextRanges(explicit, [], [], true)).toEqual([
      {
        start: 0,
        end: explicit.length,
        label: explicit,
        kind: "web",
        href: "https://example.com/文档（新版）",
      },
    ]);

    const wrapped = "见（https://example.com/x）";
    expect(planUserTextRanges(wrapped, [], [], true)).toEqual([
      {
        start: 2,
        end: 23,
        label: "https://example.com/x",
        kind: "web",
        href: "https://example.com/x",
      },
    ]);

    expect(planUserTextRanges("https://example.com/docs", [], [], false)).toEqual([]);
  });

  it("stays linear on large unclosed [@ prefixes followed by valid command, harness, and thread carriers", () => {
    const command = commandLink("/plan");
    const harness = "[@Antigravity](subagent://codexhost.antigravity)";
    const thread = "[@Thread \\[1\\]](thread://t-1?hostId=local)";
    const adversarial = `${"[@".repeat(20_000)} ${command} ${harness} ${thread}`;
    const startedAt = performance.now();
    const ranges = planUserTextRanges(adversarial, []);
    const elapsedMs = performance.now() - startedAt;
    expect(ranges).toEqual([
      {
        start: adversarial.indexOf(command),
        end: adversarial.indexOf(command) + command.length,
        label: "/plan",
        kind: "command",
        display: "/plan",
      },
      {
        start: adversarial.indexOf(harness),
        end: adversarial.indexOf(harness) + harness.length,
        label: harness,
        kind: "harness",
        display: "Antigravity",
      },
      {
        start: adversarial.indexOf(thread),
        end: adversarial.indexOf(thread) + thread.length,
        label: thread,
        kind: "session",
        display: "Thread [1]",
      },
    ]);
    expect(elapsedMs).toBeLessThan(250);
  });

  it("folds remote delegation carriers, bare thread:// mentions, and restored delegation text cleanly", () => {
    const remoteHost = "[@Mac Studio](subagent://codexhost-remote/remote-peer%3Astudio)";
    const remoteHarness =
      "[@Mac Studio · Pi](<subagent://codexhost-remote/remote-peer%3Astudio/pi>)";
    const bareThread = "[@Bug Thread](thread://t-99)";
    const text = `请${remoteHost} 和 ${remoteHarness} 参考 ${bareThread}`;
    expect(planUserTextRanges(text, [])).toEqual([
      {
        start: text.indexOf(remoteHost),
        end: text.indexOf(remoteHost) + remoteHost.length,
        label: remoteHost,
        kind: "harness",
        display: "Mac Studio",
      },
      {
        start: text.indexOf(remoteHarness),
        end: text.indexOf(remoteHarness) + remoteHarness.length,
        label: remoteHarness,
        kind: "harness",
        display: "Mac Studio · Pi",
      },
      {
        start: text.indexOf(bareThread),
        end: text.indexOf(bareThread) + bareThread.length,
        label: bareThread,
        kind: "session",
        display: "Bug Thread",
      },
    ]);

    // Invalid remote peer carriers remain plain text.
    expect(
      planUserTextRanges("[@Bad](subagent://codexhost-remote/remote-ssh%3Abox/pi)", []),
    ).toEqual([]);

    // Restoring a Host-rewritten delegation prompt recovers the exact Harness chip with no file false positive.
    const rewritten =
      "你叫@Codex 审查一下 没问题就执行\n\n[codexhost delegation] The user mentioned @Codex (Harness `codex`). Use the codexhost-delegation skill to delegate this request to that Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.";
    const restored = restoreDelegationMentionCarriers(rewritten);
    expect(planUserTextRanges(restored, [])).toEqual([
      {
        start: 2,
        end: 38,
        label: "[@Codex](subagent://codexhost.codex)",
        kind: "harness",
        display: "Codex",
      },
    ]);

    // Explicit Model / Thinking carriers on both local and remote Harnesses fold to chips; invalid suffixes stay plain.
    const localModel =
      "[@Claude Code · Opus 5.5 · Extra High](subagent://codexhost.claude-code/m/claude-opus-4-6/t/xhigh)";
    const remoteModel =
      "[@Mac Studio · Pi · Fast](subagent://codexhost-remote/remote-peer%3Astudio/pi/m/codex-alice%2Fgpt-5.4~fast/t/high)";
    const withModels = `Use ${localModel} and ${remoteModel}`;
    expect(planUserTextRanges(withModels, [])).toEqual([
      {
        start: withModels.indexOf(localModel),
        end: withModels.indexOf(localModel) + localModel.length,
        label: localModel,
        kind: "harness",
        display: "Claude Code · Opus 5.5 · Extra High",
      },
      {
        start: withModels.indexOf(remoteModel),
        end: withModels.indexOf(remoteModel) + remoteModel.length,
        label: remoteModel,
        kind: "harness",
        display: "Mac Studio · Pi · Fast",
      },
    ]);
    expect(planUserTextRanges("[@Bad](subagent://codexhost.codex/m/%ZZ)", [])).toEqual([]);
    expect(planUserTextRanges("[@Bad](subagent://codexhost.codex/t/%00)", [])).toEqual([]);
    expect(planUserTextRanges("[@Bad](subagent://codexhost.codex/t/%20)", [])).toEqual([]);
    expect(planUserTextRanges("[@Good](subagent://codexhost.codex/t/high%20effort)", [])).toEqual([
      {
        start: 0,
        end: "[@Good](subagent://codexhost.codex/t/high%20effort)".length,
        label: "[@Good](subagent://codexhost.codex/t/high%20effort)",
        kind: "harness",
        display: "Good",
      },
    ]);
  });
});

describe("application links in sent user text", () => {
  const resolverFor = (hostId = "local") =>
    Object.assign(
      (href: string) =>
        resolveThreadLinkSessionId(href, hostId) === undefined
          ? undefined
          : { href, open: () => {} },
      { autoLinkPattern: THREAD_LINK_PATTERN },
    );
  const resolver = resolverFor();
  it("projects bare and Markdown targets while excluding code and images", () => {
    const bare = "codex://threads/older-session";
    const explicit = "[older](thread://older-session?hostId=local)";
    const text = `${bare} ${explicit} \`${bare}\` ![image](${bare})`;
    expect(planUserTextRanges(text, [], [], true, resolver)).toEqual([
      { start: 0, end: bare.length, label: bare, kind: "web", href: bare },
      {
        start: bare.length + 1,
        end: bare.length + 1 + explicit.length,
        label: explicit,
        kind: "web",
        href: "thread://older-session?hostId=local",
      },
    ]);
    expect(planUserTextRanges(text, [], [], false, resolver)).toEqual([]);
  });

  it.each([
    "codex://threads/foo）bar",
    "codex://threads/）bar",
    "codex://threads/foo.",
    "codex://threads/foo:",
    "thread://foo）bar?hostId=local",
    "thread://foo%EF%BC%89bar?hostId=local",
  ])("recognizes complete explicit destinations: %s", (href) => {
    for (const target of [href, `<${href}>`]) {
      const text = `[child](${target})`;
      expect(planUserTextRanges(text, [], [], true, resolver)).toEqual([
        { start: 0, end: text.length, label: text, kind: "web", href },
      ]);
      expect(resolveThreadLinkSessionId(href)).toBeDefined();
    }
  });

  it("does not project explicit targets with invalid queries", () => {
    expect(
      planUserTextRanges("[child](thread://foo）bar?hostId=local&extra=1)", [], [], true, resolver),
    ).toEqual([]);
  });

  it("resolves an explicit host-relative destination using the viewing session's host", () => {
    const href = "thread://foo）bar";
    const text = `[child](<${href}>)`;
    expect(planUserTextRanges(text, [], [], true, resolverFor("remote-peer:b"))).toEqual([
      { start: 0, end: text.length, label: text, kind: "web", href },
    ]);
  });

  it("attaches href to [@title](thread://...) session chips only when webLinks is enabled", () => {
    const localChip =
      "[@修正问题并复验 1% 测试](thread://01a2bcc4-cfcc-7960-80f4-a7be372fb31e?hostId=local)";
    const bareChip = "[@Child](thread://child-1)";
    const text = `${localChip} 以及 ${bareChip}`;
    expect(planUserTextRanges(text, [], [], true, resolverFor("remote-peer:b"))).toEqual([
      {
        start: 0,
        end: localChip.length,
        label: localChip,
        kind: "session",
        display: "修正问题并复验 1% 测试",
        href: "thread://01a2bcc4-cfcc-7960-80f4-a7be372fb31e?hostId=local",
      },
      {
        start: localChip.length + 4,
        end: text.length,
        label: bareChip,
        kind: "session",
        display: "Child",
        href: "thread://child-1",
      },
    ]);
    expect(planUserTextRanges(text, [], [], false, resolverFor("remote-peer:b"))).toEqual([
      {
        start: 0,
        end: localChip.length,
        label: localChip,
        kind: "session",
        display: "修正问题并复验 1% 测试",
      },
      {
        start: localChip.length + 4,
        end: text.length,
        label: bareChip,
        kind: "session",
        display: "Child",
      },
    ]);
  });
});
