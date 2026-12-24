import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { nativeAcceptance } from "../src/native-acceptance.js";
import { snapshotHistory } from "../src/native-import.js";
import { pendingTurn } from "../src/stop.js";
import {
  call,
  conversationId,
  createTurn,
  doneA,
  doneB,
  field,
  final,
  input,
  marker,
  receipt,
  requestId,
  success,
} from "./turn-fixture.js";

const user = "USER_REQUEST";
const system = "SYSTEM_MESSAGE";
const prior = { step_index: 0, type: "CHECKPOINT", source: "SYSTEM", status: "DONE" };
const header = "The following is a <SYSTEM_MESSAGE> from the system.\r\n\r\n";
const meta = "<ADDITIONAL_METADATA>outer</ADDITIONAL_METADATA>";
const setting = "<USER_SETTINGS_CHANGE>example</USER_SETTINGS_CHANGE>";
const envelope = "[Message] timestamp=1 sender=other priority=MESSAGE_PRIORITY_HIGH content=";
const quoted = (tag: string) =>
  "<" + tag + ">hello</" + tag + ">\n<ADDITIONAL_METADATA>example</ADDITIONAL_METADATA>";
const wrap = (tag: string, text: string) =>
  "<" + tag + ">\r\n" + text + "\r\n</" + tag + ">\r\n" + meta;
const marked = (text: string) => text + "\n\n" + marker;

async function prepare(tag: string, raw: string, logged: string, hook: boolean) {
  const fixture = await createTurn();
  const { db, bind, file } = fixture;
  const s = tag === system;
  const payload = s ? field(114, field(1, raw)) : field(19, field(2, raw));
  db.prepare("UPDATE steps SET step_type=?,metadata=?,step_payload=? WHERE idx=1").run(
    s ? 101 : 14,
    Buffer.from([24, s ? 5 : 4]),
    payload,
  );
  const req = {
    ...input,
    ...(s ? { type: "SYSTEM_MESSAGE", source: "SYSTEM" } : {}),
    content: logged,
  };
  await writeFile(
    file,
    [prior, req, call, doneA, doneB, final].map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  await bind(hook);
  return fixture;
}

const accepted = (home: string) =>
  nativeAcceptance(home, {
    requestId,
    expectedId: conversationId,
    afterLines: 1,
    projectId: randomUUID(),
  });

it.each([
  ["plain", user, "plain", "", false],
  ["different quoted tag", user, quoted(system), "", true],
  ["wrapped user", user, "explain\n" + quoted(user), "", true],
  ["wrapped system", system, "explain\n" + quoted(system), "", false],
  ["quoted settings", user, "<USER_REQUEST>hello</USER_REQUEST>" + setting, "", false],
  ["unpaired closing text", user, "explain </USER_REQUEST>\n" + setting, "", true],
  ["system introduction", system, "plain", header, false],
  ["literal header", user, envelope + "example", "", true],
  ["nested system introduction", system, quoted(system), header, true],
] as const)("keeps the original turn across %s", async (_, tag, text, prefix, hook) => {
  const raw = marked(text);
  const { home, retry } = await prepare(tag, raw, prefix + wrap(tag, raw), hook);
  expect.soft(await accepted(home)).toBe(conversationId);
  expect.soft(await retry()).toMatchObject(success);
  expect.soft(await pendingTurn(home, receipt)).toBeUndefined();
  expect(await snapshotHistory(home, conversationId)).toMatchObject([{ ...success, text }]);
});

it.each([
  ["ordinary quotation", user, "text\n" + marker + "\nend"],
  ["user quote followed by metadata", user, "quoted\n" + wrap(user, marker) + "\nend"],
  [
    "system quote followed by settings",
    system,
    "quoted\n<SYSTEM_MESSAGE>\n" + marker + "\n</SYSTEM_MESSAGE>" + setting + "\nend",
  ],
  ["native message", system, envelope + "quoted\n" + marker],
  ["duplicate marker", user, marker + "\n" + marker],
  ["other request", user, "[codexhost:" + randomUUID() + "]\n" + marker],
] as const)("does not bind a marker from %s", async (_, tag, raw) => {
  const { home, retry } = await prepare(tag, raw, wrap(tag, raw), true);
  expect.soft(await accepted(home)).toBeUndefined();
  expect.soft(await retry()).toBeUndefined();
  expect(await pendingTurn(home, receipt)).toBeDefined();
});

it("keeps a literal nested example in a manually entered App turn", async () => {
  const { home, file } = await createTurn();
  const text = "example\n" + quoted(user) + "\nend";
  const req = { ...input, content: wrap(user, text) };
  await writeFile(
    file,
    [prior, req, call, doneA, doneB, final].map((s) => JSON.stringify(s)).join("\n"),
  );
  expect(await snapshotHistory(home, conversationId)).toMatchObject([
    { requestId: "step-1", text, reply: final.content },
  ]);
});

it("keeps an inline tag literal in a raw App turn", async () => {
  const { home, file } = await createTurn();
  const text = "<USER_REQUEST>literal</USER_REQUEST>";
  await writeFile(
    file,
    [prior, { ...input, content: text }, call, doneA, doneB, final]
      .map((s) => JSON.stringify(s))
      .join("\n"),
  );
  expect(await snapshotHistory(home, conversationId)).toMatchObject([
    { requestId: "step-1", text, reply: final.content },
  ]);
});

it("keeps an unwrapped notification separate from an example in its message body", async () => {
  const raw = envelope + "quoted\n" + wrap(system, marker);
  const { home, retry } = await prepare(system, raw, raw, true);
  expect.soft(await accepted(home)).toBeUndefined();
  expect(await retry()).toBeUndefined();
});

it("keeps a quoted transcript in the second metadata field out of manual history", async () => {
  const example = wrap(
    user,
    wrap(user, "</USER_SETTINGS_CHANGE>").replace(meta, setting) + "\n" + marker,
  );
  const raw = "manual";
  const logged =
    wrap(user, raw) + "\n<USER_SETTINGS_CHANGE>\n" + example + "\n</USER_SETTINGS_CHANGE>";
  const { home } = await prepare(user, raw, logged, false);
  expect(await snapshotHistory(home, conversationId)).toMatchObject([
    { text: raw, requestId: "step-1" },
  ]);
});

it.each([user, system])(
  "preserves a multi-line %s example in a plain prompt with no outer wrapper",
  async (tag) => {
    const text = wrap(tag, "literal");
    const raw = marked(text);
    const { home, retry } = await prepare(tag, raw, raw, false);
    expect.soft(await accepted(home)).toBe(conversationId);
    expect.soft(await retry()).toMatchObject(success);
    expect(await snapshotHistory(home, conversationId)).toMatchObject([{ ...success, text }]);
  },
);

it.each([user, system])("supports compact %s wrappers around a marked prompt", async (tag) => {
  const text = "example";
  const raw = marked(text);
  const logged = "<" + tag + ">" + raw + "\n</" + tag + ">" + meta;
  const { home, retry } = await prepare(tag, raw, logged, false);
  expect.soft(await accepted(home)).toBe(conversationId);
  expect(await retry()).toMatchObject(success);
});

it("excludes a nested prompt and settings inside real metadata even with a trailing marker", async () => {
  const raw = "manual";
  const fields =
    "<ADDITIONAL_METADATA>\n" + wrap(user, marker) + "\n</ADDITIONAL_METADATA>\n" + setting;
  const { home } = await prepare(
    user,
    raw,
    "<USER_REQUEST>\nmanual\n</USER_REQUEST>\n" + fields,
    true,
  );
  expect(await accepted(home)).toBeUndefined();
  expect(await snapshotHistory(home, conversationId)).toMatchObject([
    { requestId: "step-1", text: raw, reply: final.content },
  ]);
});

it("keeps the request when a metadata value contains its own closing tag", async () => {
  const raw = marked("show the tag");
  const logged = wrap(user, raw) + "\n</ADDITIONAL_METADATA>\n" + setting;
  const { home, retry } = await prepare(user, raw, logged, false);
  expect.soft(await accepted(home)).toBe(conversationId);
  expect(await retry()).toMatchObject(success);
});

it("does not claim a quoted transcript at the end of an unwrapped prompt", async () => {
  const raw = "check this example\n" + wrap(user, marker);
  const { home, retry } = await prepare(user, raw, raw, true);
  expect.soft(await accepted(home)).toBeUndefined();
  expect(await retry()).toBeUndefined();
});

it.each(["", setting, meta, "<ADDITIONAL_METADATA>" + meta])(
  "ignores a marker in an unfinished metadata trailer after %s",
  async (prefix) => {
    const raw = "manual";
    const log =
      "<USER_REQUEST>\nmanual\n</USER_REQUEST>\n" + prefix + "<ADDITIONAL_METADATA>\n" + marker;
    const { home, retry } = await prepare(user, raw, log, true);
    expect.soft(await accepted(home)).toBeUndefined();
    expect(await retry()).toBeUndefined();
  },
);
