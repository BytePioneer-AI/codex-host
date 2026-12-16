import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import { CodeBuddyAdapter } from "../src/codebuddy-adapter.js";
import { fixture } from "./fixtures.js";

const adapters: CodeBuddyAdapter[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
});

async function setup() {
  const native = fixture();
  const adapter = new CodeBuddyAdapter(native);
  adapters.push(adapter);
  const result = await adapter.open({ kind: "create", cwd: process.cwd() });
  if (!result.ok) throw Error(result.error.message);
  const session = result.value;
  const outputs: HarnessOutput[] = [];
  void (async () => {
    for await (const output of session.outputs) outputs.push(output);
  })();
  const titles = () =>
    outputs.flatMap((output) =>
      output.kind === "event" && output.event.type === "session.title.changed"
        ? [output.event.title]
        : [],
    );
  const client = native.clients[0];
  if (!client) throw Error("Missing native client");
  return { client, titles };
}

describe("CodeBuddy native title updates", () => {
  it("publishes a generated ACP title", async () => {
    const f = await setup();
    f.client.update({ sessionUpdate: "session_info_update", title: "Ask arithmetic" });
    await vi.waitFor(() => expect(f.titles()).toEqual(["Ask arithmetic"]));
  });

  it("ignores duplicate and blank titles", async () => {
    const f = await setup();
    f.client.update({ sessionUpdate: "session_info_update", title: "Ask arithmetic" });
    await vi.waitFor(() => expect(f.titles()).toEqual(["Ask arithmetic"]));
    f.client.update({ sessionUpdate: "session_info_update", title: "Ask arithmetic" });
    f.client.update({ sessionUpdate: "session_info_update", title: "  " });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.titles()).toEqual(["Ask arithmetic"]);
  });
});
