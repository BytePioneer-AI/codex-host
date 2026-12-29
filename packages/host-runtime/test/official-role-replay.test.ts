import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { OfficialRoleReplay, roleInsertion } from "../src/codex-runtime/official-role-replay.js";

it("restores a Host-injected Role prefix while preserving a user tag", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codexhost-role-replay-"));
  try {
    const replay = new OfficialRoleReplay(home, () => undefined);
    const role = '<codexhost_role slug="reviewer">\nPrivate instructions\n</codexhost_role>';
    const original = "<codexhost_role>quoted by the user</codexhost_role>\nrequest";
    const sent = role + "\n\n" + original;
    const receipt = roleInsertion(sent, original);
    const item = { type: "userMessage", content: [{ type: "text", text: sent }] };
    await replay.notification(
      "item/completed",
      { threadId: "thread", turnId: "turn", item },
      () => receipt,
    );
    expect((item.content[0] as { text: string }).text).toBe(original);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
