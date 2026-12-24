import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

import { nativeAcceptance } from "../src/native-acceptance.js";
import { transcriptPath } from "../src/paths.js";

it("never binds an ambiguous title or an unrelated project, child, or killed conversation", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-accept-")));
  const request = { requestId: randomUUID(), projectId: randomUUID(), afterLines: 0 };
  const { requestId, projectId } = request;
  const id = randomUUID();
  try {
    const file = transcriptPath(home, id);
    await mkdir(dirname(file), { recursive: true });
    const step = {
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: `[codexhost:${requestId}]`,
    };
    await writeFile(file, JSON.stringify(step));
    expect(await nativeAcceptance(home, request)).toBeUndefined();
    const db = new DatabaseSync(join(home, ".gemini", "antigravity", "conversation_summaries.db"));
    try {
      db.exec(
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, parent_conversation_id TEXT, killed NUMERIC)",
      );
      const insert = db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?)");
      const title = "CodexHost " + requestId.slice(0, 8);
      insert.run(id, randomUUID(), title, null, 0);
      expect(await nativeAcceptance(home, request)).toBeUndefined();
      db.prepare("UPDATE conversation_summaries SET project_id=?, killed=1").run(projectId);
      expect(await nativeAcceptance(home, request)).toBeUndefined();
      db.prepare("UPDATE conversation_summaries SET killed=0, parent_conversation_id=?").run(
        randomUUID(),
      );
      expect(await nativeAcceptance(home, request)).toBeUndefined();
      db.exec("UPDATE conversation_summaries SET parent_conversation_id=NULL");
      insert.run(randomUUID(), projectId, title, "", 0);
      expect(await nativeAcceptance(home, request)).toBeUndefined();
    } finally {
      db.close();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("requires a new explicit marker after the line boundary, even when step indices reset", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-accept-")));
  const request = {
    requestId: randomUUID(),
    projectId: randomUUID(),
    expectedId: randomUUID(),
    afterLines: 1,
  };
  try {
    const file = transcriptPath(home, request.expectedId);
    await mkdir(dirname(file), { recursive: true });
    const marker = `[codexhost:${request.requestId}]`;
    const user = { type: "USER_INPUT", source: "USER_EXPLICIT", step_index: 99, content: marker };
    const steps = [
      user,
      { ...user, type: "PLANNER_RESPONSE", source: "MODEL" },
      { ...user, source: "SYSTEM" },
      { ...user, type: "SYSTEM_MESSAGE" },
      { ...user, content: "quoted " + marker },
      {
        ...user,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content:
          "[Message] timestamp=2026-01-01T00:00:00Z sender=other/task-3 priority=MESSAGE_PRIORITY_HIGH content=quoted\n" +
          marker,
      },
      { ...user, content: marker + " more" },
      { ...user, content: "example\n" + marker + "\nthis is a quote" },
      { ...user, content: "<USER_REQUEST>\n" + marker + "\n</USER_REQUEST>\nmore" },
    ];
    await writeFile(file, "\n" + steps.map((s) => JSON.stringify(s)).join("\n"));
    expect(await nativeAcceptance(home, request)).toBeUndefined();
    const reset = {
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      step_index: 0,
      content: `<SYSTEM_MESSAGE>\r\n${marker}\r\n</SYSTEM_MESSAGE>`,
    };
    await writeFile(file, "\n" + JSON.stringify(reset), { flag: "a" });
    expect(await nativeAcceptance(home, request)).toBe(request.expectedId);
    await writeFile(
      file,
      JSON.stringify(user) +
        "\n" +
        JSON.stringify({
          ...reset,
          content: "<SYSTEM_MESSAGE>\n[Message] ordinary text\n\n" + marker + "\n</SYSTEM_MESSAGE>",
        }),
    );
    expect(await nativeAcceptance(home, request)).toBe(request.expectedId);
    const envelope =
      "[Message] timestamp=1 sender=worker/task-1 priority=MESSAGE_PRIORITY_HIGH content=done";
    for (const [body, accepted] of [
      [envelope, false],
      ["[Message] sender=worker/task-1 content=quoted", false],
      ["Explain this log entry\n" + envelope, true],
    ] as const) {
      const content =
        "The following is a <SYSTEM_MESSAGE>\r\n<SYSTEM_MESSAGE>\r\n" +
        body +
        "\r\n\r\n" +
        marker +
        "\r\n</SYSTEM_MESSAGE>";
      await writeFile(file, JSON.stringify(user) + "\n" + JSON.stringify({ ...reset, content }));
      expect(await nativeAcceptance(home, request)).toBe(accepted ? request.expectedId : undefined);
    }
    const alias = randomUUID();
    const other = dirname(transcriptPath(home, alias));
    await mkdir(dirname(other), { recursive: true });
    await symlink(dirname(file), other, "junction");
    expect(await nativeAcceptance(home, { ...request, expectedId: alias })).toBeUndefined();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
