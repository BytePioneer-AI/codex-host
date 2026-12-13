import type { FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  THREAD_HANDOFF_METHOD,
  THREAD_HANDOFF_RETURN_METHOD,
  THREAD_HANDOFF_RETURN_PREVIEW_METHOD,
  TURN_NOTIFICATION_METHOD,
  threadHandoffResultSchema,
  threadHandoffReturnPreviewResultSchema,
  threadHandoffReturnResultSchema,
  type ClientChannelEvent,
} from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { AUTOMATIC_THREAD_DELIVERY } from "../src/delegation-types.js";
import {
  completePiTurn,
  createFixture,
  startExternalThread,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
} from "./app-server-host-fixture.js";

it.each(["watch", "watchSet"] as const)(
  "restores the former head's upstream notification exactly once after a handback moves its %s",
  async (kind) => {
    const registry = new DelegationControlRegistry({ watchOptions: { pollIntervalMs: 20 } });
    const fixture = createFixture({
      watchRebindRegistry: registry,
      handoffNotifications: registry.handoffNotifications.bind(registry),
      onDelegationApi: (api) => registry.register(api),
    });
    let requestId = 3;
    const startTurn = async (threadId: string) => {
      const id = await startPiTurn(fixture, threadId, requestId++);
      await fixture.collector.waitFor((event) => turnEvent(event, "turn/started", id));
      return id;
    };
    try {
      const target = await startPiThread(fixture);
      await completePiTurn(fixture, target, 2);
      const forward = await fixture.host.handleClientRequest(THREAD_HANDOFF_METHOD, {
        sourceThreadId: target,
        targetHarnessId: "pi",
      });
      if ("error" in forward) throw new Error(forward.error.message);
      const { threadId: source } = threadHandoffResultSchema.parse(forward.result);
      const sourceTurn = await startTurn(source);
      const sourceSession = fixture.adapter.sessions.at(-1)!;
      const child = await startExternalThread(fixture, "codexhost/pi-native", requestId++);
      const childTurn = await startTurn(child);
      const childSession = fixture.adapter.sessions.at(-1)!;
      const upstream = await startExternalThread(fixture, "codexhost/pi-native", requestId++);
      await startTurn(upstream);
      if (kind === "watch") {
        await registry.watch({ threadId: child, notifyThreadId: source, timeoutMs: 60_000 });
      } else {
        await registry.watchAll({
          callerThreadId: source,
          members: [{ threadId: child, turnId: childTurn }],
        });
      }
      await registry.watch({ threadId: source, notifyThreadId: upstream, timeoutMs: 60_000 });

      const events: Extract<ClientChannelEvent, { type: "changed" }>[] = [];
      fixture.host.clientEvents.subscribe((event) => {
        if (event.type === "changed" && event.threadId === source && event.completedTurn)
          events.push(event);
      });
      sourceSession.succeedTurn();
      await fixture.collector.waitFor((event) => turnEvent(event, "turn/completed", sourceTurn));
      expect(events).toMatchObject([
        { completedTurn: { id: sourceTurn }, delegationNotificationSuppressed: true },
      ]);
      const returned = await fixture.host.handleClientRequest(THREAD_HANDOFF_RETURN_METHOD, {
        sourceThreadId: source,
        targetThreadId: target,
        rebindWatches: true,
      });
      expect(returned).toMatchObject({ result: { reboundWatches: [{ kind }] } });
      childSession.succeedTurn();
      await vi.waitFor(async () => {
        const { watches, watchSets } = await registry.watches({ callerThreadId: target });
        expect(watches.some((w) => w.threadId === child)).toBe(false);
        expect(watchSets ?? []).toHaveLength(0);
        expect(watches).toContainEqual(
          expect.objectContaining({
            threadId: source,
            notifyThreadId: upstream,
            state: "pendingDelivery",
            turnId: sourceTurn,
          }),
        );
      });
      const restored = () => events.filter((e) => e.method === TURN_NOTIFICATION_METHOD);
      expect(restored()).toEqual([]);

      // The upstream recipient stayed busy through its six-hour delivery window.
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60 * 60_000 + 1);
      await vi.waitFor(async () => {
        const { watches } = await registry.watches();
        expect(watches).toContainEqual(
          expect.objectContaining({
            threadId: source,
            notifyThreadId: upstream,
            state: "undeliverable",
          }),
        );
        expect(watches).toContainEqual(
          expect.objectContaining({
            threadId: source,
            message: expect.stringContaining(`thread://${target}`),
          }),
        );
      });
      clock.mockRestore();
      const privateTurn = await startTurn(source);
      sourceSession.succeedTurn();
      await fixture.collector.waitFor((event) => turnEvent(event, "turn/completed", privateTurn));
      const lastReply = events.find((event) => event.completedTurn?.id === privateTurn);
      expect(lastReply?.method).toBe("turn/completed");
      expect(lastReply?.delegationNotificationSuppressed).not.toBe(true);
      expect(restored()).toMatchObject([
        { completedTurn: { id: sourceTurn, status: "completed" } },
      ]);
    } finally {
      vi.restoreAllMocks();
      registry.close();
      await stopFixture(fixture);
    }
  },
);

it.each([true, false])(
  "routes round-trip child notifications to exactly one receiver with rebindWatches=%s",
  async (rebindWatches) => {
    const registry = new DelegationControlRegistry({ watchOptions: { pollIntervalMs: 20 } });
    const sessions = new Map<string, FakeHarnessSession>();
    const sent = Promise.withResolvers<void>();
    const releaseAck = Promise.withResolvers<void>();
    const deliveries: Array<{ receiver: string; text: string }> = [];
    let holdAckFor: string | undefined;
    const fixture = createFixture({
      watchRebindRegistry: registry,
      onDelegationApi: (owner) =>
        registry.register({
          ...owner,
          async send(input) {
            const result = await owner.send(input);
            if (input[AUTOMATIC_THREAD_DELIVERY]) {
              sessions.get(input.threadId)!.succeedTurn();
              await fixture.collector.waitFor((m) => turnEvent(m, "turn/completed", result.turnId));
              deliveries.push({ receiver: input.threadId, text: input.message });
              if (holdAckFor && input.message.includes(holdAckFor)) {
                sent.resolve();
                await releaseAck.promise;
              }
            }
            return result;
          },
        }),
    });
    const call = async (method: string, params: JsonObject) => {
      const reply = await fixture.host.handleClientRequest(method, params);
      if ("error" in reply) throw new Error(reply.error.message);
      return reply.result;
    };
    let requestId = 3;
    const child = async () => {
      const threadId = await startExternalThread(fixture, "codexhost/pi-native", requestId++);
      sessions.set(threadId, fixture.adapter.sessions.at(-1)!);
      const turnId = await startPiTurn(fixture, threadId, requestId++);
      await fixture.collector.waitFor((m) => turnEvent(m, "turn/started", turnId));
      return { threadId, turnId };
    };
    try {
      const original = await startPiThread(fixture);
      sessions.set(original, fixture.adapter.sessions[0]!);
      await completePiTurn(fixture, original, 2);
      const single = await child();
      const mail = await child();
      const flight = await child();
      for (const { threadId } of [single, flight]) {
        await registry.watch({ threadId, notifyThreadId: original, timeoutMs: 60_000 });
      }
      const set = await registry.watchAll({ callerThreadId: original, members: [single, mail] });
      const followUp = "Check the follow-up.";
      await expect(
        registry.mail({
          threadId: mail.threadId,
          callerThreadId: original,
          message: followUp,
          watch: { notifyThreadId: original, timeoutMs: 60_000 },
        }),
      ).resolves.toMatchObject({ delivery: "mailbox", watch: { state: "afterDelivery" } });

      const forward = threadHandoffResultSchema.parse(
        await call(THREAD_HANDOFF_METHOD, {
          sourceThreadId: original,
          targetHarnessId: "pi",
          rebindWatches: true,
        }),
      );
      const successor = forward.threadId;
      sessions.set(successor, fixture.adapter.sessions.at(-1)!);
      await completePiTurn(fixture, successor, requestId++, fixture.adapter.sessions.length - 1);
      // Leave the acknowledgement outstanding after the successor has handled the wake.
      holdAckFor = flight.threadId;
      sessions.get(flight.threadId)!.succeedTurn();
      await sent.promise;

      const params = { sourceThreadId: successor, targetThreadId: original, rebindWatches };
      const preview = threadHandoffReturnPreviewResultSchema.parse(
        await call(THREAD_HANDOFF_RETURN_PREVIEW_METHOD, params),
      );
      const result = threadHandoffReturnResultSchema.parse(
        await call(THREAD_HANDOFF_RETURN_METHOD, params),
      );
      const snapshotHeading = "## Watch snapshot (proposed takeover at handback)";
      for (const packet of [preview.handoffReturn, result.handoffReturn]) {
        if (rebindWatches) expect(packet.preview).toContain(snapshotHeading + "\nEntries: 3");
        else expect(packet.preview).not.toContain(snapshotHeading);
      }
      const receiver = rebindWatches ? original : successor;
      expect(forward.reboundWatches).toHaveLength(4);
      if (rebindWatches) {
        expect(result.reboundWatches).toEqual(
          forward.reboundWatches!.filter((w) => w.threadId !== flight.threadId),
        );
        expect(result.inFlightWatches).toMatchObject([
          { threadId: flight.threadId, kind: "watch" },
        ]);
        expect(result.watchRebindFailures ?? []).toEqual([]);
      } else {
        expect(result.reboundWatches ?? []).toEqual([]);
        expect(result.inFlightWatches ?? []).toEqual([]);
      }
      expect(
        await registry.getWatchSetSnapshot({
          callerThreadId: receiver,
          watchSetId: set.watchSetId,
        }),
      ).toMatchObject({
        notifyThreadId: receiver,
        members: [{ requestedTurnId: single.turnId }, { requestedTurnId: mail.turnId }],
      });
      releaseAck.resolve();
      sessions.get(single.threadId)!.succeedTurn();
      sessions.get(mail.threadId)!.succeedTurn();
      await vi.waitFor(
        async () => {
          const remaining = await registry.watches({ callerThreadId: receiver });
          expect(
            remaining.watches.filter((w) => w.message === undefined || w.message === followUp),
          ).toEqual([]);
          expect(remaining.watchSets ?? []).toEqual([]);
        },
        { timeout: 5000 },
      );
      const recipients = (fragment: string) =>
        deliveries.flatMap(({ text, receiver }) =>
          text
            .split("\n")
            .filter((line) => line.includes(fragment))
            .map(() => receiver),
        );
      expect(recipients(followUp)).toEqual([mail.threadId]);
      expect(recipients(`Watch set ${set.watchSetId}:`)).toEqual([receiver]);
      // Each child appears in the set summary and in its own completion notification.
      for (const id of [single.threadId, mail.threadId])
        expect(recipients(`(thread://${id}): completed`)).toEqual([receiver, receiver]);
      expect(recipients(`(thread://${flight.threadId}): completed`)).toEqual([successor]);
    } finally {
      releaseAck.resolve();
      registry.close();
      await stopFixture(fixture);
    }
  },
);
