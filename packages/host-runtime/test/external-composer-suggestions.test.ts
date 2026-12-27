import type { HarnessSampleRequest, TurnStartCommand } from "@codexhost/harness-adapter";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  COMPOSER_SUGGESTION_METHOD,
  hostTurnIdSchema,
  type ClientChannelEvent,
} from "@codexhost/shared-contracts";
import { afterEach, expect, it, vi } from "vitest";

import { createFixture, stopFixture } from "./app-server-host-fixture.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

/** A shared Host whose external Harness generates composer suggestions itself. */
async function pages() {
  const fixture = createFixture({ externalOnly: true });
  cleanup.push(() => stopFixture(fixture));
  await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
  const received: ClientChannelEvent[] = [];
  fixture.host.clientEvents.subscribe((event) => received.push(event), undefined, {
    composerSuggestion: true,
  });
  const request = async (method: string, params: JsonObject): Promise<JsonObject> => {
    const reply = await fixture.host.handleClientRequest(method, params);
    if (!("result" in reply)) throw new Error(JSON.stringify(reply));
    return reply.result as JsonObject;
  };
  return {
    request,
    suggestions: () => received.filter((event) => event.type === "composer-suggestion"),
    page: (action: "subscribe" | "unsubscribe", threadId: string) =>
      request(COMPOSER_SUGGESTION_METHOD, { action, threadId, consumerId: "page" }),
    reportSwitch: (enabled: boolean) =>
      request(COMPOSER_SUGGESTION_METHOD, { action: "switch", enabled }),
    async openThread(supported = true) {
      const { thread } = await request("thread/start", {
        model: "codexhost/pi-native",
        cwd: "/synthetic",
      });
      const threadId = String((thread as JsonObject).id);
      const session = fixture.adapter.sessions.at(-1);
      if (!session) throw new Error("Expected an external Session");
      if (supported) Object.assign(session.capabilities, { composerSuggestions: true });
      const execute = vi.spyOn(session, "execute");
      const idle = () =>
        vi.waitFor(async () =>
          expect((await fixture.host.clientSnapshot(threadId)).thread.status).toMatchObject({
            type: "idle",
          }),
        );
      return {
        threadId,
        session,
        idle,
        /** Choice of every Turn the Harness was asked to start. */
        choices: () =>
          execute.mock.calls
            .map(([command]) => command as TurnStartCommand)
            .filter((command) => command.type === "turn.start")
            .map((command) => command.composerSuggestions),
        async send(text: string, delivery?: "queue") {
          const { turn } = await request("turn/start", {
            threadId,
            input: [{ type: "text", text }],
            ...(delivery ? { delivery } : {}),
          });
          return hostTurnIdSchema.safeParse((turn as JsonObject | undefined)?.id).data;
        },
      };
    },
  };
}

it("asks an external Harness for suggestions while a page shows them and forwards the result", async () => {
  const { page, openThread, suggestions } = await pages();
  const thread = await openThread();
  await thread.send("first");
  thread.session.succeedTurn();
  await thread.idle();

  await page("subscribe", thread.threadId);
  const turnId = await thread.send("second");
  if (!turnId) throw new Error("Expected a started Turn");
  thread.session.emitEvent({ type: "turn.suggestion", turnId, text: "late for the first Turn" });
  thread.session.succeedTurn();
  await thread.idle();
  thread.session.emitEvent({ type: "turn.suggestion", turnId, text: "run the tests" });
  await vi.waitFor(() =>
    expect(suggestions()).toMatchObject([
      { threadId: thread.threadId, sourceTurnId: turnId, text: "run the tests" },
    ]),
  );

  await page("unsubscribe", thread.threadId);
  await thread.send("third");
  thread.session.succeedTurn();
  await thread.idle();
  thread.session.emitEvent({ type: "turn.suggestion", turnId, text: "nobody is looking" });
  await thread.idle();
  expect(suggestions()).toHaveLength(1);
  expect(thread.choices()).toEqual([false, true, false]);
});

it("starts a new Thread with the last known switch because its page subscribes too late", async () => {
  const { page, openThread } = await pages();
  // A native Codex Thread also shows that the switch is on; other Harnesses never subscribe.
  await page("subscribe", "native-codex-thread");
  await page("unsubscribe", "native-codex-thread");
  const unsupported = await openThread(false);
  for (const text of ["first", "second"]) {
    await unsupported.send(text);
    unsupported.session.succeedTurn();
    await unsupported.idle();
  }

  const created = await openThread();
  await created.send("first");
  created.session.succeedTurn();
  await created.idle();
  // This page never subscribed, so its switch is off after all.
  await created.send("second");
  expect(created.choices()).toEqual([true, false]);

  const next = await openThread();
  await next.send("first");
  expect(next.choices()).toEqual([false]);
});

it("starts a new Thread with the switch its page reports, not with whether it left a Thread", async () => {
  const { page, reportSwitch, openThread } = await pages();
  const firstChoice = async () => {
    const thread = await openThread();
    await thread.send("first");
    return thread.choices();
  };
  await reportSwitch(true);
  expect(await firstChoice()).toEqual([true]);
  await page("subscribe", "native-codex-thread");
  await page("unsubscribe", "native-codex-thread");
  expect(await firstChoice()).toEqual([true]);
  await reportSwitch(false);
  expect(await firstChoice()).toEqual([false]);
});

it("starts queued messages with the latest sender's choice, even after its page has left", async () => {
  const { page, openThread } = await pages();
  const thread = await openThread();
  await page("subscribe", thread.threadId);
  await thread.send("first");
  await thread.send("queued", "queue");
  await page("unsubscribe", thread.threadId);
  thread.session.succeedTurn();
  await vi.waitFor(() => expect(thread.choices()).toEqual([true, true]));

  // The latest message decides for all of them: a switch turned off must not use quota any more.
  await page("subscribe", thread.threadId);
  await thread.send("sent with the switch on", "queue");
  await page("unsubscribe", thread.threadId);
  await thread.send("sent with the switch off", "queue");
  thread.session.succeedTurn();
  await vi.waitFor(() => expect(thread.choices()).toEqual([true, true, false]));
});

it("does not send the choice to a Session that cannot generate suggestions", async () => {
  const { page, openThread } = await pages();
  const thread = await openThread(false);
  await page("subscribe", thread.threadId);
  await thread.send("first");
  expect(thread.choices()).toEqual([undefined]);
});

/** A Thread whose Harness predicts nothing itself but answers one separate request. */
async function sampledThread() {
  const host = await pages();
  const thread = await host.openThread(false);
  const requests: Array<HarnessSampleRequest & { answer(text: string): void }> = [];
  Object.assign(thread.session, {
    sample: (request: HarnessSampleRequest) =>
      new Promise<string>((resolve) => requests.push({ ...request, answer: resolve })),
  });
  return { ...host, ...thread, requests };
}

it("samples a Harness that predicts nothing itself once per succeeded Turn", async () => {
  const { page, threadId, send, session, idle, requests, suggestions } = await sampledThread();
  await page("subscribe", threadId);
  const turnId = await send("add two numbers");
  session.appendText("def add(a, b): return a + b. Shall I write a test?");
  session.succeedTurn();
  await idle();
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]?.instructions).toContain("Suggest one short, concrete next message");
  expect(JSON.parse(requests[0]?.input ?? "")).toEqual([
    { role: "user", text: "add two numbers" },
    { role: "assistant", text: "def add(a, b): return a + b. Shall I write a test?" },
  ]);
  requests[0]?.answer('{"suggestion":"write the test"}');
  await vi.waitFor(() =>
    expect(suggestions()).toMatchObject([
      { threadId, sourceTurnId: turnId, text: "write the test" },
    ]),
  );
});

it("samples nothing for a failed Turn or while no page waits for a suggestion", async () => {
  const { page, threadId, send, session, idle, requests } = await sampledThread();
  await send("nobody is looking");
  session.succeedTurn();
  await idle();
  await page("subscribe", threadId);
  await send("this one fails");
  session.failTurn({ code: "nativeFailure", message: "Synthetic failure", retryable: true });
  await idle();
  expect(requests).toEqual([]);
});

it.each(["message", "leave"] as const)(
  "aborts a pending sample when it is overtaken (%s)",
  async (reason) => {
    const { page, threadId, send, session, idle, requests, suggestions } = await sampledThread();
    await page("subscribe", threadId);
    await send("first");
    session.succeedTurn();
    await idle();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    if (reason === "message") await send("second");
    else await page("unsubscribe", threadId);
    expect(requests[0]?.signal.aborted).toBe(true);
    requests[0]?.answer('{"suggestion":"too late"}');
    await new Promise((resolve) => setImmediate(resolve));
    expect(suggestions()).toEqual([]);
  },
);
