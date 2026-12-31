import { describe, expect, it } from "vitest";

import {
  EXPLICIT_DELEGATION_CONFIG_GUIDANCE,
  delegationMentionPath,
  disambiguateDelegationModelLabels,
  formatDelegationModelRef,
  isValidDelegationMentionConfigSuffix,
  remoteDelegationMentionPath,
  roleDelegationMentionPath,
  formatDelegationMentionLink,
  harnessCommandMentionPath,
  harnessCommandReferences,
  parseDelegationMentionFooter,
  restoreDelegationMentionCarriers,
  restoreDelegationMentionCarriersForEdit,
  restoreHarnessCommandMentions,
  sanitizeDelegationMentionLabel,
  stripDelegationMentionFooter,
  stripDelegationMentions,
} from "../src/index.js";

describe("delegation mention carrier", () => {
  it("formats a Desktop-restorable agent mention link", () => {
    expect(formatDelegationMentionLink({ harnessId: "claude-code", label: "Claude Code" })).toBe(
      "[@Claude Code](subagent://codexhost.claude-code)",
    );
    expect(
      formatDelegationMentionLink({ harnessId: "cursor-cli", label: "Cursor CLI (Experimental)" }),
    ).toBe("[@Cursor CLI Experimental](subagent://codexhost.cursor-cli)");
  });

  it("rejects Harness ids that would break the carrier", () => {
    expect(() => delegationMentionPath("bad id")).toThrow();
    expect(() => delegationMentionPath("../x")).toThrow();
  });

  it("strips carriers into readable mentions without duplicates", () => {
    const result = stripDelegationMentions(
      "[@Claude Code](subagent://codexhost.claude-code) review, then [@Grok](subagent://codexhost.grok) and [@Claude Code](subagent://codexhost.claude-code)",
    );
    expect(result.text).toBe("@Claude Code review, then @Grok and @Claude Code");
    expect(result.mentions).toEqual([
      { harnessId: "claude-code", label: "Claude Code" },
      { harnessId: "grok", label: "Grok" },
    ]);
  });

  it("round-trips Role carriers in order without conflating them with Harness targets", () => {
    const role = formatDelegationMentionLink({ roleSlug: "reviewer", label: "审查官" });
    expect(role).toBe("[@审查官](subagent://codexhost-role/reviewer)");
    expect(
      stripDelegationMentions(
        `${role}, [@Native](subagent://codexhost.reviewer), [@再审](<${roleDelegationMentionPath("reviewer")}>)`,
      ),
    ).toEqual({
      text: "@审查官, @Native, @再审",
      mentions: [
        { roleSlug: "reviewer", label: "审查官" },
        { harnessId: "reviewer", label: "Native" },
      ],
    });
    const invalid = "[@bad](subagent://codexhost-role/../reviewer)";
    expect(stripDelegationMentions(invalid)).toEqual({ text: invalid, mentions: [] });
  });

  it("leaves native custom agent roles and plain text alone", () => {
    const text = "[@reviewer](subagent://reviewer) and #claude";
    expect(stripDelegationMentions(text)).toEqual({ text, mentions: [] });
  });

  it("formats and strips remote host and remote host+Harness mentions distinctly", () => {
    const hostOnly = formatDelegationMentionLink({
      hostId: "remote-peer:peer-studio",
      label: "Mac Studio",
    });
    const hostWithHarness = formatDelegationMentionLink({
      hostId: "remote-peer:peer-studio",
      harnessId: "claude-code",
      label: "Mac Studio · Claude Code",
    });
    const localSameHarness = formatDelegationMentionLink({
      harnessId: "claude-code",
      label: "Claude Code",
    });
    expect(hostOnly).toBe("[@Mac Studio](subagent://codexhost-remote/remote-peer%3Apeer-studio)");
    expect(hostWithHarness).toBe(
      "[@Mac Studio · Claude Code](subagent://codexhost-remote/remote-peer%3Apeer-studio/claude-code)",
    );
    expect(remoteDelegationMentionPath("local", "codex")).toBe(
      "subagent://codexhost-remote/local/codex",
    );
    expect(() => remoteDelegationMentionPath("remote-ssh:box")).toThrow();
    expect(() => remoteDelegationMentionPath("remote-peer:ok", "bad id")).toThrow();
    expect(() => formatDelegationMentionLink({ label: "Empty" })).toThrow();

    const result = stripDelegationMentions(
      `${localSameHarness}, ${hostWithHarness}, ${hostOnly}, and again ${hostWithHarness}`,
    );
    expect(result.text).toBe(
      "@Claude Code, @Mac Studio · Claude Code, @Mac Studio, and again @Mac Studio · Claude Code",
    );
    expect(result.mentions).toEqual([
      { harnessId: "claude-code", label: "Claude Code" },
      {
        hostId: "remote-peer:peer-studio",
        harnessId: "claude-code",
        label: "Mac Studio · Claude Code",
      },
      { hostId: "remote-peer:peer-studio", label: "Mac Studio" },
    ]);

    for (const invalid of [
      "[@bad](subagent://codexhost-remote/%ZZ)",
      "[@bad](subagent://codexhost-remote/remote-ssh%3Abox/codex)",
      "[@bad](<subagent://codexhost-remote/local)",
      "[@bad](subagent://codexhost-remote/local>)",
    ]) {
      expect(stripDelegationMentions(invalid)).toEqual({ text: invalid, mentions: [] });
    }
  });

  it("parses, strips, and restores local, Role, remote, and mixed delegation footers", () => {
    const localFooter =
      "[codexhost delegation] The user mentioned @Codex (Harness `codex`). Use the codexhost-delegation skill to delegate this request to that Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.";
    const cjkPrompt = `你叫@Codex 审查一下 没问题就执行\n\n${localFooter}`;
    expect(parseDelegationMentionFooter(cjkPrompt)).toEqual({
      request: "你叫@Codex 审查一下 没问题就执行",
      mentions: [{ harnessId: "codex", label: "Codex" }],
    });
    expect(stripDelegationMentionFooter(cjkPrompt)).toBe("你叫@Codex 审查一下 没问题就执行");
    expect(restoreDelegationMentionCarriers(cjkPrompt)).toBe(
      "你叫[@Codex](subagent://codexhost.codex) 审查一下 没问题就执行",
    );

    const mixedFooter = [
      "[codexhost delegation] The user mentioned @代码审查员 (Role `reviewer`: 严格审查 (安全, 性能)), @Mac Studio · Pi (remote Host `remote-peer:studio`, Harness `pi`), @Mac Studio (remote Host `remote-peer:studio`, Harness unspecified), @Claude Code (Harness `claude-code`).",
      "Use the codexhost-delegation skill to delegate this request to each mentioned target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.",
      "For Role targets, run `delegate start --role reviewer`, respecting the user's requested order and dependencies.",
      "For remote targets with a Harness, run `delegate start --host <hostId> --harness <id> --cwd <remote-path>` (use `project list --host <hostId>` first if the user did not specify a remote path).",
      "For remote targets without a specified Harness, inspect available Harnesses with `harness list --host <hostId>` to choose an appropriate Harness, then run `delegate start --host <hostId> --harness <id> --cwd <remote-path>` (use `project list --host <hostId>` first if the user did not specify a remote path).",
      "For local targets, run `delegate start --harness <id>`.",
    ].join(" ");
    const mixedPrompt = `先让@代码审查员 看，再叫 @Mac Studio · Pi 和 @Mac Studio 与 @Claude Code（忽略 user@Claude Code 和 @CodexHost）\n\n${mixedFooter}`;
    expect(parseDelegationMentionFooter(mixedPrompt)?.mentions).toEqual([
      { roleSlug: "reviewer", label: "代码审查员" },
      { hostId: "remote-peer:studio", harnessId: "pi", label: "Mac Studio · Pi" },
      { hostId: "remote-peer:studio", label: "Mac Studio" },
      { harnessId: "claude-code", label: "Claude Code" },
    ]);
    expect(restoreDelegationMentionCarriers(mixedPrompt)).toBe(
      "先让[@代码审查员](subagent://codexhost-role/reviewer) 看，再叫 [@Mac Studio · Pi](subagent://codexhost-remote/remote-peer%3Astudio/pi) 和 [@Mac Studio](subagent://codexhost-remote/remote-peer%3Astudio) 与 [@Claude Code](subagent://codexhost.claude-code)（忽略 user@Claude Code 和 @CodexHost）",
    );

    // Ambiguous duplicate labels strip the footer without guessing which target an inline @Label meant.
    const dupFooter = [
      "[codexhost delegation] The user mentioned @Reviewer (Role `reviewer`), @Reviewer (Harness `codex`).",
      "Use the codexhost-delegation skill to delegate this request to each mentioned target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.",
      "For Role targets, run `delegate start --role reviewer`, respecting the user's requested order and dependencies.",
      "For local targets, run `delegate start --harness <id>`.",
    ].join(" ");
    expect(restoreDelegationMentionCarriers(`Ask @Reviewer\n\n${dupFooter}`)).toBe("Ask @Reviewer");

    // Quoted prose, missing inline @Label, malformed tails, or future flags stay untouched.
    for (const untouched of [
      `Explain this footer:\n\n${localFooter}\nTrailing note`,
      `No inline mention here\n\n${localFooter}`,
      localFooter,
      `你叫@Codex\n\n[codexhost delegation] The user mentioned @Codex (Harness \`codex\`, Model \`gpt-5\`). Use the codexhost-delegation skill to delegate this request to that Harness with \`delegate start --harness <id>\` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.`,
    ]) {
      expect(parseDelegationMentionFooter(untouched)).toBeNull();
      expect(stripDelegationMentionFooter(untouched)).toBe(untouched);
      expect(restoreDelegationMentionCarriers(untouched)).toBe(untouched);
    }
  });

  it.each([
    "high effort",
    "  高强度  ",
    "/",
    "@",
    "：",
    ":",
    "effort=high,thinking=true",
    "%",
    "%2F",
    ".",
    "..",
    "()",
    "`",
    "'\"",
    "😀".repeat(64),
  ])("round-trips native Thinking %j through local and remote paths exactly once", (thinking) => {
    const local = { harnessId: "pi", label: "Pi", thinking };
    const remote = { ...local, hostId: "remote-peer:studio", label: "Studio" };
    for (const mention of [local, remote]) {
      const link = formatDelegationMentionLink(mention);
      const suffix = link.slice(link.indexOf("/t/"), -1);
      expect(suffix).toMatch(/^\/t\/[A-Za-z0-9._~%-]+$/u);
      expect(isValidDelegationMentionConfigSuffix(suffix)).toBe(true);
      expect(decodeURIComponent(suffix.slice(3))).toBe(thinking);
      expect(stripDelegationMentions(link).mentions).toEqual([mention]);
    }
  });

  it.each(["", "  ", "\u3000", "a\nb", "a\u0085b", "\uD800", "\uDC00", "😀".repeat(64) + "a"])(
    "rejects invalid Thinking %j before encoding local and remote paths",
    (thinking) => {
      expect(() => delegationMentionPath("pi", { thinking })).toThrow(/Invalid.*Thinking/u);
      expect(() => remoteDelegationMentionPath("remote-peer:studio", "pi", { thinking })).toThrow(
        /Invalid.*Thinking/u,
      );
    },
  );

  it("encodes, strips, deduplicates, and round-trips Model and Thinking on local and remote carriers", () => {
    const opusFast = formatDelegationModelRef({ id: "claude-opus-4-6", serviceTier: "priority" });
    expect(opusFast).toBe("claude-opus-4-6~fast");
    expect(formatDelegationModelRef({ id: "gpt-5.4", serviceTier: "ultrafast" })).toBe(
      "gpt-5.4~ultrafast",
    );

    const opusMention = formatDelegationMentionLink({
      harnessId: "claude-code",
      model: "claude-opus-4-6",
      thinking: "xhigh",
      label: "Claude Code · Opus 5.5 · Extra High",
    });
    const sonnetMention = formatDelegationMentionLink({
      harnessId: "claude-code",
      model: "claude-sonnet-4-6",
      thinking: "medium",
      label: "Claude Code · Sonnet 4.6 · Medium",
    });
    const ollamaMention = formatDelegationMentionLink({
      harnessId: "qoder",
      model: "ollama/qwen2.5:32b",
      label: "Qoder · qwen2.5:32b",
    });
    const qoderCnMention = formatDelegationMentionLink({
      harnessId: "qoder-cn",
      model: "qwen3:latest",
      thinking: "high",
      label: "Qoder CN · qwen3 · High",
    });
    const remoteModelMention = formatDelegationMentionLink({
      hostId: "remote-peer:peer-studio",
      harnessId: "pi",
      model: "codex-alice/gpt-5.4~fast",
      thinking: "high",
      label: "Mac Studio · Pi · GPT-5.4 · Fast · High",
    });

    expect(opusMention).toBe(
      "[@Claude Code · Opus 5.5 · Extra High](subagent://codexhost.claude-code/m/claude-opus-4-6/t/xhigh)",
    );
    expect(ollamaMention).toBe(
      "[@Qoder · qwen2.5:32b](subagent://codexhost.qoder/m/ollama%2Fqwen2.5%3A32b)",
    );
    expect(remoteModelMention).toBe(
      "[@Mac Studio · Pi · GPT-5.4 · Fast · High](subagent://codexhost-remote/remote-peer%3Apeer-studio/pi/m/codex-alice%2Fgpt-5.4~fast/t/high)",
    );

    // Distinct configs on the same Harness survive deduplication; identical triples deduplicate.
    const stripped = stripDelegationMentions(
      `Review with ${opusMention}, tests with ${sonnetMention}, repeat ${opusMention}, check ${ollamaMention} vs ${qoderCnMention}, and ${remoteModelMention}`,
    );
    expect(stripped.text).toBe(
      "Review with @Claude Code · Opus 5.5 · Extra High, tests with @Claude Code · Sonnet 4.6 · Medium, repeat @Claude Code · Opus 5.5 · Extra High, check @Qoder · qwen2.5:32b vs @Qoder CN · qwen3 · High, and @Mac Studio · Pi · GPT-5.4 · Fast · High",
    );
    expect(stripped.mentions).toEqual([
      {
        harnessId: "claude-code",
        model: "claude-opus-4-6",
        thinking: "xhigh",
        label: "Claude Code · Opus 5.5 · Extra High",
      },
      {
        harnessId: "claude-code",
        model: "claude-sonnet-4-6",
        thinking: "medium",
        label: "Claude Code · Sonnet 4.6 · Medium",
      },
      {
        harnessId: "qoder",
        model: "ollama/qwen2.5:32b",
        label: "Qoder · qwen2.5:32b",
      },
      {
        harnessId: "qoder-cn",
        model: "qwen3:latest",
        thinking: "high",
        label: "Qoder CN · qwen3 · High",
      },
      {
        hostId: "remote-peer:peer-studio",
        harnessId: "pi",
        model: "codex-alice/gpt-5.4~fast",
        thinking: "high",
        label: "Mac Studio · Pi · GPT-5.4 · Fast · High",
      },
    ]);

    // Invalid model/thinking or disallowed combinations throw or remain untouched.
    expect(() =>
      formatDelegationMentionLink({ roleSlug: "reviewer", model: "gpt-5", label: "Reviewer" }),
    ).toThrow();
    expect(() =>
      remoteDelegationMentionPath("remote-peer:ok", undefined, { model: "gpt-5" }),
    ).toThrow();
    expect(() => delegationMentionPath("codex", { model: "bad\ntick" })).toThrow();
    for (const invalid of [
      "[@bad](subagent://codexhost.codex/m/%ZZ)",
      "[@bad](subagent://codexhost.codex/t/bad%00space)",
      "[@bad](subagent://codexhost.codex/x/unknown)",
    ]) {
      expect(stripDelegationMentions(invalid)).toEqual({ text: invalid, mentions: [] });
    }

    // Verified footer with explicit Model and Thinking round-trips for display and edit.
    const dualFooter = [
      "[codexhost delegation] The user mentioned @Claude Code · Opus 5.5 · Extra High (Harness `claude-code`, Model `claude-opus-4-6`, Thinking `xhigh`), @Claude Code · Sonnet 4.6 · Medium (Harness `claude-code`, Model `claude-sonnet-4-6`, Thinking `medium`).",
      "Use the codexhost-delegation skill to delegate this request to each mentioned Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.",
      EXPLICIT_DELEGATION_CONFIG_GUIDANCE,
    ].join(" ");
    const dualPrompt = `让 @Claude Code · Opus 5.5 · Extra High 审架构，让 @Claude Code · Sonnet 4.6 · Medium 补单测\n\n${dualFooter}`;
    expect(parseDelegationMentionFooter(dualPrompt)).toEqual({
      request:
        "让 @Claude Code · Opus 5.5 · Extra High 审架构，让 @Claude Code · Sonnet 4.6 · Medium 补单测",
      mentions: [
        {
          harnessId: "claude-code",
          model: "claude-opus-4-6",
          thinking: "xhigh",
          label: "Claude Code · Opus 5.5 · Extra High",
        },
        {
          harnessId: "claude-code",
          model: "claude-sonnet-4-6",
          thinking: "medium",
          label: "Claude Code · Sonnet 4.6 · Medium",
        },
      ],
    });
    expect(restoreDelegationMentionCarriersForEdit(dualPrompt)).toBe(
      `让 ${opusMention} 审架构，让 ${sonnetMention} 补单测`,
    );
  });

  it("disambiguates colliding sanitized model labels and validates config suffixes", () => {
    // Models whose raw labels collide directly or after bracket/paren sanitization get unique labels.
    expect(
      disambiguateDelegationModelLabels([
        { ref: "provider-a/m1", label: "Model A (1m)" },
        { ref: "provider-b/m2", label: "Model A [1m]" },
        { ref: "provider-c/m3", label: "Unique Model" },
      ]),
    ).toEqual([
      { ref: "provider-a/m1", label: "Model A (1m) · provider-a/m1" },
      { ref: "provider-b/m2", label: "Model A [1m] · provider-b/m2" },
      { ref: "provider-c/m3", label: "Unique Model" },
    ]);

    // Adversarial refs whose sanitized forms still collide fall back to ordinal suffixes
    // without colliding with another entry that already uses `#2`.
    const adversarial = disambiguateDelegationModelLabels([
      { ref: "p/a(1)", label: "Same" },
      { ref: "p/a[1]", label: "Same" },
      { ref: "z", label: "Same · p/a 1 #2" },
    ]);
    expect(adversarial).toEqual([
      { ref: "p/a(1)", label: "Same · p/a(1)" },
      { ref: "p/a[1]", label: "Same · p/a[1] #3" },
      { ref: "z", label: "Same · p/a 1 #2" },
    ]);
    expect(
      new Set(adversarial.map((item) => sanitizeDelegationMentionLabel(item.label))).size,
    ).toBe(3);

    // Valid vs invalid `/m/...` `/t/...` suffixes.
    expect(isValidDelegationMentionConfigSuffix("")).toBe(true);
    expect(isValidDelegationMentionConfigSuffix("/m/codex-alice%2Fgpt-5.4~fast/t/xhigh")).toBe(
      true,
    );
    expect(isValidDelegationMentionConfigSuffix("/m/%ZZ")).toBe(false);
    expect(isValidDelegationMentionConfigSuffix("/m/%60bad")).toBe(true);
    expect(isValidDelegationMentionConfigSuffix("/t/bad%20id")).toBe(true);
    for (const suffix of [
      "/t/raw id",
      "/t/%20",
      "/t/%C2%85",
      "/t/%ED%A0%80",
      "/t/" + "a".repeat(129),
    ]) {
      expect(isValidDelegationMentionConfigSuffix(suffix)).toBe(false);
    }
    expect(isValidDelegationMentionConfigSuffix("/x/unknown")).toBe(false);
  });
});

describe("Harness command carrier", () => {
  const link = (invocation: string) => `[@${invocation}](${harnessCommandMentionPath(invocation)})`;

  it("encodes invocations into a Desktop-restorable path", () => {
    expect(harnessCommandMentionPath("/review")).toBe("subagent://codexhost-command.review");
    expect(harnessCommandMentionPath("/frontend-design:frontend-design")).toBe(
      "subagent://codexhost-command.frontend-design%3Afrontend-design",
    );
    expect(harnessCommandMentionPath("/a(b)")).toBe("subagent://codexhost-command.a%28b%29");
    expect(() => harnessCommandMentionPath("/two words")).toThrow();
  });

  it("restores the chip as a leading command with the remaining text as arguments", () => {
    expect(restoreHarnessCommandMentions(`${link("/review")} PR 42`)).toBe("/review PR 42");
    expect(restoreHarnessCommandMentions(`${link("$build")} check  tests`)).toBe(
      "$build check  tests",
    );
    expect(restoreHarnessCommandMentions(`please ${link("/eli5")}  quantum`)).toBe(
      "/eli5 please quantum",
    );
    expect(restoreHarnessCommandMentions(link("/frontend-design:frontend-design"))).toBe(
      "/frontend-design:frontend-design",
    );
    expect(restoreHarnessCommandMentions(`${link("/a")} x ${link("/b")}`)).toBe("/a x");
  });

  it("restores every native Skill carrier in place", () => {
    expect(
      restoreHarnessCommandMentions(
        `use ${link("$build")} then ${link("$test")} and ${link("$build")} again`,
      ),
    ).toBe("use $build then $test and $build again");
    expect(restoreHarnessCommandMentions(`${link("$build")} ${link("$test")} check  tests`)).toBe(
      "$build $test check  tests",
    );
  });

  it("preserves internal spaces, tabs and code indentation in command arguments", () => {
    const argumentsText = "Review this:\n    const x =  1;\n\treturn x;\nname\t\tvalue";
    expect(restoreHarnessCommandMentions(`${link("/review")} ${argumentsText}`)).toBe(
      `/review ${argumentsText}`,
    );
    expect(
      restoreHarnessCommandMentions(`keep  these\tcolumns ${link("/review")}  and  these`),
    ).toBe("/review keep  these\tcolumns and  these");
    expect(
      restoreHarnessCommandMentions(
        `${link("/review")} first  block ${link("/other")} next\t\tblock`,
      ),
    ).toBe("/review first  block next\t\tblock");
  });

  it("leaves text without a command chip unchanged", () => {
    const text = "[@Claude Code](subagent://codexhost.claude-code) /usage";
    expect(restoreHarnessCommandMentions(text)).toBe(text);
    expect(stripDelegationMentions(`${link("/review")}`).mentions).toEqual([]);
  });

  it("extracts validated command references and ignores malformed or non-command links", () => {
    const first = link("/plan");
    const second = link("/frontend-design:frontend-design");
    const angle = `[@/a(b)](<${harnessCommandMentionPath("/a(b)")}>)`;
    const skillCmd = link("$build");
    const text = `Run ${first} then ${second}, ${angle}, and ${skillCmd}`;
    expect(harnessCommandReferences(text)).toEqual([
      {
        start: text.indexOf(first),
        end: text.indexOf(first) + first.length,
        invocation: "/plan",
        label: "/plan",
        text: first,
      },
      {
        start: text.indexOf(second),
        end: text.indexOf(second) + second.length,
        invocation: "/frontend-design:frontend-design",
        label: "/frontend-design:frontend-design",
        text: second,
      },
      {
        start: text.indexOf(angle),
        end: text.indexOf(angle) + angle.length,
        invocation: "/a(b)",
        label: "/a(b)",
        text: angle,
      },
      {
        start: text.indexOf(skillCmd),
        end: text.indexOf(skillCmd) + skillCmd.length,
        invocation: "$build",
        label: "$build",
        text: skillCmd,
      },
    ]);

    for (const invalid of [
      "[@/bad](subagent://codexhost-command.%E0%A4%A)",
      "[@/bad](subagent://codexhost-command.two%20words)",
      "[@/bad](subagent://codexhost-command.)",
      "[@/bad](subagent://codexhost-command.%2Fplan)",
      "[@/bad](<subagent://codexhost-command.plan)",
      "[@/bad](subagent://codexhost-command.plan>)",
      "[@/bad](<subagent://codexhost-command.plan>>)",
      "[@Antigravity](subagent://codexhost.antigravity)",
      "[/plan](https://example.com)",
    ]) {
      expect(harnessCommandReferences(invalid)).toEqual([]);
      expect(restoreHarnessCommandMentions(invalid)).toBe(invalid);
    }
  });

  it("handles unclosed prefixes, adjacent carriers, and large inputs in linear time without swallowing prose", () => {
    const plan = link("/plan");
    const review = link("/review");

    // Unclosed [@ prefix must not swallow prose before a following valid carrier.
    const withUnclosed = `[@unclosed prose ${plan}`;
    expect(harnessCommandReferences(withUnclosed)).toEqual([
      {
        start: withUnclosed.indexOf(plan),
        end: withUnclosed.length,
        invocation: "/plan",
        label: "/plan",
        text: plan,
      },
    ]);
    expect(restoreHarnessCommandMentions(withUnclosed)).toBe("/plan [@unclosed prose");

    // Adjacent carriers without whitespace both parse and restore cleanly.
    const adjacent = `${plan}${review}`;
    expect(harnessCommandReferences(adjacent).map((ref) => ref.invocation)).toEqual([
      "/plan",
      "/review",
    ]);
    expect(restoreHarnessCommandMentions(adjacent)).toBe("/plan");

    // Large adversarial unclosed prefixes stay linear (no O(n^2) backtracking).
    const adversarial = `${"[@".repeat(20_000)} ${plan}`;
    const startedAt = performance.now();
    const refs = harnessCommandReferences(adversarial);
    const elapsedMs = performance.now() - startedAt;
    expect(refs).toHaveLength(1);
    expect(refs[0]?.invocation).toBe("/plan");
    expect(elapsedMs).toBeLessThan(250);
  });
});
