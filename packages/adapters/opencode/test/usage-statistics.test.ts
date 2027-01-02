import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";

import { createOpenCodeUsageStatistics, openCodeDatabasePath } from "../src/usage-statistics.js";

let home: string;
const signal = new AbortController().signal;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "opencode-usage-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

it("has no source without a database", async () => {
  expect(await createOpenCodeUsageStatistics({ XDG_DATA_HOME: home }).listSources(signal)).toEqual(
    [],
  );
  expect(openCodeDatabasePath({ OPENCODE_DB: ":memory:" })).toBeNull();
});

it.each(["message", "session_message"])(
  "counts a request copied by a fork once in %s",
  async (table) => {
    const environment = { XDG_DATA_HOME: home };
    const file = openCodeDatabasePath(environment) ?? "";
    await mkdir(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec(`
    CREATE TABLE ${table} (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT);
    CREATE TABLE session (id TEXT, directory TEXT, title TEXT);
    INSERT INTO session VALUES ('source', '/work', 'Task'), ('fork', '/work', 'Task (fork #1)');
  `);
    const insert = db.prepare(`INSERT INTO ${table} VALUES (?, ?, 'assistant', ?)`);
    const message = (created: number, input: number): string =>
      JSON.stringify({
        role: "assistant",
        modelID: "m",
        providerID: "p",
        model: { id: "m", providerID: "p" },
        time: { created, completed: created + 500 },
        tokens: { input, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
      });
    // OpenCode gives the copy a new ID and keeps everything else. Rows need not be stored in order.
    insert.run("msg_3", "fork", message(1_000, 100));
    insert.run("msg_1", "source", message(1_000, 100));
    insert.run("msg_2", "source", message(2_000, 100));
    insert.run("msg_4", "fork", message(3_000, 200));

    const capability = createOpenCodeUsageStatistics(environment);
    const read = async () => {
      const [source] = await capability.listSources(signal);
      return (await capability.readSource(source?.id ?? "", signal)).map(({ id, sessionId }) => [
        id,
        sessionId,
      ]);
    };
    expect(await read()).toEqual([
      ["msg_1", "source"],
      ["msg_2", "source"],
      ["msg_4", "fork"],
    ]);

    // The copy still counts when the source Session was deleted.
    db.exec(`DELETE FROM ${table} WHERE session_id = 'source'`);
    db.close();
    expect(await read()).toEqual([
      ["msg_3", "fork"],
      ["msg_4", "fork"],
    ]);
  },
);
