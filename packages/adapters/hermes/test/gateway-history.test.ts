import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { GATEWAY_HISTORY_SCRIPT } from "../src/gateway-history-script.js";
import { HermesGatewayHistory, projectGatewayHistory } from "../src/gateway-history.js";
import { readHermesSessions } from "../src/gateway-session-list.js";

const run = promisify(execFile);
const rows = [
  { id: 10, original_id: 10, role: "user", content: "same", user_text: "same", timestamp: 100 },
  {
    id: 11,
    original_id: 11,
    role: "assistant",
    content: "",
    reasoning_content: "plan",
    tool_calls: [{ id: "call-1", function: { name: "terminal", arguments: '{"command":"pwd"}' } }],
  },
  { id: 12, original_id: 12, role: "tool", tool_call_id: "call-1", content: '{"output":"/tmp"}' },
  { id: 13, original_id: 13, role: "assistant", content: "done" },
  { id: 14, original_id: 14, role: "user", content: "same", user_text: "same", timestamp: 101 },
];

describe("Hermes durable gateway history", () => {
  it("preserves real user identity, tool arguments and complete tool output", () => {
    const snapshot = projectGatewayHistory("s", {
      rows,
      derivable: true,
      boundaries: { "10": { count: 4, digest: "proof" } },
    });
    expect(snapshot.turns.map((t) => t.nativeTurnRef.nativeTurnKey)).toEqual(["10", "14"]);
    expect(snapshot.turns[0]?.checkpoint?.locator).toEqual({ count: 4, digest: "proof" });
    expect(snapshot.turns[0]?.items.map((i) => i.item.type)).toEqual([
      "reasoning",
      "toolExecution",
      "agentMessage",
    ]);
    expect(snapshot.turns[0]?.items[1]?.item).toMatchObject({
      toolName: "terminal",
      arguments: { command: "pwd" },
      output: { content: [{ type: "text", text: '{"output":"/tmp"}' }] },
    });
    expect(snapshot.turns[1]?.outcome.status).toBe("unknown");
  });

  it("keeps original compacted identity but offers no lossy checkpoint", () => {
    const snapshot = projectGatewayHistory("s", {
      rows: [{ ...rows[0], id: 30, original_id: 10 }],
      derivable: false,
      boundaries: {},
    });
    expect(snapshot.turns[0]?.nativeTurnRef.nativeTurnKey).toBe("10");
    expect(snapshot.turns[0]?.checkpoint).toBeUndefined();
  });

  it("does not fabricate completion for a tool without a persisted result", () => {
    const snapshot = projectGatewayHistory("s", {
      rows: rows.slice(0, 2),
      derivable: false,
      boundaries: {},
    });
    expect(snapshot.turns[0]?.items.map((i) => i.item.type)).toEqual(["reasoning"]);
  });

  it("rejects a checkpoint from another native session before launching Python", async () => {
    const history = new HermesGatewayHistory({
      python: "nonexistent",
      cwd: os.tmpdir(),
      environment: {},
      nativeSessionId: "s",
    });
    await expect(
      history.derive({
        checkpoint: {
          harnessId: "hermes" as never,
          nativeSessionId: "other",
          checkpointId: "10",
          formatVersion: 1,
        },
      }),
    ).rejects.toThrow("another session");
  });
});

const systemPython = ["python3", "python"].find(
  (command) =>
    spawnSync(command, ["-I", "-c", "import sys; assert sys.version_info >= (3, 9)"], {
      stdio: "ignore",
      timeout: 3000,
      windowsHide: true,
    }).status === 0,
);

describe("Hermes history capture", () => {
  it.skipIf(!systemPython)(
    "reads the original ids of a compressed session with one query",
    async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "hermes-capture-test-"));
      const harness = `
import io, json, os, sqlite3, sys, types

path = os.path.join(sys.argv[1], "state.db")
conn = sqlite3.connect(path)
conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, display_identity TEXT, compacted INTEGER DEFAULT 0, _compressed_summary INTEGER DEFAULT 0)")
conn.executemany("INSERT INTO messages (id, session_id, role, content, display_identity) VALUES (?, ?, 'user', 'text', ?)",
    [(1, "other", "a"), (2, "root", "a"), (3, "root", "b"), (4, "tip", "a"), (5, "tip", "b"), (6, "tip", "c"), (7, "tip", None)])
conn.commit()
conn.close()

def messages(session_id):
    with sqlite3.connect(path) as conn:
        conn.row_factory = sqlite3.Row
        return [dict(row) for row in conn.execute("SELECT * FROM messages WHERE session_id = ? ORDER BY id", (session_id,))]

class SessionDB:
    db_path = path
    def __init__(self, read_only=False): pass
    def close(self): pass
    def resolve_resume_session_id(self, session_id): return session_id
    def export_session(self, session_id): return {"messages": messages(session_id)}
    def get_messages(self, session_id, include_inactive=False): return messages(session_id)
    def get_compression_lineage(self, session_id): return ["root", session_id]
    def get_resume_conversations(self, session_id): return None, [{"_row_id": row["id"]} for row in messages(session_id)]

def module(name, **values):
    sys.modules[name] = types.ModuleType(name)
    vars(sys.modules[name]).update(values)

module("hermes_state_ids", new_session_id=None)
module("hermes_state", SessionDB=SessionDB, _default_db_path=None)
module("hermes_state_sessions", INTERNAL_LISTING_SOURCES=())
module("tui_gateway")
module("tui_gateway.server", _history_to_messages=lambda rows: [{"text": row["content"]} for row in rows])
module("agent")
module("agent.context_compressor", user_originated_turn_view=lambda row: row)

queries = []
connect = sqlite3.connect
def traced(*args, **kwargs):
    conn = connect(*args, **kwargs)
    conn.set_trace_callback(queries.append)
    return conn
sqlite3.connect = traced

sys.stdin = io.StringIO(json.dumps({"operation": "read", "sessionId": "tip"}))
exec(${JSON.stringify(GATEWAY_HISTORY_SCRIPT)}, {})
print(json.dumps(sum("MIN(id)" in query for query in queries)), file=sys.__stdout__)
`;
      try {
        const result = spawnSync(systemPython!, ["-I", "-c", harness, home], {
          encoding: "utf8",
          timeout: 10_000,
          windowsHide: true,
        });
        expect(result.status, result.stderr).toBe(0);
        const [snapshot, queries] = result.stdout
          .trim()
          .split(/\r?\n/u)
          .map((line) => JSON.parse(line));
        expect(
          snapshot.rows.map((row: { id: number; original_id: number }) => [
            row.id,
            row.original_id,
          ]),
        ).toEqual([
          [4, 2],
          [5, 3],
          [6, 6],
          [7, 7],
        ]);
        expect(queries).toBe(1);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!systemPython)(
    "maps canonical source='local' to an adoptable local surface and carries receipt reasoning_effort when deriving",
    async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "hermes-derive-source-test-"));
      const harness = `
import io, json, os, sqlite3, sys, types

path = os.path.join(sys.argv[1], "state.db")
conn = sqlite3.connect(path)
conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, display_identity TEXT, compacted INTEGER DEFAULT 0, _compressed_summary INTEGER DEFAULT 0)")
conn.executemany("INSERT INTO messages (id, session_id, role, content, display_identity) VALUES (?, ?, ?, ?, ?)",
    [(1, "src-created", "user", "first", "u1"), (2, "src-created", "assistant", "reply 1", "a1"),
     (3, "src-created", "user", "second", "u2"), (4, "src-created", "assistant", "reply 2", "a2"),
     (5, "src-policy", "user", "only", "u3"), (6, "src-policy", "assistant", "reply", "a3"),
     (7, "src-fallback", "user", "only", "u4"), (8, "src-fallback", "assistant", "reply", "a4")])
conn.commit()
conn.close()

def read_rows(session_id):
    with sqlite3.connect(path) as conn:
        conn.row_factory = sqlite3.Row
        return [dict(row) for row in conn.execute("SELECT * FROM messages WHERE session_id = ? ORDER BY id", (session_id,))]

EXPORTS = {
    "src-created": {
        "id": "src-created", "source": "local", "created_source": "tui", "cwd": sys.argv[1],
        "profile_name": "default", "model": "test-model", "model_config": json.dumps({"gateway_runtime": {"provider": "custom"}}),
    },
    "src-policy": {
        "id": "src-policy", "source": "local", "created_source": None, "cwd": sys.argv[1],
        "profile_name": "default", "model": "test-model", "model_config": json.dumps({"reasoning_config": {"enabled": True, "effort": "medium"}}),
    },
    "src-fallback": {
        "id": "src-fallback", "source": "local", "created_source": None, "cwd": sys.argv[1],
        "profile_name": "default", "model": "test-model", "model_config": "{}",
    },
}
RECEIPTS = {
    "src-created": types.SimpleNamespace(policy={
        "source": "tui", "platform": "tui",
        "config_json": json.dumps({"agent": {"reasoning_effort": "high"}}),
    }),
    "src-policy": types.SimpleNamespace(policy={
        "source": "local", "platform": "desktop",
        "config_json": json.dumps({"agent": {"reasoning_effort": "low"}}),
    }),
}

records = []
stored_messages = {}
counter = [0]

class FakeStore:
    def __init__(self):
        self.sessions = self
        self.messages = self
        self.maintenance = self
        self.lineage = types.SimpleNamespace(
            lineage=lambda sid: [sid],
            resolve_resume_target=lambda sid: sid,
        )
        self.bindings = self
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def get(self, sid): return None
    def create(self, new_session):
        records.append(("create", new_session.session_id, new_session.source, new_session.profile_name))
    def read_transcript(self, sid, _req):
        rows = stored_messages.get(sid) if sid in stored_messages else read_rows(sid)
        return [types.SimpleNamespace(as_wire_row=lambda r=row: dict(r)) for row in rows]
    def read_resume_conversations(self, sid):
        rows = read_rows(sid)
        return types.SimpleNamespace(display=[types.SimpleNamespace(as_openai_message=lambda r=row: {"_row_id": r["id"]}) for row in rows])
    def export_session(self, sid):
        if sid not in EXPORTS: return None
        return {"session": EXPORTS[sid], "messages": read_rows(sid)}
    def import_sessions(self, sessions):
        imported = []
        for payload in sessions:
            cid = payload["id"]
            records.append(("import", cid, payload.get("source"), payload.get("model_config")))
            stored_messages[cid] = [dict(m, session_id=cid) for m in payload["messages"]]
            imported.append(cid)
        return types.SimpleNamespace(imported_ids=imported)
    def update_tool_pin(self, sid, tools): pass
    def receipt(self, sid):
        if sid not in RECEIPTS: raise RuntimeError("not bound")
        return RECEIPTS[sid]

def module(name, **values):
    sys.modules[name] = types.ModuleType(name)
    vars(sys.modules[name]).update(values)

class NewSession:
    def __init__(self, **kwargs): self.__dict__.update(kwargs)

module("persistence")
module("persistence.conversation")
module("persistence.conversation.messages", TranscriptRead=lambda **kw: kw, TranscriptView=types.SimpleNamespace(ALL="all", ACTIVE="active"))
module("persistence.conversation.sessions", INTERNAL_LISTING_SOURCES=(), NewSession=NewSession, SessionOrder=types.SimpleNamespace(LAST_ACTIVE="last"), SessionQuery=lambda **kw: kw, SessionWindow=lambda **kw: kw)
module("persistence.authority")
module("persistence.authority.vocabulary", LEGACY_LOCAL_SOURCES=frozenset({"cli", "tui", "gui", "desktop", "oneshot", "tool", "acp"}))
module("persistence_assembly",
    open_persistence=lambda scope: FakeStore(),
    open_persistence_reader=lambda d: FakeStore(),
    profile_scope=lambda: types.SimpleNamespace(profile_dir=sys.argv[1]),
    store_location=lambda scope: path)
def next_id():
    counter[0] += 1
    return f"derived-{counter[0]}"
module("session_rules")
module("session_rules.session_ids", new_session_id=next_id)
module("hermes_cli")
module("hermes_cli.session_export", to_legacy_export_dict=lambda exp: {**exp["session"], "messages": exp["messages"]})
module("hermes_constants", parse_reasoning_effort=lambda v: {"enabled": False} if v == "none" else {"enabled": True, "effort": v})
module("tui_gateway")
module("tui_gateway.server", _history_to_messages=lambda rows: [{"text": row["content"]} for row in rows])
module("agent")
module("agent.context_compressor", user_originated_turn_view=lambda row: row)

def run_op(req):
    buf = io.StringIO()
    sys.stdin = io.StringIO(json.dumps(req))
    old_stdout = sys.stdout
    sys.stdout = buf
    try:
        exec(${JSON.stringify(GATEWAY_HISTORY_SCRIPT)}, {})
    finally:
        sys.stdout = old_stdout
    return json.loads(buf.getvalue().strip())

snap = run_op({"operation": "read", "sessionId": "src-created"})
cp = {"harnessId": "hermes", "nativeSessionId": "src-created", "checkpointId": "1", "formatVersion": 1, "locator": snap["boundaries"]["1"]}
run_op({"operation": "derive", "sessionId": "src-created", "checkpoint": cp})
run_op({"operation": "derive", "sessionId": "src-created", "rollbackLastTurn": True})
run_op({"operation": "derive", "sessionId": "src-policy", "rollbackLastTurn": True})
run_op({"operation": "derive", "sessionId": "src-fallback", "rollbackLastTurn": True})
print(json.dumps(records), file=sys.__stdout__)
`;
      try {
        const result = spawnSync(systemPython!, ["-I", "-c", harness, home], {
          encoding: "utf8",
          timeout: 10_000,
          windowsHide: true,
        });
        expect(result.status, result.stderr).toBe(0);
        const records = JSON.parse(result.stdout.trim()) as Array<
          [string, string, string, unknown]
        >;
        expect(records).toEqual([
          [
            "import",
            "derived-1",
            "tui",
            {
              gateway_runtime: { provider: "custom" },
              _branched_from: "src-created",
              reasoning_config: { enabled: true, effort: "high" },
            },
          ],
          ["create", "derived-1", "tui", "default"],
          [
            "import",
            "derived-2",
            "tui",
            {
              gateway_runtime: { provider: "custom" },
              _branched_from: "src-created",
              reasoning_config: { enabled: true, effort: "high" },
            },
          ],
          ["create", "derived-2", "tui", "default"],
          [
            "import",
            "derived-3",
            "desktop",
            {
              reasoning_config: { enabled: true, effort: "medium" },
              _branched_from: "src-policy",
            },
          ],
          ["create", "derived-3", "desktop", "default"],
          ["import", "derived-4", "cli", { _branched_from: "src-fallback" }],
          ["create", "derived-4", "cli", "default"],
        ]);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );
});

// Optional real installed SDK exercise; no downloaded code or user state is used
// by default. Point the environment variable at an installed Hermes interpreter.
const python = process.env.CODEXHOST_HERMES_NATIVE_TEST_PYTHON;
describe.skipIf(!python)("Hermes installed SessionDB integration", () => {
  it("reads finalized native titles but not derived placeholders", async () => {
    if (!python) throw new Error("Missing Hermes native test interpreter");
    const home = await mkdtemp(path.join(os.tmpdir(), "hermes-title-test-"));
    const environment = { ...process.env, HERMES_HOME: home };
    const history = new HermesGatewayHistory({
      python,
      cwd: home,
      environment,
      nativeSessionId: "s",
    });
    const writeTitle = async (source: "derived" | "llm") => {
      await run(
        python,
        [
          "-I",
          "-c",
          `from hermes_state import SessionDB
with SessionDB() as db:
    db.create_session(session_id='s', source='local')
    assert db.set_auto_title('s', 'Trip budget', source='${source}')`,
        ],
        { cwd: home, env: environment },
      );
    };
    try {
      await writeTitle("derived");
      await expect(history.readTitle()).resolves.toBeNull();
      await writeTitle("llm");
      await expect(history.readTitle()).resolves.toBe("Trip budget");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("opens, lists and derives sessions using the installed storage interface", async () => {
    if (!python) throw new Error("Missing Hermes native test interpreter");
    const home = await mkdtemp(path.join(os.tmpdir(), "hermes-storage-test-"));
    const environment = { ...process.env, HERMES_HOME: home };
    const options = { python, cwd: home, environment };
    const listOptions = { runtime: python, cwd: home, environment };
    const history = new HermesGatewayHistory({ ...options, nativeSessionId: "source" });
    try {
      expect(await readHermesSessions(listOptions)).toEqual([]);
      await history.ensureCreated({ cwd: home });
      await run(
        python,
        [
          "-I",
          "-c",
          `from hermes_state import SessionDB
db = SessionDB()
for role, text in [('user', 'first'), ('assistant', 'answer'), ('user', 'second'), ('assistant', 'last')]:
    db.append_message('source', role, content=text)
db.close()`,
        ],
        { cwd: home, env: environment },
      );
      expect(await readHermesSessions({ ...listOptions, nativeSessionId: "source" })).toEqual([
        expect.objectContaining({ id: "source", cwd: home }),
      ]);
      const initial = await history.readSnapshot();
      expect(initial.turns).toHaveLength(2);
      const checkpoint = initial.turns[0]?.checkpoint;
      if (!checkpoint) throw new Error("Missing native checkpoint");
      const fork = await history.derive({ checkpoint });
      const rollback = await history.derive({ rollbackLastTurn: true });
      for (const ref of [fork, rollback]) {
        const child = new HermesGatewayHistory({
          ...options,
          nativeSessionId: ref.nativeSessionId,
        });
        const snapshot = await child.readSnapshot();
        expect(snapshot.turns.map((turn) => turn.input)).toEqual([
          [{ type: "text", text: "first" }],
        ]);
        expect(await history.discardDerived(ref)).toBe(true);
      }
      expect(await history.readSnapshot()).toEqual(initial);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);
  it("creates, reads, forks and rolls back complete tool history without changing its source", async () => {
    if (!python) throw new Error("Missing Hermes native test interpreter");
    const home = await mkdtemp(path.join(os.tmpdir(), "hermes-history-test-"));
    const environment = { ...process.env, HERMES_HOME: home };
    const history = new HermesGatewayHistory({
      python: python,
      cwd: home,
      environment,
      nativeSessionId: "source",
    });
    const native = async (script: string) =>
      (await run(python, ["-I", "-c", script], { cwd: home, env: environment })).stdout
        .trim()
        .split("\n")
        .at(-1) ?? "";
    try {
      await history.ensureCreated({
        cwd: home,
        model: "test-model",
        provider: "test-provider",
        reasoningEffort: "high",
        yolo: false,
      });
      await history.ensureCreated({
        cwd: home,
        model: "should-not-overwrite",
        provider: "other-provider",
        reasoningEffort: "low",
        yolo: true,
      });
      const initial = JSON.parse(
        await native(
          "import json\nfrom hermes_state import SessionDB\ndb=SessionDB(read_only=True)\nprint(json.dumps(db.get_session('source')))\ndb.close()",
        ),
      );
      expect(initial.model).toBe("test-model");
      expect(JSON.parse(initial.model_config)).toMatchObject({
        provider: "test-provider",
        reasoning_config: { effort: "high" },
        yolo_mode: false,
      });
      expect((await history.readSnapshot()).turns).toEqual([]);
      await native(`from hermes_state import SessionDB
import json
db=SessionDB()
db.update_session_meta('source', json.dumps({'yolo_mode': True, 'reasoning_effort': 'high'}))
db.append_message('source','user',content='same',timestamp=100)
db.append_message('source','assistant',content='',reasoning_content='plan',tool_calls=[{'id':'call-1','type':'function','function':{'name':'terminal','arguments':'{"command":"pwd"}'}}],timestamp=101)
db.append_message('source','tool',content='{"output":"/tmp"}',tool_call_id='call-1',tool_name='terminal',timestamp=102)
db.append_message('source','assistant',content='done',timestamp=103)
db.append_message('source','user',content='[System: model changed]',timestamp=103.1)
db.append_message('source','user',content='synthetic continuation',display_kind='auto_continue',timestamp=103.2)
db.append_message('source','user',content='hidden scaffold',display_kind='hidden',timestamp=103.3)
db.append_message('source','user',content='same',timestamp=104)
db.append_message('source','assistant',content='next',timestamp=105)
db.close()`);
      const before = await native(
        "import json\nfrom hermes_state import SessionDB\ndb=SessionDB(read_only=True)\nprint(json.dumps(db.export_session('source'),sort_keys=True))\ndb.close()",
      );
      const snapshot = await history.readSnapshot();
      expect(snapshot.turns).toHaveLength(2);
      const projectionHistory = new HermesGatewayHistory({
        python,
        cwd: home,
        environment,
        nativeSessionId: "projection",
      });
      await projectionHistory.ensureCreated({ cwd: home });
      await native(`from hermes_state import SessionDB
db=SessionDB()
skill='[IMPORTANT: The user has invoked the "work" skill, indicating they want you to follow its instructions. The full skill content is loaded below.] Body The user has provided the following instruction alongside the skill invocation: fix bug'
db.append_message('projection','user',content=skill)
db.append_message('projection','assistant',content='done')
db.close()`);
      expect((await projectionHistory.readSnapshot()).turns[0]?.input).toEqual([
        { type: "text", text: "/work fix bug" },
      ]);
      const checkpoint = snapshot.turns[0]?.checkpoint;
      if (!checkpoint) throw new Error("Missing native checkpoint");
      const fork = await history.derive({ checkpoint });
      const forkHistory = new HermesGatewayHistory({
        python: python,
        cwd: home,
        environment,
        nativeSessionId: fork.nativeSessionId,
      });
      const forkSnapshot = await forkHistory.readSnapshot();
      expect(forkSnapshot.turns).toHaveLength(1);
      expect(forkSnapshot.turns[0]?.items.map((i) => i.item.type)).toEqual([
        "reasoning",
        "toolExecution",
        "agentMessage",
      ]);
      expect(forkSnapshot.turns[0]?.nativeTurnRef.nativeTurnKey).not.toEqual(
        snapshot.turns[0]?.nativeTurnRef.nativeTurnKey,
      );
      const rollback = await history.derive({ rollbackLastTurn: true });
      expect(
        (
          await new HermesGatewayHistory({
            python: python,
            cwd: home,
            environment,
            nativeSessionId: rollback.nativeSessionId,
          }).readSnapshot()
        ).turns,
      ).toHaveLength(1);
      const metadata = JSON.parse(
        await native(
          `import json\nfrom hermes_state import SessionDB\ndb=SessionDB(read_only=True)\nprint(json.dumps(db.get_session(${JSON.stringify(fork.nativeSessionId)})))\ndb.close()`,
        ),
      );
      expect(JSON.parse(metadata.model_config)).toMatchObject({
        yolo_mode: true,
        reasoning_effort: "high",
        _branched_from: "source",
      });
      const cleanup = await history.derive({ checkpoint });
      const stranger = new HermesGatewayHistory({
        python,
        cwd: home,
        environment,
        nativeSessionId: "source",
      });
      await expect(stranger.discardDerived(cleanup)).rejects.toMatchObject({
        code: "invalidRequest",
      });
      await expect(
        history.discardDerived({ ...cleanup, nativeSessionId: "source" }),
      ).rejects.toMatchObject({ code: "invalidRequest" });
      expect(await history.discardDerived(cleanup)).toBe(true);
      expect(
        await native(
          `import json\nfrom hermes_state import SessionDB\ndb=SessionDB(read_only=True)\nprint(json.dumps(db.get_session(${JSON.stringify(cleanup.nativeSessionId)})))\ndb.close()`,
        ),
      ).toBe("null");
      const changedChild = await history.derive({ checkpoint });
      await native(
        `from hermes_state import SessionDB\ndb=SessionDB()\ndb.append_message(${JSON.stringify(changedChild.nativeSessionId)},'user',content='changed after derivation')\ndb.close()`,
      );
      expect(await history.discardDerived(changedChild)).toBe(false);
      const after = await native(
        "import json\nfrom hermes_state import SessionDB\ndb=SessionDB(read_only=True)\nprint(json.dumps(db.export_session('source'),sort_keys=True))\ndb.close()",
      );
      expect(after).toBe(before);
      await expect(
        history.derive({ checkpoint: { ...checkpoint, locator: { count: 4, digest: "stale" } } }),
      ).rejects.toMatchObject({ code: "checkpointNotFound" });
      await native(
        "from hermes_state import SessionDB\ndb=SessionDB()\nrows=db.get_messages_as_conversation('source')\ndb.archive_and_compact('source',rows[-2:],tail_count=2)\ndb.close()",
      );
      const compacted = await history.readSnapshot();
      expect(compacted.turns.map((t) => t.nativeTurnRef.nativeTurnKey)).toEqual(
        snapshot.turns.map((t) => t.nativeTurnRef.nativeTurnKey),
      );
      expect(compacted.turns.every((t) => !t.checkpoint)).toBe(true);
      await expect(history.derive()).rejects.toMatchObject({ code: "unsupported" });
      // Native compression rotation keeps the public Thread identity while the
      // continuation's rows live under another persisted session id.
      await native(
        "from hermes_state import SessionDB\ndb=SessionDB()\nrows=db.get_messages_as_conversation('source')\ndb.end_session('source','compression')\ndb.create_session('compressed-child',source='cli',parent_session_id='source')\ndb.append_messages_batch('compressed-child',rows)\ndb.append_message('compressed-child','user',content='after rotation',timestamp=200)\ndb.append_message('compressed-child','assistant',content='rotated reply',timestamp=201)\ndb.close()",
      );
      expect(await history.resolvePhysicalSessionId()).toBe("compressed-child");
      const rotated = await history.readSnapshot();
      expect(rotated.turns.map((t) => t.nativeTurnRef.nativeSessionId)).toEqual([
        "source",
        "source",
        "source",
      ]);
      expect(rotated.turns.slice(0, 2).map((t) => t.nativeTurnRef.nativeTurnKey)).toEqual(
        snapshot.turns.map((t) => t.nativeTurnRef.nativeTurnKey),
      );
      expect(rotated.turns[2]?.input).toEqual([{ type: "text", text: "after rotation" }]);
      await expect(history.derive({ rollbackLastTurn: true })).rejects.toMatchObject({
        code: "unsupported",
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);
});
