import { describe, expect, it } from "vitest";

import {
  composeAnnotatedMessage,
  delegationMentionPath,
  parseAnnotatedMessage,
  remoteDelegationMentionPath,
  roleDelegationMentionPath,
  formatDelegationMentionLink,
  harnessCommandMentionPath,
  harnessCommandReferences,
  restoreHarnessCommandMentions,
  splitAnnotatedMessage,
  stripDelegationInstructionFooter,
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
});

describe("delegation instruction footer stripping", () => {
  it("strips single and multiple local Harness footers including legacy CLI wording", () => {
    const single =
      "@Claude Code review this change\n\n[codexhost delegation] The user mentioned @Claude Code (Harness `claude-code`). Use the codexhost-delegation skill to delegate this request to that Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.";
    expect(stripDelegationInstructionFooter(single)).toBe("@Claude Code review this change");

    const multi =
      "@Claude Code and @Grok compare options\n\n[codexhost delegation] The user mentioned @Claude Code (Harness `claude-code`), @Grok (Harness `grok`). Use the codexhost-delegation skill to delegate this request to each mentioned Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.";
    expect(stripDelegationInstructionFooter(multi)).toBe("@Claude Code and @Grok compare options");

    const legacy =
      "@Hermes 总结改动\n\n[codexhost delegation] The user mentioned @Hermes (Harness `hermes`). Use the codexhost-delegation skill to delegate this request to that Harness with `codexhost delegate start --harness <id>`, instead of doing the task yourself.";
    expect(stripDelegationInstructionFooter(legacy)).toBe("@Hermes 总结改动");
  });

  it("strips Role footers with and without descriptions, including punctuation inside descriptions", () => {
    const roleWithDesc =
      "@底层开发工程师 帮我优化性能\n\n[codexhost delegation] The user mentioned @底层开发工程师 (Role `core-engineer`: 负责 Rust, C++ (底层性能), `unsafe` 审计. 输出方案。). Use the codexhost-delegation skill to delegate this request to that target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself. For Role targets, run `delegate start --role core-engineer`, respecting the user's requested order and dependencies.";
    expect(stripDelegationInstructionFooter(roleWithDesc)).toBe("@底层开发工程师 帮我优化性能");

    const roleNoDesc =
      "@审查官 帮我看下这个 diff\n\n[codexhost delegation] The user mentioned @审查官 (Role `reviewer`). Use the codexhost-delegation skill to delegate this request to that target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself. For Role targets, run `delegate start --role reviewer`, respecting the user's requested order and dependencies.";
    expect(stripDelegationInstructionFooter(roleNoDesc)).toBe("@审查官 帮我看下这个 diff");

    const multiRoles =
      "First ask @调研员. Then @审查官.\n\n[codexhost delegation] The user mentioned @调研员 (Role `researcher`: Verify primary sources (docs, code)), @审查官 (Role `reviewer`). Use the codexhost-delegation skill to delegate this request to each mentioned target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself. For Role targets, run `delegate start --role researcher`, `delegate start --role reviewer`, respecting the user's requested order and dependencies.";
    expect(stripDelegationInstructionFooter(multiRoles)).toBe("First ask @调研员. Then @审查官.");
  });

  it("strips remote Host with Harness, remote Host-only, and mixed multi-target footers", () => {
    const remoteWithHarness =
      "@Mac Studio · Claude Code run tests\n\n[codexhost delegation] The user mentioned @Mac Studio · Claude Code (remote Host `remote-peer:peer-studio`, Harness `claude-code`). Use the codexhost-delegation skill to delegate this request to that target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself. For remote targets with a Harness, run `delegate start --host <hostId> --harness <id> --cwd <remote-path>` (use `project list --host <hostId>` first if the user did not specify a remote path).";
    expect(stripDelegationInstructionFooter(remoteWithHarness)).toBe(
      "@Mac Studio · Claude Code run tests",
    );

    const remoteHostOnly =
      "@Home Mini check disk space\n\n[codexhost delegation] The user mentioned @Home Mini (remote Host `remote-peer:peer-home`, Harness unspecified). Use the codexhost-delegation skill to delegate this request to that target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself. For remote targets without a specified Harness, inspect available Harnesses with `harness list --host <hostId>` to choose an appropriate Harness, then run `delegate start --host <hostId> --harness <id> --cwd <remote-path>` (use `project list --host <hostId>` first if the user did not specify a remote path).";
    expect(stripDelegationInstructionFooter(remoteHostOnly)).toBe("@Home Mini check disk space");

    const mixed =
      "@底层开发工程师 协调 @Mac Studio · Codex、@Home Mini 和 @Claude Code\n\n[codexhost delegation] The user mentioned @底层开发工程师 (Role `core-engineer`: 负责系统设计), @Mac Studio · Codex (remote Host `remote-peer:peer-studio`, Harness `codex`), @Home Mini (remote Host `remote-peer:peer-home`, Harness unspecified), @Claude Code (Harness `claude-code`). Use the codexhost-delegation skill to delegate this request to each mentioned target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself. For Role targets, run `delegate start --role core-engineer`, respecting the user's requested order and dependencies. For remote targets with a Harness, run `delegate start --host <hostId> --harness <id> --cwd <remote-path>` (use `project list --host <hostId>` first if the user did not specify a remote path). For remote targets without a specified Harness, inspect available Harnesses with `harness list --host <hostId>` to choose an appropriate Harness, then run `delegate start --host <hostId> --harness <id> --cwd <remote-path>` (use `project list --host <hostId>` first if the user did not specify a remote path). For local targets, run `delegate start --harness <id>`.";
    expect(stripDelegationInstructionFooter(mixed)).toBe(
      "@底层开发工程师 协调 @Mac Studio · Codex、@Home Mini 和 @Claude Code",
    );
  });

  it("cleanly composes with Response annotations when stripped before parsing annotations", () => {
    const annotations = [{ text: "selected snippet", annotation: "optimize this" }];
    const composed = composeAnnotatedMessage(annotations, "@底层开发工程师 帮我重构这段");
    const withFooter = `${composed}\n\n[codexhost delegation] The user mentioned @底层开发工程师 (Role \`core-engineer\`: 负责底层重构). Use the codexhost-delegation skill to delegate this request to that target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself. For Role targets, run \`delegate start --role core-engineer\`, respecting the user's requested order and dependencies.`;

    const stripped = stripDelegationInstructionFooter(withFooter);
    expect(stripped).toBe(composed);
    expect(parseAnnotatedMessage(stripped)).toEqual({
      annotations,
      body: "@底层开发工程师 帮我重构这段",
    });
    expect(splitAnnotatedMessage(stripped)).toEqual({
      annotations,
      body: "@底层开发工程师 帮我重构这段",
    });
  });

  it("preserves user prose discussing [codexhost delegation] or failing positive validation", () => {
    const cases = [
      // Plain discussion without trailing generated footer.
      "为什么用户气泡里会出现 [codexhost delegation] 这段提示？",
      // Pasted generated footer without matching @Label in request body.
      "下面这段提示词不该显示：\n\n[codexhost delegation] The user mentioned @Hermes (Harness `hermes`). Use the codexhost-delegation skill to delegate this request to that Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.",
      // Footer appears in the middle rather than at the tail.
      "@Hermes 看看这段：\n\n[codexhost delegation] The user mentioned @Hermes (Harness `hermes`). Use the codexhost-delegation skill to delegate this request to that Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.\n\n上面这段为什么泄露了？",
      // Non-matching tail wording.
      "@Hermes 帮我看看\n\n[codexhost delegation] The user mentioned @Hermes (Harness `hermes`). 这是我手写的一句说明。",
      // Singular target paired with plural wording.
      "@Claude Code review\n\n[codexhost delegation] The user mentioned @Claude Code (Harness `claude-code`). Use the codexhost-delegation skill to delegate this request to each mentioned Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.",
      // Mismatched Role slug between target list and CLI command clause.
      "@底层开发工程师 帮我看看\n\n[codexhost delegation] The user mentioned @底层开发工程师 (Role `core-engineer`). Use the codexhost-delegation skill to delegate this request to that target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself. For Role targets, run `delegate start --role other-role`, respecting the user's requested order and dependencies.",
      // Missing preceding request body (no \n\n separator).
      "[codexhost delegation] The user mentioned @Hermes (Harness `hermes`). Use the codexhost-delegation skill to delegate this request to that Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.",
    ];

    for (const text of cases) {
      expect(stripDelegationInstructionFooter(text)).toBe(text);
    }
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
