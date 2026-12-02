import { GROUP_CONTEXT_MAX_BYTES } from "@codexhost/shared-contracts";
import { expect, it } from "vitest";
import { groupRosterFits, packGroupContext } from "../src/group-context-packer.js";
import { groupMember, groupMessage, groupRoom } from "./group-chat-fixture.js";

it("packs only unread public messages from other Threads and includes an escaped roster on version change", () => {
  const self = groupMember("pi", { lastDeliveredSeq: 2 });
  const other = groupMember("other", {
    displayName: '<Other & "Co">',
    note: 'line\n"quote"',
    status: "muted",
  });
  const room = groupRoom([self, other, groupMember("removed", { status: "removed" })], {
    title: 'Room "<&>',
  });
  const messages = [
    groupMessage(room.roomId, 2, "already read"),
    groupMessage(room.roomId, 3, "own output", {
      senderType: "agent",
      senderHandle: "pi",
      senderThreadId: self.threadId,
    }),
    groupMessage(room.roomId, 4, "<answer> & more", {
      senderType: "agent",
      senderHandle: "other",
      senderThreadId: other.threadId,
    }),
  ];
  const context = packGroupContext(room, self, messages);
  expect(context).toContain('room="Room &quot;&lt;&amp;&gt;"');
  expect(context).toContain('<roster version="1">');
  expect(context).toContain(`threadId="${self.threadId}" status="active" self="true"`);
  expect(context).toContain(
    'displayName="&lt;Other &amp; &quot;Co&quot;&gt;" note="line&#10;&quot;quote&quot;"',
  );
  expect(context).toContain(
    '<msg seq="4" from="@other" sender_type="agent">&lt;answer&gt; &amp; more</msg>',
  );
  expect(context).not.toMatch(/removed|already read|own output|tool_call_id|reasoning_signature/u);
  expect(packGroupContext(room, { ...self, lastRosterVersion: 1 }, messages)).not.toContain(
    "<roster",
  );
});

it("keeps the newest messages under the UTF-8 budget and indexes omitted history", () => {
  const self = groupMember("pi");
  const room = groupRoom([self]);
  const messages = ["一".repeat(5_000), "🌙".repeat(2_000), "latest"].map((text, i) =>
    groupMessage(room.roomId, i + 1, text),
  );
  const context = packGroupContext(room, self, messages);
  expect(Buffer.byteLength(context)).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_BYTES);
  expect(context).toContain(
    `Earlier messages (seq 1..1) omitted; run "$CODEXHOST_CLI_PATH" group read ${room.roomId} --from 1 --to 1 --format text`,
  );
  expect(context).not.toContain('<msg seq="1"');
  expect(context).toContain("🌙".repeat(2_000));
  expect(context).toContain("latest</msg>");
});

it("truncates a single oversized latest message without splitting a UTF-8 character or XML escape", () => {
  const self = groupMember("pi");
  const room = groupRoom([self]);
  const context = packGroupContext(room, self, [
    groupMessage(room.roomId, 99, "🌙<&".repeat(5_000)),
  ]);
  expect(Buffer.byteLength(context)).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_BYTES);
  expect(context).toContain("seq 1..99) omitted");
  expect(context).toMatch(/🌙&lt;&amp;(?:🌙(?:&lt;)?)?… \[truncated\]<\/msg>/u);
  expect(context).not.toContain("�");
});

it("checks escaped header byte length across every member in groupRosterFits", () => {
  const plain = groupMember("plain", { displayName: "a".repeat(2_000) });
  const ampHeavy = groupMember("amp", { displayName: "&".repeat(1_800) });
  const room = groupRoom([plain, ampHeavy]);
  expect(groupRosterFits(room)).toBe(false);
});
