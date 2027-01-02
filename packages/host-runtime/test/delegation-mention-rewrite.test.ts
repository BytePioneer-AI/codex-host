import { describe, expect, it } from "vitest";
import {
  EXPLICIT_DELEGATION_CONFIG_GUIDANCE,
  formatDelegationMentionLink,
  parseDelegationMentionFooter,
  restoreDelegationMentionCarriersForEdit,
} from "@codexhost/shared-contracts";

import {
  attachDelegationSkillInput,
  extractThreadReferencesFromInput,
  rewriteDelegationMentionInput,
  rewriteDelegationMentionText,
} from "../src/delegation-mention-rewrite.js";

const skill = {
  name: "codexhost-delegation",
  path: "/home/u/.agents/skills/codexhost-delegation/SKILL.md",
};
const link = "[@Claude Code](subagent://codexhost.claude-code)";

describe("delegation mention rewrite", () => {
  it("forwards native input untouched without a carrier", () => {
    expect(rewriteDelegationMentionInput([{ type: "text", text: "hello" }], skill)).toBeNull();
  });

  it("replaces the carrier, adds an explicit instruction and the native Skill item", () => {
    const image = { type: "localImage", path: "/tmp/a.png" };
    const rewritten = rewriteDelegationMentionInput(
      [{ type: "text", text: `${link} review this change` }, image],
      skill,
    );
    expect(rewritten).toHaveLength(3);
    const [text, second, third] = rewritten ?? [];
    expect(second).toEqual(image);
    expect(third).toEqual({ type: "skill", ...skill });
    const body = (text as { text: string }).text;
    expect(body.startsWith("@Claude Code review this change\n\n[codexhost delegation]")).toBe(true);
    expect(body).toContain("Harness `claude-code`");
    expect(body).not.toContain("subagent://");
  });

  it("falls back to the text instruction when the managed Skill is unavailable", () => {
    const rewritten = rewriteDelegationMentionInput([{ type: "text", text: link }], null);
    expect(rewritten).toHaveLength(1);
    expect((rewritten?.[0] as { text: string }).text).toMatch(
      /^@Claude Code\n\n\[codexhost delegation\]/u,
    );
  });

  it("appends one ordered hint for multiple Roles, including a deleted Role", () => {
    const research = "[@调研员](subagent://codexhost-role/researcher)";
    const review = "[@审查官](subagent://codexhost-role/reviewer)";
    const resolver = (slug: string) =>
      slug === "researcher" ? "Verify primary sources" : undefined;
    const first = `First ask ${research}.`;
    const second = `Then ${review}, using ${research}'s results.`;
    const rewritten = rewriteDelegationMentionInput(
      [
        { type: "text", text: first },
        { type: "text", text: second },
      ],
      skill,
      resolver,
    );
    expect(rewritten?.[0]).toMatchObject({ text: "First ask @调研员." });
    const body = (rewritten?.[1] as { text: string }).text;
    expect(body).toContain("Then @审查官, using @调研员's results.");
    expect(body).toContain("Role `researcher`: Verify primary sources");
    expect(body).toContain("Role `reviewer`");
    expect(body).toContain("`delegate start --role researcher`, `delegate start --role reviewer`");
    expect(body.match(/\[codexhost delegation\]/gu)).toHaveLength(1);
    expect(body).toContain("respecting the user's requested order and dependencies");
    expect(rewritten?.[2]).toEqual({ type: "skill", ...skill });
  });

  it("does not attach the Skill twice", () => {
    const rewritten = rewriteDelegationMentionInput(
      [
        { type: "text", text: link },
        { type: "skill", ...skill },
      ],
      skill,
    );
    expect(rewritten?.filter((item) => (item as { type: string }).type === "skill")).toHaveLength(
      1,
    );
  });

  it("rewrites External Harness text", () => {
    const text = rewriteDelegationMentionText(`${link} fix the test`);
    expect(text).toContain("@Claude Code fix the test");
    expect(text).toContain("codexhost-delegation");
    expect(text).toContain("through the executable in CODEXHOST_CLI_PATH");
    expect(text).not.toContain("`codexhost delegate");
    expect(rewriteDelegationMentionText("plain")).toBe("plain");
  });

  it("rewrites remote host+Harness, host-only, and mixed local/remote mentions distinctly", () => {
    const remoteSpecific =
      "[@Mac Studio · Claude Code](subagent://codexhost-remote/remote-peer%3Apeer-studio/claude-code)";
    const remoteHostOnly = "[@Home Mini](subagent://codexhost-remote/remote-peer%3Apeer-home)";

    const specificRewritten = rewriteDelegationMentionInput(
      [{ type: "text", text: `${remoteSpecific} run tests` }],
      skill,
    );
    const specificBody = (specificRewritten?.[0] as { text: string }).text;
    expect(specificBody).toContain("@Mac Studio · Claude Code run tests");
    expect(specificBody).toContain("remote Host `remote-peer:peer-studio`, Harness `claude-code`");
    expect(specificBody).toContain(
      "delegate start --host <hostId> --harness <id> --cwd <remote-path>",
    );
    expect(specificBody).toContain("project list --host <hostId>");
    expect(specificBody).not.toContain("harness list --host <hostId>");
    expect(specificBody).not.toContain("subagent://");

    const hostOnlyBody = rewriteDelegationMentionText(`${remoteHostOnly} check disk space`);
    expect(hostOnlyBody).toContain("@Home Mini check disk space");
    expect(hostOnlyBody).toContain("remote Host `remote-peer:peer-home`, Harness unspecified");
    expect(hostOnlyBody).toContain("harness list --host <hostId>");
    expect(hostOnlyBody).toContain(
      "delegate start --host <hostId> --harness <id> --cwd <remote-path>",
    );

    const mixedRewritten = rewriteDelegationMentionInput(
      [{ type: "text", text: `${link} and ${remoteSpecific}` }],
      skill,
    );
    const mixedBody = (mixedRewritten?.[0] as { text: string }).text;
    expect(mixedBody).toContain("@Claude Code (Harness `claude-code`)");
    expect(mixedBody).toContain(
      "@Mac Studio · Claude Code (remote Host `remote-peer:peer-studio`, Harness `claude-code`)",
    );
    expect(mixedBody).toContain("For local targets, run `delegate start --harness <id>`.");
  });

  it("keeps same-name computers distinct across text blocks when editing", () => {
    const computer = (id: string, label = "PC") =>
      formatDelegationMentionLink({ hostId: `remote-peer:${id}`, computerUse: true, label });
    const result = rewriteDelegationMentionInput(
      ["one", "two"].map((id) => ({ type: "text", text: computer(id) })),
      skill,
    );
    const body = result?.map((item) => (item as { text: string }).text).join("\n\n");
    expect(restoreDelegationMentionCarriersForEdit(body!)).toBe(
      `${computer("one")}\n\n${computer("two", "PC · remote-peer:two")}`,
    );
  });

  it("turns a computer use mention into its own instruction and restores it for editing", () => {
    const computer = formatDelegationMentionLink({
      hostId: "remote-peer:peer-win",
      computerUse: true,
      label: "Win10 · Computer",
    });
    const remoteHostOnly = "[@Home Mini](subagent://codexhost-remote/remote-peer%3Apeer-home)";

    const only = rewriteDelegationMentionInput(
      [{ type: "text", text: `${computer} open Notepad` }],
      skill,
    );
    expect(only).toHaveLength(1);
    const onlyBody = (only?.[0] as { text: string }).text;
    expect(onlyBody).toContain("@Win10 · Computer open Notepad");
    expect(onlyBody).toContain("[codexhost computer use]");
    expect(onlyBody).toContain("only if you can confirm");
    expect(onlyBody).toContain("remote Host `remote-peer:peer-win`");
    expect(onlyBody).toContain("do not delegate this to another Agent");
    expect(onlyBody).not.toContain("[codexhost delegation]");
    expect(onlyBody).not.toContain("subagent://");
    expect(restoreDelegationMentionCarriersForEdit(onlyBody)).toBe(`${computer} open Notepad`);

    const request = `docs/@Home Mini.md ${computer} and ${remoteHostOnly} compare`;
    const mixed = rewriteDelegationMentionInput([{ type: "text", text: request }], skill);
    expect(mixed).toHaveLength(2);
    const mixedBody = (mixed?.[0] as { text: string }).text;
    expect(mixedBody).toContain("[codexhost computer use]");
    expect(mixedBody).toContain("[codexhost delegation]");
    expect(restoreDelegationMentionCarriersForEdit(mixedBody)).toBe(request);
  });

  it.each([
    ["中文=高,thinking=true", "`中文=高,thinking=true`"],
    ["a`b``c", "```a`b``c```"],
    ["`开头", "`` `开头 ``"],
    ["结尾``", "``` 结尾`` ```"],
    ["`", "`` ` ``"],
    ["  两侧  ", "`   两侧   `"],
    [" 左", "` 左`"],
    ["右 ", "`右 `"],
  ])("preserves Model and Thinking %j in CommonMark code spans and edit carriers", (id, span) => {
    const local = { harnessId: "pi", label: "Pi", model: id, thinking: id };
    const remote = { ...local, hostId: "remote-peer:studio", label: "Studio" };
    const request = [local, remote].map(formatDelegationMentionLink).join(" and ");
    const rewritten = rewriteDelegationMentionText(request);
    expect(rewritten).toContain(`, Model ${span}, Thinking ${span})`);
    expect(parseDelegationMentionFooter(rewritten)?.mentions).toEqual([local, remote]);
    expect(restoreDelegationMentionCarriersForEdit(rewritten)).toBe(request);
  });

  it("preserves multiple distinct Model/Thinking configs on the same Harness and instructs exact flags with no silent fallback", () => {
    const opus = formatDelegationMentionLink({
      harnessId: "claude-code",
      model: "claude-opus-4-6",
      thinking: "xhigh",
      label: "Claude Code · Opus 5.5 · Extra High",
    });
    const sonnet = formatDelegationMentionLink({
      harnessId: "claude-code",
      model: "claude-sonnet-4-6",
      thinking: "medium",
      label: "Claude Code · Sonnet 4.6 · Medium",
    });
    const remotePi = formatDelegationMentionLink({
      hostId: "remote-peer:peer-studio",
      harnessId: "pi",
      model: "codex-alice/gpt-5.4~fast",
      label: "Mac Studio · Pi · GPT-5.4 · Fast",
    });

    const localRewritten = rewriteDelegationMentionInput(
      [
        { type: "text", text: `First ask ${opus} to review architecture.` },
        { type: "text", text: `Then ask ${sonnet} to add unit tests.` },
      ],
      skill,
    );
    expect(localRewritten).toHaveLength(3);
    expect((localRewritten?.[0] as { text: string }).text).toBe(
      "First ask @Claude Code · Opus 5.5 · Extra High to review architecture.",
    );
    const localBody = (localRewritten?.[1] as { text: string }).text;
    expect(localBody).toContain(
      "@Claude Code · Opus 5.5 · Extra High (Harness `claude-code`, Model `claude-opus-4-6`, Thinking `xhigh`)",
    );
    expect(localBody).toContain(
      "@Claude Code · Sonnet 4.6 · Medium (Harness `claude-code`, Model `claude-sonnet-4-6`, Thinking `medium`)",
    );
    expect(localBody).toContain(EXPLICIT_DELEGATION_CONFIG_GUIDANCE);
    expect(localBody).not.toContain("subagent://");

    // Round-trip through shared-contracts footer parser and edit restoration.
    const singleText = rewriteDelegationMentionText(
      `Review ${opus} and ${sonnet} plus ${remotePi}`,
    );
    expect(singleText).toContain(
      "@Mac Studio · Pi · GPT-5.4 · Fast (remote Host `remote-peer:peer-studio`, Harness `pi`, Model `codex-alice/gpt-5.4~fast`)",
    );
    expect(singleText).toContain(EXPLICIT_DELEGATION_CONFIG_GUIDANCE);
    expect(parseDelegationMentionFooter(singleText)?.mentions).toEqual([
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
        hostId: "remote-peer:peer-studio",
        harnessId: "pi",
        model: "codex-alice/gpt-5.4~fast",
        label: "Mac Studio · Pi · GPT-5.4 · Fast",
      },
    ]);
    expect(restoreDelegationMentionCarriersForEdit(singleText)).toBe(
      `Review ${opus} and ${sonnet} plus ${remotePi}`,
    );
  });

  it("extracts thread:// references from text and mention items while ignoring malformed links", () => {
    expect(
      extractThreadReferencesFromInput([
        {
          type: "text",
          text:
            "Check [@A](thread://ext-1), thread://ext-2?hostId=remote-ssh-discovered%3Aubuntu., " +
            "[@B](<thread://ext-3?hostId=local>), https://example.com/thread://ignored, " +
            "thread://bad/path, thread://bad?hostId=%ZZ, thread://bad?hostId=a&extra=b",
        },
        {
          type: "mention",
          name: "A",
          path: "thread://ext-1",
        },
        {
          type: "mention",
          name: "MentionOnly",
          path: "thread://ext-4?hostId=remote-ssh-discovered%3Amac",
        },
        {
          type: "mention",
          name: "File",
          path: "/tmp/file.ts",
        },
      ]),
    ).toEqual([
      { threadId: "ext-1" },
      { threadId: "ext-2", hostId: "remote-ssh-discovered:ubuntu" },
      { threadId: "ext-3", hostId: "local" },
      { threadId: "ext-4", hostId: "remote-ssh-discovered:mac" },
    ]);
  });

  it("trims trailing prose punctuation on bare thread:// URIs while preserving Markdown link targets verbatim", () => {
    expect(
      extractThreadReferencesFromInput([
        {
          type: "text",
          text:
            "See thread://bare-bang! Did you read thread://bare-question? " +
            "Context: thread://bare-colon: And thread://bare-ssh?hostId=remote-ssh-discovered%3Aubuntu! " +
            "参考【thread://task-1】和「thread://task-2?hostId=local」的结论。 thread://colon?hostId=local: " +
            "Keep [Dot](thread://markdown.dot.) and [@Angle](<thread://markdown.angle.?hostId=local>). " +
            "[Child](thread://foo）bar?hostId=local) [Encoded](<thread://foo%EF%BC%89bar>), " +
            "[Explicit](thread://colon?hostId=local:) " +
            "thread://bad?hostId=local&extra=1",
        },
      ]),
    ).toEqual([
      { threadId: "bare-bang" },
      { threadId: "bare-question" },
      { threadId: "bare-colon" },
      { threadId: "bare-ssh", hostId: "remote-ssh-discovered:ubuntu" },
      { threadId: "task-1" },
      { threadId: "task-2", hostId: "local" },
      { threadId: "colon", hostId: "local" },
      { threadId: "markdown.dot." },
      { threadId: "markdown.angle.", hostId: "local" },
      { threadId: "foo）bar", hostId: "local" },
      { threadId: "foo）bar" },
      { threadId: "colon", hostId: "local:" },
    ]);
  });

  it("attaches the delegation Skill without altering existing items and avoids duplicates", () => {
    const input = [
      { type: "text", text: "See [@A](thread://ext-1)" },
      { type: "mention", name: "A", path: "thread://ext-1" },
    ];
    expect(attachDelegationSkillInput(input, skill)).toEqual([
      ...input,
      { type: "skill", ...skill },
    ]);
    expect(attachDelegationSkillInput(input, null)).toBeNull();
    expect(attachDelegationSkillInput([...input, { type: "skill", ...skill }], skill)).toBeNull();
  });
});
