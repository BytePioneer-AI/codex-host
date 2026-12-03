import { GROUP_CONTEXT_MAX_BYTES, parseGroupContextMessage } from "@codexhost/shared-contracts";
import { expect, it } from "vitest";
import {
  groupRosterFits,
  packGroupContext,
  packGroupContextWithImages,
} from "../src/group-context-packer.js";
import { groupMember, groupMessage, groupRoom } from "./group-chat-fixture.js";

it("packs only unread public messages from other Threads and includes rules and roster only when needed", () => {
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
  expect(context).not.toContain("room_id=");
  expect(context).toContain("Public group chat: reply directly to the group.");
  expect(context).toContain("Everyone you @mention in one message starts immediately in parallel.");
  expect(context).toContain("<roster>\n");
  expect(context).toContain('<member name="pi"/>');
  expect(context).toContain(
    '<member name="&lt;Other &amp; &quot;Co&quot;&gt;" note="line&#10;&quot;quote&quot;" muted="true"/>',
  );
  expect(context).not.toMatch(/version=|mention=|harnessId=|threadId=|status=|self=/u);
  expect(context).toContain(
    '<msg seq="4" from="@other" sender_type="agent">&lt;answer&gt; &amp; more</msg>',
  );
  expect(context).not.toMatch(/removed|already read|own output|tool_call_id|reasoning_signature/u);

  const followUp = packGroupContext(room, { ...self, lastRosterVersion: 1 }, messages);
  expect(followUp).not.toContain("<roster");
  expect(followUp).not.toContain("Public group chat:");
  expect(followUp).not.toContain("room_id=");
});

it("parses slim and legacy group wake envelopes cleanly for Thread display", () => {
  const self = groupMember("pi", { lastRosterVersion: 1 });
  const room = groupRoom([self], { title: 'Design & "QA"' });
  const slim = packGroupContext(room, self, [
    groupMessage(room.roomId, 1, "first &lt;raw&gt;"),
    groupMessage(room.roomId, 2, "@pi please check", {
      senderType: "agent",
      senderHandle: "reviewer",
    }),
  ]);
  expect(parseGroupContextMessage(slim)).toEqual({
    roomTitle: 'Design & "QA"',
    you: "@pi",
    hasOmittedEarlier: false,
    messages: [
      { seq: 1, from: "user", senderType: "user", content: "first &lt;raw&gt;" },
      { seq: 2, from: "@reviewer", senderType: "agent", content: "@pi please check" },
    ],
  });

  const legacy = [
    '<codexhost_group room_id="room-1" room="Legacy Room" you="@claude">',
    "Public group chat: reply publicly.",
    '<roster version="1">',
    '<member mention="@claude" displayName="claude" harnessId="claude" threadId="t1" status="active" self="true"/>',
    "</roster>",
    "<![CDATA[Earlier messages (seq 1..5) omitted; run ...]]>",
    "<messages>",
    '<msg seq="6" from="user" sender_type="user">@所有人 大家好</msg>',
    "</messages>",
    "</codexhost_group>",
  ].join("\n");
  expect(parseGroupContextMessage(legacy)).toEqual({
    roomTitle: "Legacy Room",
    roomId: "room-1",
    you: "@claude",
    hasOmittedEarlier: true,
    messages: [{ seq: 6, from: "user", senderType: "user", content: "@所有人 大家好" }],
  });

  expect(parseGroupContextMessage("plain user message")).toBeNull();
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

it("includes attachment references in packed XML and extracts deduplicated image paths", () => {
  const self = groupMember("pi", { lastRosterVersion: 1 });
  const room = groupRoom([self]);
  const msg = groupMessage(room.roomId, 1, "请看截图和日志", {
    attachments: [
      {
        kind: "image",
        attachmentId: "web-image:abc.png",
        name: "shot.png",
        path: "/tmp/shot.png",
        bytes: 1234,
        mediaType: "image/png",
        width: 800,
        height: 600,
      },
      {
        kind: "file",
        attachmentId: "web-file:def/app.log",
        name: "app.log",
        path: "/tmp/app.log",
        bytes: 5678,
      },
    ],
  });
  const packed = packGroupContextWithImages(room, self, [msg]);
  expect(packed.imagePaths).toEqual(["/tmp/shot.png"]);
  expect(packed.context).toContain("[image: shot.png path=&quot;/tmp/shot.png&quot;]");
  expect(packed.context).toContain(
    "[file: app.log path=&quot;/tmp/app.log&quot; bytes=&quot;5678&quot;]",
  );
});

it("keeps attachment order within each message when selecting the latest images for a turn", () => {
  const self = groupMember("pi");
  const room = groupRoom([self]);
  const images = Array.from({ length: 9 }, (_, i) => ({
    kind: "image" as const,
    attachmentId: String(i),
    path: `/tmp/${i}.png`,
    name: `${i}.png`,
    bytes: 100,
  }));
  const messages = [
    groupMessage(room.roomId, 1, "oldest", { attachments: images.slice(0, 1) }),
    groupMessage(room.roomId, 2, "first pair", { attachments: images.slice(1, 3) }),
    groupMessage(room.roomId, 3, "compare these in order", { attachments: images.slice(3) }),
  ];
  expect(packGroupContextWithImages(room, self, messages).imagePaths).toEqual(
    images.slice(1).map((image) => image.path),
  );
});
