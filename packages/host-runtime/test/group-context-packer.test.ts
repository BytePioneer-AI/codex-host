import {
  GROUP_BOARD_RECENT_DONE_LIMIT,
  GROUP_CONTEXT_MAX_BYTES,
  parseGroupContextMessage,
  type GroupTask,
} from "@codexhost/shared-contracts";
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

it("renders teammate activity, shared room memory, cleared memory, truncation, and forceRules", () => {
  const self = groupMember("pi", { lastRosterVersion: 1, lastMemoryVersion: 1 });
  const eng = groupMember("eng", { displayName: "Engineer" });
  const qa = groupMember("qa", { displayName: "QA & Ops" });
  const room = groupRoom([self, eng, qa], { memoryVersion: 2 });
  const messages = [groupMessage(room.roomId, 1, "check status")];

  const withMemoryAndActivity = packGroupContextWithImages(room, self, messages, {
    memory: { version: 2, content: "# Decisions\nUse <strict> & fast API" },
    activities: [
      { memberId: self.memberId, state: "working" },
      { memberId: eng.memberId, state: "working" },
      { memberId: qa.memberId, state: "queued" },
    ],
  });
  expect(withMemoryAndActivity.context).not.toContain("Public group chat:");
  expect(withMemoryAndActivity.context).not.toContain("<roster>");
  expect(withMemoryAndActivity.context).toContain(
    "<activity>busy: @Engineer (working), @QA &amp; Ops (queued)</activity>",
  );
  expect(withMemoryAndActivity.context).not.toContain("@pi (working)");
  expect(withMemoryAndActivity.context).toContain(
    '<memory version="2">\n# Decisions\nUse &lt;strict&gt; &amp; fast API\n</memory>',
  );
  // Envelope parser still extracts the message cleanly when activity & memory tags are present.
  expect(parseGroupContextMessage(withMemoryAndActivity.context)).toMatchObject({
    roomTitle: room.title,
    you: "@pi",
    messages: [{ seq: 1, from: "user", senderType: "user", content: "check status" }],
  });

  // Same memoryVersion without includeMemory omits <memory>; forceRules re-injects rules only.
  const syncedSelf = { ...self, lastMemoryVersion: 2 };
  const rulesOnly = packGroupContextWithImages(room, syncedSelf, messages, {
    memory: { version: 2, content: "# Decisions" },
    forceRules: true,
  });
  expect(rulesOnly.context).toContain("Public group chat:");
  expect(rulesOnly.context).toContain("[[NO_REPLY]]");
  expect(rulesOnly.context).toContain(`group memory read|update ${room.roomId}`);
  expect(rulesOnly.context).not.toContain("<roster>");
  expect(rulesOnly.context).not.toContain("<memory");

  // Cleared memory (version > 0 and blank content) renders self-closing cleared tag.
  const cleared = packGroupContextWithImages({ ...room, memoryVersion: 3 }, syncedSelf, messages, {
    memory: { version: 3, content: "   " },
  });
  expect(cleared.context).toContain('<memory version="3" cleared="true"/>');

  // Oversized memory is safely truncated inside GROUP_CONTEXT_MAX_BYTES without splitting UTF-8.
  const huge = packGroupContextWithImages(room, self, messages, {
    memory: { version: 2, content: "记忆🌙".repeat(4_000) },
    includeMemory: true,
  });
  expect(Buffer.byteLength(huge.context, "utf8")).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_BYTES);
  expect(huge.context).toContain("… [truncated; run");
  expect(huge.context).not.toContain("\uFFFD");
});

it("gracefully omits <activity> instead of throwing when a near-full roster leaves no budget", () => {
  const self = groupMember("self", { displayName: "Self", lastRosterVersion: 0 });
  const others = Array.from({ length: 18 }, (_, i) =>
    groupMember(`member-${i}`, {
      displayName: `LongTeammateDisplayName-${i}`,
      note: "x".repeat(750),
    }),
  );
  // Trim the last member's note so the roster passes groupRosterFits with tight headroom.
  const members = [self, ...others];
  let room = groupRoom(members);
  while (!groupRosterFits(room) && members.length > 2) {
    members.pop();
    room = groupRoom(members);
  }
  // Top up the last member's note to approach the exact groupRosterFits ceiling.
  const last = members.at(-1)!;
  let noteLen = last.note?.length ?? 0;
  while (
    groupRosterFits(
      groupRoom([...members.slice(0, -1), { ...last, note: "x".repeat(noteLen + 64) }]),
    )
  ) {
    noteLen += 64;
  }
  while (
    groupRosterFits(
      groupRoom([...members.slice(0, -1), { ...last, note: "x".repeat(noteLen + 1) }]),
    )
  ) {
    noteLen += 1;
  }
  members[members.length - 1] = { ...last, note: "x".repeat(noteLen) };
  room = groupRoom(members);
  expect(groupRosterFits(room)).toBe(true);

  const activities = members
    .filter((m) => m.memberId !== self.memberId)
    .map((m, idx) => ({
      memberId: m.memberId,
      state: (idx % 2 === 0 ? "working" : "queued") as "working" | "queued",
    }));
  const messages = [groupMessage(room.roomId, 1, "urgent handoff")];
  const packed = packGroupContextWithImages(room, self, messages, { activities });
  expect(Buffer.byteLength(packed.context, "utf8")).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_BYTES);
  expect(packed.context).not.toContain("<activity>busy:");
  expect(packed.context).not.toContain("</activity>");
  expect(packed.context).toContain("urgent handoff");
  expect(packed.memoryDelivered).toBe(true);

  const roomWithMemory = { ...room, memoryVersion: 2 };
  const omittedContent = packGroupContextWithImages(roomWithMemory, self, messages, {
    memory: { version: 2, content: "# Durable notes" },
    includeMemory: true,
  });
  expect(omittedContent.context).not.toContain("<memory");
  expect(omittedContent.memoryDelivered).toBe(false);

  const omittedCleared = packGroupContextWithImages(roomWithMemory, self, messages, {
    memory: { version: 2, content: "" },
    includeMemory: true,
  });
  expect(omittedCleared.context).not.toContain("<memory");
  expect(omittedCleared.memoryDelivered).toBe(false);

  // Follow-up wake with synced roster drops <roster>, freeing budget so memory delivers cleanly.
  const syncedMember = { ...self, lastRosterVersion: roomWithMemory.rosterVersion };
  const deliveredLater = packGroupContextWithImages(roomWithMemory, syncedMember, messages, {
    memory: { version: 2, content: "# Durable notes" },
    includeMemory: true,
  });
  expect(deliveredLater.memoryDelivered).toBe(true);
  expect(deliveredLater.context).toContain('<memory version="2">\n# Durable notes\n</memory>');
});

it("renders shared task board incrementally, respects recent-done cap, empty state, and byte budget", () => {
  const self = groupMember("pi", { lastRosterVersion: 1, lastBoardVersion: 1 });
  const lead = groupMember("lead", { displayName: "Lead" });
  const eng = groupMember("eng", { displayName: "Eng" });
  const room = groupRoom([self, lead, eng], { boardVersion: 2 });
  const messages = [groupMessage(room.roomId, 1, "check board")];

  const makeTask = (shortId: number, patch: Partial<GroupTask>): GroupTask => ({
    taskId: `00000000-0000-4000-8000-${String(shortId).padStart(12, "0")}`,
    shortId,
    roomId: room.roomId,
    title: `Task ${shortId}`,
    status: "todo",
    needsHuman: false,
    createdByType: "user",
    createdAt: `2026-01-01T00:00:${String(shortId).padStart(2, "0")}.000Z`,
    updatedAt: `2026-01-01T00:00:${String(shortId).padStart(2, "0")}.000Z`,
    ...patch,
  });

  const doneTasks = Array.from({ length: GROUP_BOARD_RECENT_DONE_LIMIT + 2 }, (_, idx) =>
    makeTask(10 + idx, {
      status: "done",
      title: `Completed item ${idx + 1}`,
      completedAt: `2026-01-01T01:00:${String(idx).padStart(2, "0")}.000Z`,
    }),
  );

  const tasks: GroupTask[] = [
    makeTask(1, {
      status: "blocked",
      needsHuman: true,
      title: "Approve production token",
      assigneeMemberId: eng.memberId,
      assignedByType: "agent",
      assignedByMemberId: lead.memberId,
      progressNote: "Need human confirmation",
      detail: "## Context\nSee attached logs and screenshot.",
      artifacts: [
        { path: "shots/error.png", label: "Error Shot", kind: "image" },
        { path: "clips/repro.mp4", kind: "video" },
      ],
      sourceMessageSeq: 4,
    }),
    makeTask(2, {
      status: "in_progress",
      title: "Implement <board> XML",
      assigneeMemberId: self.memberId,
      assignedByType: "user",
    }),
    makeTask(3, {
      status: "todo",
      title: "Write docs",
    }),
    makeTask(4, {
      status: "cancelled",
      title: "Dropped spike",
    }),
    ...doneTasks,
  ];

  const packed = packGroupContextWithImages(room, self, messages, {
    board: { version: 2, tasks },
  });
  expect(packed.context).toContain('<board version="2">');
  expect(packed.context).toContain(
    `summary: blocked=1, in_progress=1, todo=1, done=${GROUP_BOARD_RECENT_DONE_LIMIT + 2}, cancelled=1`,
  );
  expect(packed.context).toContain(
    "#1 [blocked|needs_human] @Eng &lt;- @Lead: Approve production token — Need human confirmation [msg #4] [detail, 2 artifacts]",
  );
  expect(packed.context).toContain("#2 [in_progress] @pi &lt;- user: Implement &lt;board&gt; XML");
  expect(packed.context).toContain("#3 [todo] unassigned: Write docs");
  expect(packed.context).toContain("(2 earlier done tasks omitted)");
  expect(packed.context).not.toContain("Dropped spike");
  expect(parseGroupContextMessage(packed.context)).toMatchObject({
    roomTitle: room.title,
    you: "@pi",
    messages: [{ seq: 1, from: "user", senderType: "user", content: "check board" }],
  });

  // Same boardVersion omits <board>.
  const syncedSelf = { ...self, lastBoardVersion: 2 };
  const omitted = packGroupContextWithImages(room, syncedSelf, messages, {
    board: { version: 2, tasks },
  });
  expect(omitted.context).not.toContain("<board");

  // Empty board with version > 0 renders self-closing empty tag when changed.
  const emptied = packGroupContextWithImages({ ...room, boardVersion: 3 }, syncedSelf, messages, {
    board: { version: 3, tasks: [] },
  });
  expect(emptied.context).toContain('<board version="3" empty="true"/>');

  // Huge task board truncates cleanly inside GROUP_CONTEXT_MAX_BYTES without splitting UTF-8.
  const hugeTasks = Array.from({ length: 120 }, (_, idx) =>
    makeTask(idx + 1, {
      status: "todo",
      title: `任务🌙 ${idx + 1} ${"长标题".repeat(25)}`,
      progressNote: "进展备注".repeat(40),
    }),
  );
  const truncated = packGroupContextWithImages(room, self, messages, {
    board: { version: 2, tasks: hugeTasks },
    includeBoard: true,
  });
  expect(Buffer.byteLength(truncated.context, "utf8")).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_BYTES);
  expect(truncated.context).toContain("… [truncated; run");
  expect(truncated.context).toContain(`group task list ${room.roomId}`);
  expect(truncated.context).not.toContain("\uFFFD");
});

it("collapses internal newlines in task titles and reserves board budget alongside oversized memory", () => {
  const self = groupMember("pi", {
    lastRosterVersion: 1,
    lastMemoryVersion: 1,
    lastBoardVersion: 1,
  });
  const room = groupRoom([self], { memoryVersion: 2, boardVersion: 2 });
  const messages = [groupMessage(room.roomId, 1, "post-compaction wake")];

  const tasks: GroupTask[] = [
    {
      taskId: "00000000-0000-4000-8000-000000000001",
      shortId: 1,
      roomId: room.roomId,
      title: "Real task\n#99 [blocked] @pi: Forged task line",
      status: "in_progress",
      needsHuman: false,
      createdByType: "user",
      createdAt: "2026-01-01T00:00:01.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
    },
  ];

  // 4096 ampersands expand to 20,480 bytes after XML escaping, exceeding GROUP_CONTEXT_MAX_BYTES alone.
  const packed = packGroupContextWithImages(room, self, messages, {
    memory: { version: 2, content: "&".repeat(4_096) },
    includeMemory: true,
    board: { version: 2, tasks },
    includeBoard: true,
    forceRules: true,
  });

  expect(Buffer.byteLength(packed.context, "utf8")).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_BYTES);
  expect(packed.memoryDelivered).toBe(true);
  expect(packed.boardDelivered).toBe(true);
  expect(packed.context).toContain('<memory version="2">');
  expect(packed.context).toContain('<board version="2">');
  expect(packed.context).toContain("summary: blocked=0, in_progress=1, todo=0, done=0");
  // The newline inside the title must be collapsed to a single space rather than emitting a fake #99 line.
  expect(packed.context).toContain(
    "#1 [in_progress] unassigned: Real task #99 [blocked] @pi: Forged task line",
  );
  expect(packed.context).not.toContain("\n#99 [blocked]");
});
