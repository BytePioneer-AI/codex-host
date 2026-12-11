import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { harnessSessionImportCandidateSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it } from "vitest";

import { readHistory, validateSessionRef } from "../src/history.js";
import { MiniMaxCodeSessionImport } from "../src/session-import.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeRoot));
});

async function removeRoot(root: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

interface SeedOptions {
  prompt: string;
  acceptedAtMs?: number;
  completedAtMs?: number;
  manifestSessionId?: string;
  messages?: string;
  workspace?: string;
}

let seedCounter = 0;

const sessionRelative = (id: string) =>
  `2026/01/01/12-00-00-000-session_${Buffer.from(id).toString("base64url")}`;

async function makeRoot() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "codexhost-mcode-import-")));
  roots.push(root);
  const cwd = path.join(root, "project");
  await mkdir(cwd, { recursive: true });
  const dbPath = path.join(root, "v2", "sqlite", "runtime-state.sqlite");
  await mkdir(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE local_runtime_sessions (session_id TEXT PRIMARY KEY, workspace_dir TEXT, history_relative_dir TEXT);
    CREATE TABLE local_runtime_message_rows (id INTEGER, session_id TEXT NOT NULL, msg_id TEXT NOT NULL, role TEXT, turn_id TEXT, data_json TEXT NOT NULL, UNIQUE(session_id,msg_id));
    CREATE TABLE local_runtime_turn_ingress (session_id TEXT, turn_id TEXT PRIMARY KEY, status TEXT, accepted_at_ms INTEGER, completed_at_ms INTEGER, accepted_sequence INTEGER);`);
  return { root, cwd, db, dbPath };
}

async function seedSession(
  db: DatabaseSync,
  root: string,
  id: string,
  cwd: string,
  options: SeedOptions,
): Promise<void> {
  const relative = sessionRelative(id);
  const history = path.join(root, "v2", "sessions", relative);
  await mkdir(history, { recursive: true });
  const messages = path.join(history, "messages.jsonl");
  await writeFile(messages, options.messages ?? "");
  await writeFile(
    path.join(history, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      layout: "v2-final-dated-session",
      sessionId: options.manifestSessionId ?? id,
      paths: { sessionDir: history, messages },
    }),
  );
  const workspace = options.workspace ?? cwd;
  seedCounter += 1;
  const turnId = `turn-${seedCounter}`;
  const msgId = `msg-${seedCounter}`;
  db.prepare(
    "INSERT INTO local_runtime_sessions (session_id, workspace_dir, history_relative_dir) VALUES (?, ?, ?)",
  ).run(id, workspace, relative);
  db.prepare(
    "INSERT INTO local_runtime_turn_ingress (session_id, turn_id, status, accepted_at_ms, completed_at_ms, accepted_sequence) VALUES (?, ?, 'completed', ?, ?, 1)",
  ).run(id, turnId, options.acceptedAtMs ?? null, options.completedAtMs ?? null);
  db.prepare(
    "INSERT INTO local_runtime_message_rows (id, session_id, msg_id, role, turn_id, data_json) VALUES (?, ?, ?, 'user', ?, ?)",
  ).run(
    seedCounter,
    id,
    msgId,
    turnId,
    JSON.stringify({ msg_id: msgId, turn_id: turnId, role: "user", msg_content: options.prompt }),
  );
}

const importerFor = (root: string) => new MiniMaxCodeSessionImport({ MINIMAX_DATA_DIR: root });

describe("MiniMax Code native Session import discovery", () => {
  it("lists resumable Sessions with browser-safe metadata and restores history through the nativeRef", async () => {
    const { root, cwd, db } = await makeRoot();
    const a = `mvs_${"0".repeat(32)}`;
    const b = `mvs_${"1".repeat(32)}`;
    const completedAt = Date.UTC(2026, 0, 1, 12, 0, 5);
    await seedSession(db, root, a, cwd, {
      prompt: "  Hello\n\tworld  ",
      acceptedAtMs: Date.UTC(2026, 0, 1, 12, 0, 0),
      completedAtMs: completedAt,
    });
    // No ingress timestamps: activity time falls back to the ledger file time.
    await seedSession(db, root, b, cwd, { prompt: "Second prompt" });
    db.close();

    const importer = importerFor(root);
    const listed = await importer.listCandidates();
    expect(listed.ok).toBe(true);
    if (!listed.ok) throw new Error(listed.error.message);
    expect(harnessSessionImportCandidateSchema.array().safeParse(listed.value).success).toBe(true);

    const byId = new Map(listed.value.map((candidate) => [candidate.nativeSessionId, candidate]));
    expect(byId.get(a)).toEqual({
      nativeSessionId: a,
      title: "Hello world",
      updatedAt: completedAt,
      cwd,
      running: null,
    });
    expect(byId.get(b)).toMatchObject({ title: "Second prompt", cwd, running: null });
    expect(typeof byId.get(b)?.updatedAt).toBe("number");

    const resolved = await importer.resolveCandidate(a);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error(resolved.error.message);
    expect(resolved.value.nativeRef).toEqual({
      harnessId: "minimax-code",
      nativeSessionId: a,
      locator: { kind: "mcode-data-root-v1", dataRoot: root },
      formatVersion: 1,
    });
    validateSessionRef(resolved.value.nativeRef, root);

    const snapshot = readHistory(root, cwd, resolved.value.nativeRef.nativeSessionId);
    expect(snapshot.turns[0]?.input).toContainEqual({ type: "text", text: "  Hello\n\tworld  " });
  });

  it("skips Sessions whose ledger, workspace or messages are not usable without failing the listing", async () => {
    const { root, cwd, db } = await makeRoot();
    const ok = `mvs_${"2".repeat(32)}`;
    const badManifest = `mvs_${"3".repeat(32)}`;
    const gone = `mvs_${"4".repeat(32)}`;
    const noUser = `mvs_${"5".repeat(32)}`;
    await seedSession(db, root, ok, cwd, { prompt: "Usable prompt" });
    await seedSession(db, root, badManifest, cwd, {
      prompt: "Wrong manifest",
      manifestSessionId: `mvs_${"c".repeat(32)}`,
    });
    await seedSession(db, root, gone, cwd, {
      prompt: "Gone workspace",
      workspace: path.join(root, "missing-project"),
    });
    await seedSession(db, root, noUser, cwd, { prompt: "Assistant only" });
    // The only message is an Assistant record: there is no user prompt to continue from.
    db.prepare("UPDATE local_runtime_message_rows SET role = 'assistant' WHERE session_id = ?").run(
      noUser,
    );
    db.close();

    const importer = importerFor(root);
    const listed = await importer.listCandidates();
    expect(listed).toMatchObject({ ok: true, value: [{ nativeSessionId: ok }] });
    for (const id of [badManifest, gone, noUser]) {
      expect(await importer.resolveCandidate(id)).toMatchObject({
        ok: false,
        error: { code: "sessionNotFound" },
      });
    }
  });

  it("keeps a duplicated Session identity out of the list", async () => {
    const { root, cwd, db } = await makeRoot();
    const dup = `mvs_${"6".repeat(32)}`;
    const other = `mvs_${"7".repeat(32)}`;
    const secondCwd = path.join(root, "second-project");
    await mkdir(secondCwd);
    // The native catalog would normally keep one row per ID; relax the fixture constraint so the
    // adapter's own ambiguity guard is what hides both copies.
    db.exec(
      "DROP TABLE local_runtime_sessions; CREATE TABLE local_runtime_sessions (session_id TEXT, workspace_dir TEXT, history_relative_dir TEXT);",
    );
    await seedSession(db, root, dup, cwd, { prompt: "Duplicate one" });
    await seedSession(db, root, dup, secondCwd, { prompt: "Duplicate two" });
    await seedSession(db, root, other, cwd, { prompt: "Single" });
    db.close();

    const importer = importerFor(root);
    expect(await importer.listCandidates()).toMatchObject({
      ok: true,
      value: [{ nativeSessionId: other }],
    });
    expect(await importer.resolveCandidate(dup)).toMatchObject({
      ok: false,
      error: { code: "sessionNotFound" },
    });
  });

  it("returns sessionNotFound when the selected Session disappears after listing", async () => {
    const { root, cwd, db } = await makeRoot();
    const a = `mvs_${"8".repeat(32)}`;
    await seedSession(db, root, a, cwd, { prompt: "Disappearing prompt" });
    db.close();

    const importer = importerFor(root);
    const listed = await importer.listCandidates();
    expect(listed).toMatchObject({ ok: true, value: [{ nativeSessionId: a }] });

    await rm(path.join(root, "v2", "sessions", sessionRelative(a)), {
      recursive: true,
      force: true,
    });
    expect(await importer.resolveCandidate(a)).toMatchObject({
      ok: false,
      error: { code: "sessionNotFound" },
    });
  });

  it("refuses discovery after the import scope closes", async () => {
    const { root, db } = await makeRoot();
    db.close();
    const importer = importerFor(root);
    await importer.close();
    expect(await importer.listCandidates()).toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
    expect(await importer.resolveCandidate(`mvs_${"9".repeat(32)}`)).toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
  });
});
