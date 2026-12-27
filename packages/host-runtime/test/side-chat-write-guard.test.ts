import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { hostThreadIdSchema } from "@codexhost/shared-contracts";
import { boundDelegationToken } from "../src/bearer-token.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import { projectDelegationThreadSnapshot } from "../src/delegation-snapshot.js";
import { delegationMetadataLookupHooks } from "../src/shared-delegation.js";
import {
  attachCallerAuthContext,
  type DelegationCallerAuthContext,
  type DelegationControlRegistration,
} from "../src/delegation-types.js";

function setupRegistry() {
  const parentId = hostThreadIdSchema.parse(randomUUID());
  const sideChatId = hostThreadIdSchema.parse(randomUUID());
  const otherId = hostThreadIdSchema.parse(randomUUID());

  const send = vi.fn(async (input: { threadId: string }) => ({
    threadId: input.threadId,
    turnId: "turn-1",
    harnessId: "codex" as const,
    status: "running" as const,
    next: { read: "", wait: "" },
  }));
  const cancel = vi.fn(async (input: { threadId: string }) => ({
    threadId: input.threadId,
    harnessId: "codex" as const,
    cancelled: true,
  }));
  const rename = vi.fn(async (input: { threadId: string; title: string }) => ({
    threadId: input.threadId,
    title: input.title,
  }));
  const answer = vi.fn(async (input: { threadId: string; interactionId: string }) => ({
    threadId: input.threadId,
    interactionId: input.interactionId,
    harnessId: "codex" as const,
    accepted: true,
  }));
  const read = vi.fn(async (input: { threadId: string; view: "messages" | "result" }) =>
    projectDelegationThreadSnapshot({
      threadId: input.threadId,
      view: input.view,
      harnessId: "codex",
      thread: {},
      turns: [],
      running: false,
    }),
  );

  const attachedParents = new Map<string, string>([[sideChatId, parentId]]);
  const registration: DelegationControlRegistration = {
    listHarnesses: vi.fn(async () => ({ harnesses: [] })),
    inspect: vi.fn(),
    start: vi.fn(),
    send,
    cancel,
    rename,
    read,
    wait: vi.fn(),
    answer,
    list: vi.fn(async () => ({ threads: [], nextCursor: null })),
    canHandleStart: () => true,
    ownsThread: (id) => id === parentId || id === sideChatId || id === otherId,
    attachedParent: async (id) => attachedParents.get(id),
    activeNativeThreadIds: () => [parentId, sideChatId, otherId],
  };
  const registry = new DelegationControlRegistry();
  registry.register(registration);
  return {
    parentId,
    sideChatId,
    otherId,
    registry,
    spies: { send, cancel, rename, answer, read },
  };
}

describe("side-chat write guard", () => {
  it("blocks attached side chat from mutating its parent via send, cancel, rename, answer, and mail", async () => {
    const { parentId, sideChatId, registry, spies } = setupRegistry();
    const sideAuth: DelegationCallerAuthContext = { kind: "agent", boundThreadId: sideChatId };

    await expect(
      registry.send(attachCallerAuthContext({ threadId: parentId, message: "hi" }, sideAuth)),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      registry.cancel(attachCallerAuthContext({ threadId: parentId }, sideAuth)),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      registry.rename(attachCallerAuthContext({ threadId: parentId, title: "hacked" }, sideAuth)),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      registry.answer(
        attachCallerAuthContext(
          { threadId: parentId, interactionId: "int-1", response: { action: "accept" } },
          sideAuth,
        ),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      registry.mail(attachCallerAuthContext({ threadId: parentId, message: "hi" }, sideAuth)),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Also verify HTTP /v1/thread/rename propagates callerAuth context.
    const server = await startDelegationControlServer({
      token: "test-token",
      api: registry,
    });
    try {
      const response = await fetch(`${server.endpoint}/v1/thread/rename`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${boundDelegationToken("test-token", sideChatId)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ threadId: parentId, title: "hacked" }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    } finally {
      await server.close();
    }

    expect(spies.send).not.toHaveBeenCalled();
    expect(spies.cancel).not.toHaveBeenCalled();
    expect(spies.rename).not.toHaveBeenCalled();
    expect(spies.answer).not.toHaveBeenCalled();

    // Read-only access to the parent thread remains allowed.
    const snapshot = await registry.read(
      attachCallerAuthContext({ threadId: parentId, view: "messages" }, sideAuth),
    );
    expect(snapshot.threadId).toBe(parentId);
    expect(spies.read).toHaveBeenCalledTimes(1);
  });

  it("allows self-writes, non-parent writes, parent-to-side-chat writes, and external clients", async () => {
    const { parentId, sideChatId, otherId, registry, spies } = setupRegistry();
    const sideAuth: DelegationCallerAuthContext = { kind: "agent", boundThreadId: sideChatId };
    const parentAuth: DelegationCallerAuthContext = { kind: "agent", boundThreadId: parentId };
    const externalAuth: DelegationCallerAuthContext = {
      kind: "external-client",
      client: "desktop-test",
    };

    await registry.rename(
      attachCallerAuthContext({ threadId: sideChatId, title: "self" }, sideAuth),
    );
    await registry.rename(attachCallerAuthContext({ threadId: otherId, title: "other" }, sideAuth));
    await registry.rename(
      attachCallerAuthContext({ threadId: sideChatId, title: "from-parent" }, parentAuth),
    );
    await registry.rename(
      attachCallerAuthContext({ threadId: parentId, title: "from-external" }, externalAuth),
    );
    expect(spies.rename).toHaveBeenCalledTimes(4);
  });

  it("exposes attachedParent through delegationMetadataLookupHooks", async () => {
    const parentId = hostThreadIdSchema.parse(randomUUID());
    const sideChatId = hostThreadIdSchema.parse(randomUUID());
    const hooks = delegationMetadataLookupHooks({
      getDelegationByChild: async () => undefined,
      findDelegationByRequest: async () => undefined,
      find: async (id) =>
        id === sideChatId ? ({ attachedToThreadId: parentId } as never) : undefined,
    });

    expect(await hooks.attachedParent?.(sideChatId)).toBe(parentId);
    expect(await hooks.attachedParent?.(parentId)).toBeUndefined();
    expect(await hooks.attachedParent?.("not-a-uuid")).toBeUndefined();
  });
});
