import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, mkdir, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { connect } from "../src/bridge.js";
import { dispatchBoundary, findSource, visibleHistory } from "../src/native-import.js";
import { dataRoot, transcriptPath } from "../src/paths.js";
import { DesktopAdapter } from "../src/plugin.js";

it("keeps the latest terminal usage and projects each streamed tool call once", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-import-")));
  try {
    const id = randomUUID();
    const file = transcriptPath(home, id);
    await mkdir(dirname(file), { recursive: true });
    const input = { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "ask" };
    const planner = {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "RUNNING",
      input_tokens: 8,
      output_tokens: 1,
      tool_calls: [{ name: "search", id: "one" }, { name: "read" }],
    };
    const rows = [input, planner];
    await writeFile(file, rows.map((s) => JSON.stringify(s)).join("\n"));
    const [pending] = await visibleHistory(home, id);
    expect.soft(pending?.requests).toBeUndefined();
    expect.soft(pending?.incompleteUsage).toBe(true);
    const done = {
      ...planner,
      status: "DONE",
      output_tokens: 6,
      tool_calls: [...planner.tool_calls, { name: "read" }],
    };
    await writeFile(
      file,
      [
        ...rows,
        done,
        { ...done, output_tokens: 7, tool_calls: [{ name: "search", id: "two" }] },
        { ...done, step_index: 2, tool_calls: [{ name: "read" }] },
      ]
        .map((s) => JSON.stringify(s))
        .join("\n"),
    );
    const [final] = await visibleHistory(home, id);
    expect.soft(final?.requests).toEqual([
      { requestId: "step-0/0", inputTokens: 8, outputTokens: 7 },
      { requestId: "step-0/1", inputTokens: 8, outputTokens: 6 },
    ]);
    expect(final?.incompleteUsage).toBeUndefined();
    expect(final?.tools).toEqual(["search", "read", "read", "search", "read"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("keeps usage for both requests when a task wakes the planner with a reused step", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-meter-")));
  try {
    const id = randomUUID(),
      file = transcriptPath(home, id);
    await mkdir(dirname(file), { recursive: true });
    const task = id + "/task-1";
    const first = {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "first",
      created_at: "2026-01-01T00:00:00Z",
      input_tokens: 4,
      output_tokens: 2,
    };
    const initial = [
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "ask" },
      {
        step_index: 1,
        type: "GENERIC",
        source: "MODEL",
        status: "RUNNING",
        content: "Tool is running as a background task with task id: " + task,
      },
      first,
      {
        step_index: 3,
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        status: "DONE",
        content:
          "[Message] timestamp=2026-01-01T00:00:01Z sender=" +
          task +
          ' priority=MESSAGE_PRIORITY_HIGH content=Task id "' +
          task +
          '" finished with result:\nOK',
      },
    ];
    const read = async (...extra: object[]) => {
      await writeFile(file, [...initial, ...extra].map((s) => JSON.stringify(s)).join("\n"));
      return (await visibleHistory(home, id))[0];
    };
    const revised = { ...first, output_tokens: 3 };
    expect
      .soft((await read(revised))?.requests)
      .toEqual([{ requestId: "step-0/0", inputTokens: 4, outputTokens: 3 }]);
    const next = {
      ...first,
      created_at: "2026-01-01T00:00:02Z",
      input_tokens: 8,
      output_tokens: 5,
      content: "second",
    };
    expect.soft((await read(revised, next))?.requests).toEqual([
      { requestId: "step-0/0", inputTokens: 4, outputTokens: 3 },
      { requestId: "step-0/1", inputTokens: 8, outputTokens: 5 },
    ]);
    expect
      .soft(
        (await read({ ...next, status: "RUNNING" }, next, { ...next, output_tokens: 6 }))?.requests,
      )
      .toEqual([
        { requestId: "step-0/0", inputTokens: 4, outputTokens: 2 },
        { requestId: "step-0/1", inputTokens: 8, outputTokens: 6 },
      ]);
    const unknown = await read({ ...next, created_at: undefined });
    expect.soft(unknown?.incompleteUsage).toBe(true);
    expect
      .soft(unknown?.requests)
      .toEqual([{ requestId: "step-0/0", inputTokens: 4, outputTokens: 2 }]);
    const late = await read(next, revised);
    expect.soft(late?.incompleteUsage).toBe(true);
    expect.soft(late?.requests).toEqual([
      { requestId: "step-0/0", inputTokens: 4, outputTokens: 2 },
      { requestId: "step-0/1", inputTokens: 8, outputTokens: 5 },
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("withholds an unfinished App turn from both imported and Sidecar snapshots", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-import-")));
  const adapter = new DesktopAdapter(
    { platform: "win32", environment: { USERPROFILE: home }, managedRemoteHost: false },
    async (...args) => ({
      ...(await connect(...args)),
      ping: async () => ({ rows: [{ id: "flash_lite", base: "flash_lite", label: "Lite" }] }),
    }),
  );
  try {
    const id = randomUUID();
    const requestId = randomUUID();
    const file = transcriptPath(home, id);
    const root = dataRoot(home);
    await mkdir(dirname(file), { recursive: true });
    await mkdir(join(root, "sessions"), { recursive: true });
    await mkdir(join(root, "completed"), { recursive: true });
    await writeFile(
      join(root, "sessions", id + ".json"),
      JSON.stringify({ cwd: home, turns: [{ requestId, text: "first" }] }),
    );
    await writeFile(
      join(root, "completed", requestId + ".json"),
      JSON.stringify({ conversationId: id, requestId, status: "succeeded", reply: "answer" }),
    );
    const clients = [await connect(home, home, id), await connect(home, home)];
    const input = { type: "USER_INPUT", source: "USER_EXPLICIT" };
    const model = { type: "PLANNER_RESPONSE", source: "MODEL" };
    const notice = (sender: string) => ({
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      status: "DONE",
      content: `[Message] timestamp=2026-01-15T00:00:00Z sender=${sender}/task-2 priority=MESSAGE_PRIORITY_HIGH content=progress`,
    });
    const rows: object[] = [
      { ...input, content: `first\n\n[codexhost:${requestId}]` },
      { ...model, status: "RUNNING" },
    ];
    const save = () =>
      writeFile(file, rows.map((s, step_index) => JSON.stringify({ ...s, step_index })).join("\n"));
    const first = { requestId, status: "succeeded", reply: "answer" };
    for (const step of [
      notice(id),
      { ...input, content: "second" },
      { ...model, status: "RUNNING", content: "partial" },
      { ...model, status: "DONE", tool_calls: [{ name: "read" }] },
      { type: "TOOL_RESULT", status: "DONE", content: "private" },
    ]) {
      rows.push(step);
      await save();
      for (const client of clients) expect(await client.history(id, home)).toMatchObject([first]);
    }
    rows.push({ ...model, status: "DONE", content: "intermediate" }, notice(randomUUID()));
    await save();
    for (const client of clients) {
      expect(await client.history(id, home)).toMatchObject([first, { reply: "intermediate" }]);
    }
    const resume = {
      kind: "resume",
      nativeRef: { harnessId: adapter.harnessId, nativeSessionId: id, formatVersion: 1 },
      cwd: home,
    } as const;
    const opened = await adapter.open(resume);
    if (!opened.ok) throw new Error("Could not resume session");
    const initial = await opened.value.readSnapshot();
    if (!initial.ok) throw new Error("Missing initial snapshot");
    const knownTurnRefs = initial.value.turns.map((turn) => turn.nativeTurnRef);
    expect(knownTurnRefs).toHaveLength(2);
    const busy = { ok: false, error: { code: "sessionBusy", retryable: true } };
    const tail = rows.length;
    for (const step of [
      { ...model, status: "RUNNING" },
      { ...model, status: "DONE", error: "transient", content: "progress" },
      { ...model, status: "DONE", tool_calls: {}, content: "progress" },
      { type: "TOOL_RESULT", status: "DONE" },
      { type: "GENERIC", source: "MODEL", status: "WAITING" },
      notice(id),
    ]) {
      rows[tail] = step;
      await save();
      expect(await opened.value.readSnapshot()).toMatchObject(busy);
      expect(await adapter.readSnapshot(resume)).toMatchObject(busy);
    }
    expect(await adapter.open({ ...resume, knownTurnRefs })).toMatchObject(busy);
    for (const client of clients) expect(await client.history(id, home)).toMatchObject([first]);
    rows.push(
      { ...model, status: "DONE", content: "finished" },
      { ...input, content: "stopped" },
      { ...model, status: "CANCELED" },
      { ...input, content: "errored" },
      { ...model, status: "ERROR" },
    );
    await save();
    for (const client of clients) {
      expect(await client.history(id, home)).toMatchObject([
        first,
        { status: "succeeded", text: "second", reply: "finished", tools: ["read"] },
        { status: "cancelled", text: "stopped" },
        { status: "failed", text: "errored" },
      ]);
    }
    for (const result of [await opened.value.readSnapshot(), await adapter.readSnapshot(resume)]) {
      if (!result.ok) throw new Error("Missing settled snapshot");
      expect(result.value.turns.slice(0, 2).map((turn) => turn.nativeTurnRef)).toEqual(
        knownTurnRefs,
      );
      expect(result.value.turns[1]?.items.at(-1)).toMatchObject({ item: { text: "finished" } });
    }
  } finally {
    await adapter.close();
    await rm(home, { recursive: true, force: true });
  }
});

it.each(["WAITING", "RUNNING", "task"] as const)(
  "withholds App progress until the %s work ends before history alignment or dispatch",
  async (kind) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "agd-work-")));
    try {
      const id = randomUUID();
      const file = transcriptPath(home, id);
      await mkdir(dirname(file), { recursive: true });
      const sender = id + "/task-1";
      const notification = (finished: boolean) => ({
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        content:
          "[Message] timestamp=2026-01-01T00:01:00Z sender=" +
          sender +
          " priority=MESSAGE_PRIORITY_HIGH content=" +
          (finished
            ? 'Task id "' + sender + '" finished with result:\nOK'
            : "Background command is still running after 20s: build"),
      });
      const tool = {
        type: kind === "RUNNING" ? "RUN_COMMAND" : "GENERIC",
        source: "MODEL",
        step_index: 1,
      };
      const model = { type: "PLANNER_RESPONSE", source: "MODEL" };
      const rows: object[] = [
        { type: "USER_INPUT", source: "USER_EXPLICIT", content: "manual" },
        { ...tool, status: kind === "task" ? "DONE" : kind },
        kind === "task" ? notification(false) : notification(true),
        { ...model, content: "intermediate" },
      ];
      const save = () =>
        writeFile(
          file,
          rows
            .map((row, step_index) => JSON.stringify({ step_index, status: "DONE", ...row }))
            .join("\n"),
        );
      const client = await connect(home, home, id);
      await save();
      expect.soft(await client.history(id, home)).toEqual([]);
      await expect
        .soft(client.history(id, home, "align"))
        .rejects.toMatchObject({ code: "sessionBusy" });
      await expect
        .soft(dispatchBoundary(home, id, false))
        .rejects.toMatchObject({ code: "sessionBusy" });
      rows.push(kind === "task" ? notification(true) : { ...tool, status: "DONE" }, {
        ...model,
        content: "finished",
      });
      await save();
      expect(await client.history(id, home, "align")).toMatchObject([
        { text: "manual", reply: "finished", status: "succeeded" },
      ]);
      await expect(dispatchBoundary(home, id, false)).resolves.toMatchObject({ afterStep: 5 });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

it("restores wrapped system prompts only with a matching Stop receipt", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-import-")));
  try {
    const id = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    const foreign = randomUUID();
    const file = transcriptPath(home, id);
    const completed = join(dataRoot(home), "completed");
    await mkdir(dirname(file), { recursive: true });
    await mkdir(completed, { recursive: true });
    for (const requestId of [first, second, foreign]) {
      await writeFile(
        join(completed, requestId + ".json"),
        JSON.stringify({
          requestId,
          conversationId: requestId === foreign ? randomUUID() : id,
          status: "succeeded",
          reply: "final",
        }),
      );
    }
    const system = { type: "SYSTEM_MESSAGE", source: "SYSTEM" };
    const response = { type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE" };
    const rows = [
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "before" },
      { ...response, content: "original" },
      { ...system, content: `<SYSTEM_MESSAGE>\n[codexhost:${foreign}]\n</SYSTEM_MESSAGE>` },
      { ...response, content: "unrelated", tool_calls: [{ name: "private" }] },
      {
        ...system,
        content:
          "<SYSTEM_MESSAGE>\n[Message] sender=other/task-3 content=quoted\n[codexhost:" +
          first +
          "]\n</SYSTEM_MESSAGE>",
      },
      { ...response, content: "unrelated", tool_calls: [{ name: "private" }] },
      { ...system, content: `<SYSTEM_MESSAGE>\n[codexhost:${first}]\n</SYSTEM_MESSAGE>` },
      { ...response, content: "progress", tool_calls: [{ name: "search" }] },
      {
        ...system,
        content: `<SYSTEM_MESSAGE>\r\nask\r\n\r\n[codexhost:${second}]\r\n</SYSTEM_MESSAGE>\r\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>`,
      },
      { ...response, content: "progress", input_tokens: 8, output_tokens: 3 },
    ];
    await writeFile(
      file,
      rows.map((s, step_index) => JSON.stringify({ ...s, step_index })).join("\n"),
    );
    const imported = await connect(home, home, id);
    expect(await imported.history(id, home)).toEqual([
      { requestId: "step-0", text: "before", reply: "original", status: "succeeded" },
      {
        requestId: first,
        text: "[Empty message]",
        reply: "final",
        status: "succeeded",
        tools: ["search"],
      },
      {
        requestId: second,
        text: "ask",
        reply: "final",
        status: "succeeded",
        requests: [{ requestId: second + "/0", inputTokens: 8, outputTokens: 3 }],
      },
    ]);
    const sessions = join(dataRoot(home), "sessions");
    await mkdir(sessions, { recursive: true });
    await writeFile(
      join(sessions, id + ".json"),
      JSON.stringify({
        cwd: home,
        turns: [
          { requestId: foreign, text: "unrelated" },
          { requestId: first, text: "original prompt" },
          { requestId: second, text: '[$ask](/demo/ask/SKILL.md "Read this skill")' },
        ],
      }),
    );
    expect((await imported.history(id, home)).map((turn) => turn.text)).toEqual([
      "before",
      "original prompt",
      '[$ask](/demo/ask/SKILL.md "Read this skill")',
    ]);
    const delayed = randomUUID();
    const prior = await imported.history(id, home, "align");
    const tail = [
      { ...system, content: "[codexhost:" + delayed + "]" },
      { ...response, status: "RUNNING", content: "partial" },
    ];
    await appendFile(
      file,
      tail
        .map((s, index) => "\n" + JSON.stringify({ ...s, step_index: rows.length + index }))
        .join(""),
    );
    expect(await imported.history(id, home)).toEqual(prior);
    await expect(imported.history(id, home, "align")).rejects.toMatchObject({
      code: "sessionBusy",
    });
    await writeFile(
      join(completed, delayed + ".json"),
      JSON.stringify({
        requestId: delayed,
        conversationId: id,
        status: "succeeded",
        reply: "done",
      }),
    );
    expect(await imported.history(id, home, "align")).toMatchObject([
      ...prior,
      { requestId: delayed, reply: "done" },
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("resumes an imported conversation only in its native workspace even when ping accepts both", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-import-")));
  const cwd = join(home, "project");
  const adapter = new DesktopAdapter(
    { platform: "win32", environment: { USERPROFILE: cwd }, managedRemoteHost: false },
    async (...args) => ({
      ...(await connect(...args)),
      ping: async () => ({ rows: [{ id: "flash_lite", base: "flash_lite", label: "Lite" }] }),
    }),
  );
  try {
    const id = randomUUID();
    const file = transcriptPath(home, id);
    const root = join(home, ".gemini", "antigravity");
    await mkdir(cwd);
    await mkdir(dirname(file), { recursive: true });
    await mkdir(join(root, "conversations"));
    await writeFile(join(root, "conversations", id + ".db"), "");
    await writeFile(
      file,
      JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "hi" }),
    );
    const db = new DatabaseSync(join(root, "conversation_summaries.db"));
    try {
      db.exec(
        "CREATE TABLE conversation_summaries(conversation_id,title,last_modified_time,workspace_uris,status,not_fully_idle,project_id,parent_conversation_id,killed,step_count)",
      );
      db.prepare(
        "INSERT INTO conversation_summaries VALUES (?, 'test', ?, ?, 'CASCADE_RUN_STATUS_IDLE', 0, ?, NULL, 0, 1)",
      ).run(id, Date.now(), JSON.stringify([pathToFileURL(cwd).href]), randomUUID());
    } finally {
      db.close();
    }
    const source = await findSource(home, id);
    if (!source) throw new Error("Missing import candidate");
    const resume = {
      kind: "resume" as const,
      nativeRef: source.nativeRef,
      environment: { USERPROFILE: home },
    };
    expect((await adapter.open({ ...resume, cwd })).ok).toBe(true);
    const snapshot = await adapter.readSnapshot({ ...resume, cwd });
    expect(snapshot).toMatchObject({
      ok: true,
      value: { turns: [{ input: [{ type: "text", text: "hi" }] }] },
    });
    const noProfile = new DesktopAdapter({
      platform: "win32",
      environment: {},
      managedRemoteHost: false,
    });
    try {
      expect(
        await noProfile.readSnapshot({
          nativeRef: source.nativeRef,
          cwd,
          environment: { HOME: home },
        }),
      ).toEqual(snapshot);
    } finally {
      await noProfile.close();
    }
    expect(await adapter.open({ ...resume, cwd: home })).toMatchObject({
      ok: false,
      error: { code: "sessionNotFound" },
    });
    // The App can start a turn after the Host opened this idle session.
    const opened = await adapter.open({ ...resume, cwd });
    if (!opened.ok) throw new Error("Could not resume Desktop session");
    const client = await connect(home, cwd, id);
    const busy = { ok: false, error: { code: "sessionBusy", retryable: true } };
    const summary = new DatabaseSync(join(root, "conversation_summaries.db"));
    try {
      summary.exec("UPDATE conversation_summaries SET not_fully_idle=1");
      expect(await client.history(id, cwd)).toEqual([]);
      expect.soft(await opened.value.readSnapshot()).toMatchObject(busy);
      expect(await adapter.readSnapshot({ ...resume, cwd })).toMatchObject(busy);
      for (const [status, flag] of [
        ["FUTURE", 0],
        ["IDLE", null],
      ] as const) {
        summary
          .prepare("UPDATE conversation_summaries SET status=?,not_fully_idle=?")
          .run("CASCADE_RUN_STATUS_" + status, flag);
        expect.soft((await findSource(home, id))?.candidate.running).toBeNull();
        expect.soft(await adapter.open({ ...resume, cwd })).toMatchObject(busy);
        expect.soft(await adapter.readSnapshot({ ...resume, cwd })).toMatchObject(busy);
      }
      summary.exec(
        "UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE',not_fully_idle=0",
      );
      expect(await adapter.readSnapshot({ ...resume, cwd })).toEqual(snapshot);
    } finally {
      summary.close();
    }
    // A planner can start before the next summary update.
    const planner = { step_index: 1, type: "PLANNER_RESPONSE", source: "MODEL" };
    await appendFile(file, "\n" + JSON.stringify({ ...planner, status: "RUNNING" }));
    expect(await client.history(id, cwd)).toEqual([]);
    expect.soft(await opened.value.readSnapshot()).toMatchObject(busy);
    expect.soft(await adapter.readSnapshot({ ...resume, cwd })).toMatchObject(busy);
    expect.soft(await adapter.open({ ...resume, cwd })).toMatchObject(busy);
    await appendFile(
      file,
      "\n" + JSON.stringify({ ...planner, status: "DONE", content: "answer" }),
    );
    expect((await adapter.open({ ...resume, cwd })).ok).toBe(true);
    if (!snapshot.ok) throw new Error("Missing initial snapshot");
    expect(await opened.value.readSnapshot()).toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            nativeTurnRef: snapshot.value.turns[0]!.nativeTurnRef,
            outcome: { status: "succeeded" },
          },
        ],
      },
    });
    // Host replaces its mappings with each successful snapshot, including
    // refreshes of an already open Session and detached reads after restart.
    const suffix = [
      { type: "USER_INPUT", source: "USER_EXPLICIT", step_index: 2, content: "next" },
      { ...planner, step_index: 3, status: "DONE", content: "ok" },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n");
    await appendFile(file, "\n" + suffix);
    const all = await opened.value.readSnapshot();
    expect(all).toMatchObject({
      ok: true,
      value: {
        turns: [
          { nativeTurnRef: { nativeTurnKey: "step-0" } },
          { nativeTurnRef: { nativeTurnKey: "step-2" } },
        ],
      },
    });
    for (const clipped of [suffix, ""]) {
      await writeFile(file, clipped);
      expect.soft(await opened.value.readSnapshot()).toMatchObject(busy);
      expect.soft(await adapter.readSnapshot({ ...resume, cwd })).toMatchObject(busy);
    }
  } finally {
    await adapter.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("matches idle summaries to logical steps across streamed updates and numbering resets", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-import-")));
  try {
    const id = randomUUID();
    const file = transcriptPath(home, id);
    await mkdir(dirname(file), { recursive: true });
    const db = new DatabaseSync(join(home, ".gemini", "antigravity", "conversation_summaries.db"));
    try {
      db.exec(
        "CREATE TABLE conversation_summaries(conversation_id,title,last_modified_time,workspace_uris,status,not_fully_idle,project_id,parent_conversation_id,killed,step_count)",
      );
      db.prepare(
        "INSERT INTO conversation_summaries VALUES (?, 'test', ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 0, ?, NULL, 0, 3)",
      ).run(id, Date.now(), randomUUID());
      const client = await connect(home, home, id);
      const input = { type: "USER_INPUT", source: "USER_EXPLICIT" };
      const model = { type: "PLANNER_RESPONSE", source: "MODEL", step_index: 1 };
      for (const step_index of [2, 0]) {
        const rows = [
          { ...input, step_index: 0, content: "first" },
          { ...model, status: "RUNNING" },
          { ...model, status: "DONE", content: "answer" },
          { ...input, step_index, content: "last" },
        ];
        await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n"));
        db.exec("UPDATE conversation_summaries SET step_count=2");
        expect((await client.history(id, home)).map((turn) => turn.text)).toEqual(["first"]);
        db.exec("UPDATE conversation_summaries SET step_count=3");
        expect((await client.history(id, home)).map((turn) => turn.text)).toEqual([
          "first",
          "last",
        ]);
        if (step_index === 0) {
          const answer = { ...model, status: "DONE", content: "last answer" };
          const save = (steps: object[]) =>
            writeFile(file, steps.map((s) => JSON.stringify(s)).join("\n"));
          db.exec("UPDATE conversation_summaries SET step_count=4");
          await save([...rows, answer]);
          expect(await client.history(id, home, "align")).toMatchObject([
            { requestId: "step-0", text: "first" },
            { requestId: "step-0-2", text: "last" },
          ]);
          // Removing the first turn must not reassign its Host key to the remaining one.
          for (const prefix of [[], [rows[2]!]]) {
            await save([...prefix, rows.at(-1)!, answer]);
            await expect(client.history(id, home, "align")).rejects.toMatchObject({
              code: "sessionBusy",
            });
          }
          // Previewing the visible suffix preserves its App turn key, but
          // the suffix cannot replace the Host's complete history.
          await save([rows[2]!, { ...rows.at(-1), step_index: 2 }, { ...answer, step_index: 3 }]);
          expect(await client.history(id, home)).toMatchObject([
            { requestId: "step-2", text: "last" },
          ]);
          await expect(client.history(id, home, "align")).rejects.toMatchObject({
            code: "sessionBusy",
          });
          // Native transcripts can skip step indices without clipping a turn.
          await save([rows[0]!, { ...answer, step_index: 3 }]);
          expect(await client.history(id, home, "align")).toMatchObject([
            { requestId: "step-0", text: "first" },
          ]);
          // Both the full trajectory and the clipped suffix can span four steps.
          const dir = join(home, ".gemini", "antigravity", "conversations");
          await mkdir(dir);
          const native = new DatabaseSync(join(dir, id + ".db"));
          try {
            native.exec(`
              CREATE TABLE trajectory_meta(cascade_id TEXT);
              CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB);
            `);
            native.prepare("INSERT INTO trajectory_meta VALUES (?)").run(id);
            // CortexStep.user_input (19), text (2).
            const payload = Buffer.from([154, 1, 7, 18, 5, ...Buffer.from("first")]);
            const insert = native.prepare("INSERT INTO steps VALUES (?,14,?)");
            insert.run(0, payload);
            const tail = { ...answer, step_index: 3 };
            await save([...rows, tail]);
            expect(await client.history(id, home, "align")).toMatchObject([
              { requestId: "step-0", text: "first" },
              { requestId: "step-0-2", text: "last" },
            ]);
            await save([rows.at(-1)!, tail]);
            await expect(client.history(id, home, "align")).rejects.toMatchObject({
              code: "sessionBusy",
            });
            await save([{ ...rows[0], content: "<USER_REQUEST>\nfirst\n</USER_REQUEST>" }, tail]);
            expect(await client.history(id, home, "align")).toMatchObject([
              { requestId: "step-0", text: "first" },
            ]);
            // A second native input may have identical text.
            insert.run(2, payload);
            await expect(client.history(id, home, "align")).rejects.toMatchObject({
              code: "sessionBusy",
            });
            // A nonzero first input can be legitimate when the native store
            // confirms that only unrelated setup steps have been trimmed.
            await save([{ ...rows[0], step_index: 2 }, tail]);
            await expect(client.history(id, home, "align")).rejects.toMatchObject({
              code: "sessionBusy",
            });
            native.exec("DELETE FROM steps WHERE idx=0");
            expect(await client.history(id, home, "align")).toMatchObject([
              { requestId: "step-2", text: "first" },
            ]);
            const message = (text: string) => {
              const raw = Buffer.from(text);
              const payload = Buffer.from([146, 7, raw.length + 2, 10, raw.length, ...raw]);
              native.prepare("INSERT OR REPLACE INTO steps VALUES(0,101,?)").run(payload);
            };
            message("output contains [codexhost:");
            expect(await client.history(id, home, "align")).toMatchObject([
              { requestId: "step-2", text: "first" },
            ]);
            const marker = "[codexhost:" + randomUUID() + "]";
            for (const text of [marker, "<SYSTEM_MESSAGE>\n" + marker + "\n</SYSTEM_MESSAGE>"]) {
              message(text);
              await expect(client.history(id, home, "align")).rejects.toMatchObject({
                code: "sessionBusy",
              });
            }
          } finally {
            native.close();
          }
        }
      }
      const requestId = randomUUID();
      await writeFile(
        file,
        [
          { ...input, step_index: 0, content: `first\n\n[codexhost:${requestId}]` },
          { ...model, status: "DONE", content: "answer" },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n"),
      );
      db.exec("UPDATE conversation_summaries SET step_count=2");
      expect(await client.history(id, home)).toMatchObject([{ reply: "answer" }]);
      for (const status of ["IDLE", "RUNNING", "BUSY", "CANCELING", "FUTURE"]) {
        db.prepare("UPDATE conversation_summaries SET status=?,not_fully_idle=?").run(
          "CASCADE_RUN_STATUS_" + status,
          status === "IDLE" ? 1 : 0,
        );
        expect(await client.history(id, home)).toEqual([]);
        await expect(client.history(id, home, "align")).rejects.toMatchObject({
          code: "sessionBusy",
        });
      }
      const completed = join(dataRoot(home), "completed");
      await mkdir(completed, { recursive: true });
      await writeFile(
        join(completed, requestId + ".json"),
        JSON.stringify({
          conversationId: id,
          requestId,
          status: "succeeded",
          reply: "confirmed",
        }),
      );
      expect(await client.history(id, home)).toMatchObject([
        { status: "succeeded", reply: "confirmed" },
      ]);
    } finally {
      db.close();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("keeps a confirmed cancelled retry in one turn across history reads and the next input", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-import-")));
  const id = randomUUID(),
    requestId = randomUUID();
  const file = transcriptPath(home, id),
    completed = join(dataRoot(home), "completed");
  await mkdir(dirname(file), { recursive: true });
  await mkdir(completed, { recursive: true });
  const db = new DatabaseSync(join(home, ".gemini", "antigravity", "conversation_summaries.db"));
  try {
    db.exec(
      "CREATE TABLE conversation_summaries(conversation_id,title,last_modified_time,workspace_uris,status,not_fully_idle,project_id,parent_conversation_id,killed,step_count)",
    );
    db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, 'test', ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 0, ?, NULL, 0, 4)",
    ).run(id, Date.now(), randomUUID());
    const input = { type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE" };
    const model = { type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE" };
    const retry = (stamp: string, text = "ask") => ({
      ...input,
      step_index: 2,
      created_at: stamp,
      content:
        "<USER_REQUEST>\n" +
        text +
        "\n\n[codexhost:" +
        requestId +
        "]\n</USER_REQUEST>\n" +
        "<ADDITIONAL_METADATA>" +
        stamp +
        "</ADDITIONAL_METADATA>",
    });
    const error = {
      ...model,
      step_index: 3,
      status: "ERROR",
      error: "unexpected EOF",
      input_tokens: 7,
      output_tokens: 0,
    };
    const notices = [4, 5].map((step_index) => ({
      step_index,
      type: "ERROR_MESSAGE",
      source: "SYSTEM",
      status: "DONE",
      error: "unexpected EOF",
    }));
    const stamp = "2026-01-01T00:01:00Z";
    const save = async (attempt: object, second: object) => {
      const rows = [
        { ...input, step_index: 0, content: "prior" },
        { ...model, step_index: 1, content: "answer" },
        retry("2026-01-01T00:00:00Z"),
        attempt,
        ...notices,
        second,
        {
          type: "SYSTEM_MESSAGE",
          source: "SYSTEM",
          status: "DONE",
          step_index: 3,
          content: "notice",
        },
      ];
      await writeFile(file, rows.map((s) => JSON.stringify(s)).join("\n"));
      return rows.length;
    };
    const client = await connect(home, home, id);
    const path = join(completed, requestId + ".json");
    const receipt = { requestId, conversationId: id, status: "cancelled", reply: "" };
    await writeFile(path, JSON.stringify(receipt));
    await save(error, retry(stamp));
    await expect(client.history(id, home, "align")).rejects.toMatchObject({ code: "sessionBusy" });
    await writeFile(path, JSON.stringify({ ...receipt, restartInputStep: 2 }));
    for (const [attempt, second] of [
      [error, retry(stamp, "other")],
      [error, { ...retry(stamp), step_index: 6 }],
      [{ ...error, tool_calls: [{ name: "search" }] }, retry(stamp)],
    ] as const) {
      await save(attempt, second);
      await expect(client.history(id, home, "align")).rejects.toMatchObject({
        code: "sessionBusy",
      });
    }
    const afterLines = await save(error, retry(stamp));
    const expected = [
      { requestId: "step-0", reply: "answer" },
      {
        requestId,
        text: "ask",
        status: "cancelled",
        reply: "",
        requests: [{ requestId: requestId + "/0", inputTokens: 7 }],
      },
    ];
    expect(await client.history(id, home, "align")).toMatchObject(expected);
    expect(await visibleHistory(home, id)).toMatchObject(expected);
    expect(await dispatchBoundary(home, id, true)).toEqual({ afterStep: 3, afterLines });
    await appendFile(file, "\n" + JSON.stringify({ ...input, step_index: 4, content: "later" }));
    db.exec("UPDATE conversation_summaries SET step_count=5");
    const later = await client.history(id, home, "align");
    expect(later).toMatchObject([...expected, { requestId: "step-4", text: "later" }]);
    expect(later[2]?.requests).toBeUndefined();
  } finally {
    db.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("retains a pinned step mapping across a long imported history, refusing a reused step", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-long-history-")));
  const id = randomUUID(),
    requestId = randomUUID(),
    root = dataRoot(home);
  const file = transcriptPath(home, id),
    dir = join(home, ".gemini", "antigravity");
  const adapter = new DesktopAdapter(
    { platform: "win32", environment: { USERPROFILE: home }, managedRemoteHost: false },
    async (...args) => ({
      ...(await connect(...args)),
      ping: async () => ({ rows: [{ base: "flash_lite", id: "flash_lite", label: "Lite" }] }),
    }),
  );
  try {
    for (const path of [
      dirname(file),
      join(root, "legacy-turns"),
      join(root, "completed"),
      join(dir, "conversations"),
    ])
      await mkdir(path, { recursive: true });
    const index = new DatabaseSync(join(dir, "conversation_summaries.db"));
    try {
      index.exec(
        "CREATE TABLE conversation_summaries(conversation_id,title,last_modified_time,workspace_uris,status,not_fully_idle,project_id,parent_conversation_id,killed,step_count)",
      );
      index
        .prepare(
          "INSERT INTO conversation_summaries VALUES (?, 'test', ?, ?, 'CASCADE_RUN_STATUS_IDLE', 0, ?, NULL, 0, 104)",
        )
        .run(id, Date.now(), JSON.stringify([pathToFileURL(home).href]), randomUUID());
    } finally {
      index.close();
    }
    await writeFile(join(dir, "conversations", id + ".db"), "");
    const rows = Array.from({ length: 52 }, (_, n) => [
      {
        step_index: 2 * n,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        content: "question " + n + (n === 9 ? "\n\n[codexhost:" + requestId + "]" : ""),
      },
      {
        step_index: 2 * n + 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "answer " + n,
      },
    ]).flat();
    const save = () => writeFile(file, rows.map((x) => JSON.stringify(x)).join("\n"));
    await save();
    const current = await findSource(home, id);
    if (!current) throw Error("No Desktop history");
    const ref = current.nativeRef;
    const resume = { kind: "resume", cwd: home, nativeRef: ref } as const;
    await writeFile(
      join(root, "completed", requestId + ".json"),
      JSON.stringify({ requestId, conversationId: id, status: "succeeded", reply: "answer 9" }),
    );
    const before = await adapter.readSnapshot(resume);
    if (!before.ok) throw Error(before.error.message);
    expect(before.value.turns[9]?.nativeTurnRef.nativeTurnKey).toBe(requestId);
    await writeFile(
      join(root, "legacy-turns", id + ".json"),
      JSON.stringify({ requestId, step: 18 }),
    );
    const keys = before.value.turns.map((t, n) =>
      n === 9 ? { ...t.nativeTurnRef, nativeTurnKey: "step-18" } : t.nativeTurnRef,
    );
    const opened = await adapter.open({ ...resume, knownTurnRefs: keys });
    if (!opened.ok) throw Error(opened.error.message);
    const aligned = await opened.value.readSnapshot();
    if (!aligned.ok) throw Error(aligned.error.message);
    expect(aligned.value.turns.map((t) => t.nativeTurnRef)).toEqual(keys);
    expect(aligned.value.turns).toHaveLength(52);
    expect(aligned.value.turns[9]?.items).toEqual(before.value.turns[9]!.items);
    rows[18]!.content = "different after revert";
    await save();
    expect(await adapter.readSnapshot(resume)).toMatchObject({
      ok: false,
      error: { code: "protocolError" },
    });
  } finally {
    await adapter.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("restores visible messages and preserves the live turn key on a fresh read", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agd-import-")));
  try {
    const id = randomUUID(),
      key = randomUUID();
    const file = transcriptPath(home, id),
      completed = join(dataRoot(home), "completed");
    await mkdir(dirname(file), { recursive: true });
    await mkdir(completed, { recursive: true });
    const content =
      "<USER_REQUEST>\nhello\n\n[codexhost:" +
      key +
      "]\n</USER_REQUEST>\n<ADDITIONAL_METADATA>native metadata</ADDITIONAL_METADATA>";
    const rows = [
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "progress",
        tool_calls: [{ name: "search" }],
      },
      { step_index: 2, type: "TOOL_RESULT", content: "private" },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "RUNNING",
        content: "answer in progress",
        input_tokens: 9,
        output_tokens: 1,
      },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "visible",
        thinking: "private",
        model: "native-model",
        input_tokens: 10,
        cache_read_tokens: 7,
        output_tokens: 5,
      },
      {
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content:
          "<USER_REQUEST>\nfollow-up\n</USER_REQUEST>\n<ADDITIONAL_METADATA>metadata</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>settings</USER_SETTINGS_CHANGE>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "checking",
        tool_calls: [{ name: "read" }],
      },
      { step_index: 2, type: "TOOL_RESULT", content: "private" },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "second",
      },
      {
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content:
          "App preamble\n<USER_REQUEST>\nthird\n</USER_REQUEST>\n<ADDITIONAL_METADATA>metadata</ADDITIONAL_METADATA>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "third answer",
      },
    ];
    await writeFile(file, rows.map((s) => JSON.stringify(s)).join("\n"));
    const imported = await connect(home, home, id);
    const [before] = await imported.history(id, home);
    expect(before).toMatchObject({
      requestId: key,
      reply: "visible",
      requests: [{ requestId: key + "/1" }],
    });
    for (const prompt of ["hello\n", ""]) {
      const message = { ...rows[0], content: prompt + "[codexhost:" + key + "]" };
      await writeFile(file, [message, ...rows.slice(1)].map((s) => JSON.stringify(s)).join("\n"));
      const [unpaired] = await imported.history(id, home, "align");
      expect.soft(unpaired?.requestId).toBe(key);
      expect.soft(unpaired?.requests).toEqual(before?.requests);
    }
    await writeFile(file, rows.map((s) => JSON.stringify(s)).join("\n"));
    const receipt = { requestId: key, conversationId: id, status: "succeeded", reply: "answer" };
    const path = join(completed, key + ".json");
    await writeFile(path, JSON.stringify({ ...receipt, conversationId: randomUUID() }));
    expect((await imported.history(id, home))[0]).toEqual(before);
    await writeFile(path, JSON.stringify(receipt));
    expect(await imported.history(id, home)).toEqual([
      {
        requestId: key,
        text: "hello",
        reply: "answer",
        status: "succeeded",
        tools: ["search"],
        incompleteUsage: true,
        requests: [
          {
            requestId: key + "/1",
            model: "native-model",
            inputTokens: 17,
            cachedInputTokens: 7,
            outputTokens: 5,
          },
        ],
      },
      {
        requestId: "step-0",
        text: "follow-up",
        tools: ["read"],
        reply: "second",
        status: "succeeded",
      },
      { requestId: "step-0-2", text: "third", reply: "third answer", status: "succeeded" },
    ]);
    Object.assign(rows[1]!, { input_tokens: 3, output_tokens: 1 });
    await writeFile(file, rows.map((s) => JSON.stringify(s)).join("\n"));
    const [refreshed] = await imported.history(id, home);
    expect(refreshed?.incompleteUsage).toBeFalsy();
    expect(refreshed?.requests).toMatchObject([
      { requestId: key + "/0", inputTokens: 3, outputTokens: 1 },
      { requestId: key + "/1", inputTokens: 17, outputTokens: 5 },
    ]);
    await writeFile(
      join(completed, key + ".json"),
      JSON.stringify({ requestId: key, conversationId: id, status: "cancelled", reply: "" }),
    );
    expect((await visibleHistory(home, id))[0]).toMatchObject({
      requestId: key,
      status: "cancelled",
      reply: "",
      tools: ["search"],
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
