import { appendFile, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MappingStore, UnconfirmedHandoffInjection } from "@codexhost/mapping-store";
import { harnessIdSchema, hostThreadIdSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";
import { expect, it } from "vitest";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { ExternalThreadRepository } from "../src/external-thread-repository.js";
import { GroupRoomHost } from "../src/group-room-host.js";
import { ThreadHandoffReturns } from "../src/thread-handoff-return.js";

it.each(["lost injection reply", "failed link rename"] as const)(
  "recovers a native handback after %s without resending it or changing the confirmed request",
  async (failure) => {
    const directory = await mkdtemp(path.join(tmpdir(), "handback-recovery-"));
    const rollout = path.join(directory, "history.jsonl");
    const original = hostThreadIdSchema.parse("original"),
      successor = hostThreadIdSchema.parse("successor");
    const firstTurn = hostTurnIdSchema.parse("first-turn");
    const nextTurn = hostTurnIdSchema.parse("next-turn");
    const sent: string[] = [];
    const notified: string[][] = [];
    const packet = (text: string) =>
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text }],
        },
      }) + "\n";
    const linksFile = path.join(directory, "store", "handoffs", "links.json");
    let tail = firstTurn;
    const start = async (shared?: ExternalThreadRepository) => {
      const repository =
        shared ??
        new ExternalThreadRepository(
          new MappingStore({ directory: path.join(directory, "store") }),
        );
      if (!shared) await repository.initialize();
      const groups = new GroupRoomHost({
        store: repository,
        getRole: async () => null,
        getThread: async () => null,
        createThread: async () => {
          throw Error("unexpected thread creation");
        },
        startTurn: async () => {
          throw Error("unexpected turn");
        },
        activeTurn: () => undefined,
        changed() {},
        diagnose() {},
      });
      const watches = new DelegationControlRegistry();
      const service = new ThreadHandoffReturns({
        watchRebindRegistry: watches,
        repository,
        groups,
        reservations: new Map(),
        local: async () => true,
        history: async (threadId) => ({
          threadId,
          harnessId: harnessIdSchema.parse("codex"),
          cwd: "",
          archived: false,
          busy: false,
          turns:
            threadId === successor
              ? [
                  {
                    id: tail,
                    completedAtMs: 200,
                    status: "completed",
                    items: [{ type: "agentMessage", text: "Checked settings", phase: "final" }],
                  },
                ]
              : [],
        }),
        children: async () => [
          { threadId: "child", title: "Check", status: "running", harnessId: "pi" },
        ],
        nativeRollout: () => open(rollout),
        inject: async (_target, text) => {
          sent.push(text);
          if (failure === "lost injection reply")
            throw new UnconfirmedHandoffInjection("Disconnected after dispatch");
          await rename(linksFile, linksFile + ".prior");
          await mkdir(linksFile);
        },
        changed() {},
        notify: async (source, target) => {
          notified.push([source, target]);
        },
        diagnose() {},
      });
      return {
        repository,
        service,
        close: async () => {
          await watches.close();
          groups.close();
          if (!shared) await repository.close();
        },
      };
    };
    const rebindWatches = failure === "failed link rename";
    const params = {
      sourceThreadId: successor,
      targetThreadId: original,
      lastTurnId: firstTurn,
      rebindWatches,
    };
    let runtime = await start();
    try {
      await runtime.service.link({
        sourceThreadId: original,
        targetThreadId: successor,
        provider: "example-plugin",
        createdAtMs: 100,
      });
      await expect(runtime.service.preview(params)).rejects.toMatchObject({
        code: "RUNTIME_UNREACHABLE",
        details: { retryable: true },
        message: expect.stringMatching(/first Turn.*access to its saved history/i),
      });
      expect(sent).toEqual([]);
      expect(await runtime.repository.getPendingThreadHandoffReturn(original)).toBeUndefined();
      await writeFile(
        rollout,
        JSON.stringify({ type: "session_meta", payload: { id: original } }) + "\n",
      );
      const preview = await runtime.service.preview(params);
      await appendFile(rollout, packet(preview.handoffReturn.preview));
      await expect(runtime.service.handback(params)).rejects.toThrow(
        failure === "lost injection reply"
          ? "Disconnected after dispatch"
          : "Retry the original handback",
      );
      if (failure === "failed link rename") {
        await rm(linksFile, { recursive: true });
        await rename(linksFile + ".prior", linksFile);
        // A confirmed injection can finish publication even if its rollout is offline.
        await rename(rollout, rollout + ".offline");
      }
      expect(sent).toEqual([preview.handoffReturn.preview]);
      await runtime.close();
      runtime = await start();
      tail = nextTurn;
      await expect(
        runtime.service.handback({ sourceThreadId: successor, targetThreadId: original }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        runtime.service.handback({ ...params, lastTurnId: nextTurn }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        runtime.service.handback({
          ...params,
          sourceThreadId: hostThreadIdSchema.parse("different"),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        runtime.service.handback({ ...params, rebindGroupMembers: true }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      if (failure === "lost injection reply") {
        await expect(runtime.service.handback(params)).rejects.toThrow("did not confirm");
      }
      expect((await runtime.service.chain({ threadId: original })).headThreadId).toBe(successor);
      const other = hostThreadIdSchema.parse("another-leg");
      await runtime.service.link({
        sourceThreadId: successor,
        targetThreadId: other,
        provider: "example-plugin",
      });
      await expect(runtime.service.handback(params)).rejects.toMatchObject({ code: "CONFLICT" });
      if (failure === "lost injection reply") {
        await expect(
          runtime.service.preview({ sourceThreadId: other, targetThreadId: original }),
        ).rejects.toMatchObject({
          code: "CONFLICT",
        });
        await appendFile(rollout, packet(preview.handoffReturn.preview));
      }
      await runtime.service.unlink({ targetThreadId: other, provider: "example-plugin" });

      const frozen = await runtime.service.preview({ ...params, rebindWatches: !rebindWatches });
      expect(frozen).toMatchObject({ pendingRebindWatches: rebindWatches });
      await expect(
        runtime.service.handback({ ...params, rebindWatches: !rebindWatches }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      const secondHost = await start(runtime.repository);
      try {
        const attempts = await Promise.allSettled([
          runtime.service.handback(params),
          secondHost.service.handback(params),
        ]);
        expect(
          attempts.filter((a) => a.status === "fulfilled").map((a) => a.value.handoffReturn),
        ).toEqual([frozen.handoffReturn]);
      } finally {
        await secondHost.close();
      }
      expect((await runtime.service.chain({ threadId: original })).headThreadId).toBe(original);
      expect(sent).toHaveLength(1);
      expect(notified).toEqual([[successor, original]]);
    } finally {
      await runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
