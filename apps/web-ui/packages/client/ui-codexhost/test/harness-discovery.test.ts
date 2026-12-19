import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  InputTriggerCandidate,
  InputTriggerSource,
} from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import { afterEach, expect, it, vi } from "vitest";
import { SKILL_REFERENCE_SOURCE } from "@codexhost/shared-contracts/skill-reference";
import { HARNESS_COMMAND_SOURCE } from "../src/client/harness-command-reference.ts";
import { registerHarnessDiscovery } from "../src/client/harness-discovery.tsx";
import { registerSkillLibrary } from "../src/client/skill-library.tsx";

const commands = [
  { id: "native.compact", invocation: "/compact", label: "Compact", argumentMode: "text" },
  { id: "native.cost", invocation: "/cost", label: "Cost", argumentMode: "none" },
];

afterEach(() => vi.unstubAllGlobals());

it.each(commands)(
  "lists and executes $invocation directly in a remote Peer session",
  async (command) => {
    const sessionId = "web-remote:session" as SessionId;
    const row = {
      blank: false,
      running: false,
      projectionValues: {
        nativeDiscovery: true,
        remoteHost: { state: "connected" },
        threadReference: { hostId: "remote-peer:peer-1" },
      },
    };
    const requests: Array<{ method: string; args: unknown }> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const { method, payload } = JSON.parse(String(init.body));
      requests.push({ method, args: payload.args });
      const value = method === "codexhost/threadCommands" ? { commands } : { accepted: true };
      return Response.json({ result: { ok: true, value } });
    });
    const noopSubscribe = () => () => {};
    const notify = vi.fn();
    const composer = { state: { getSnapshot: () => ({ draftRev: 1 }) }, notify };
    const scope = { get: () => ({ input: { for: () => composer } }) };
    const sources = new Map<string, InputTriggerSource>();
    registerHarnessDiscovery({
      get: () => ({ generation: { getSnapshot: () => ({}), subscribe: noopSubscribe } }),
      locale: { bind: () => (key: string) => key },
      sessions: {
        list: { getSnapshot: () => ({ byId: { [sessionId]: row } }), subscribe: noopSubscribe },
        subagentAddress: () => undefined,
        scope: () => scope,
      },
      commandUi: { reservedNames: async () => new Set(["/permission"]) },
      effect: (start: () => void) => start(),
      remote: { $on: noopSubscribe },
      inputTriggers: {
        registerSource: (source: InputTriggerSource) => sources.set(source.name, source),
      },
    } as unknown as Context);

    const source = sources.get(HARNESS_COMMAND_SOURCE)!;
    const session = { sessionId };
    const req = {
      menuEpoch: {},
      query: "",
      position: "leading" as const,
      drilled: false,
      signal: new AbortController().signal,
    };
    const candidates = await source.candidates(session, req);
    expect(candidates.map((item) => item.name)).toEqual(["/compact", "/cost"]);
    const candidate = candidates.find((item) => item.value === command.id)!;
    expect(candidate.disabledReason).toBeUndefined();
    const pick = (item: InputTriggerCandidate) =>
      source.onPick({
        candidate: item,
        session,
        position: "leading",
        via: "menu",
        action: "pick",
        span: { start: 0, end: 0, draftRev: 1 },
      });

    row.projectionValues.remoteHost.state = "disconnected";
    expect(pick(candidate)).toBe("handled");
    expect(notify).toHaveBeenLastCalledWith("error", "discovery.offline");
    row.projectionValues.remoteHost.state = "connected";
    row.running = true;
    expect(pick(candidate)).toBe("handled");
    expect(notify).toHaveBeenLastCalledWith("error", "discovery.busy");
    row.running = false;
    expect(pick(candidate)).toBe("handled");
    expect(pick(candidate)).toBe("handled");
    expect(notify).toHaveBeenLastCalledWith("error", "discovery.pending");
    expect(requests).toEqual([
      { method: "codexhost/threadCommands", args: { request: { sessionId } } },
      {
        method: "codexhost/executeThreadCommand",
        args: { request: { sessionId, commandId: command.id } },
      },
    ]);
  },
);

it("lists external Harness draft commands, disables direct commands until a conversation starts, and refreshes after submit", async () => {
  const sessionId = "draft:antigravity" as SessionId;
  const row = {
    blank: true,
    running: false,
    projectionValues: {
      nativeDiscovery: false,
      modelSelection: { next: { provider: "antigravity" } },
      harnessIdentity: { id: "antigravity" },
      threadReference: { hostId: "local" },
    },
  };
  const draftCatalog = {
    source: "static" as const,
    commands: [
      { id: "antigravity.plan", invocation: "/plan", label: "Plan", argumentMode: "text" },
      { id: "antigravity.compact", invocation: "/compact", label: "Compact", argumentMode: "text" },
      { id: "antigravity.status", invocation: "/status", label: "Status", argumentMode: "none" },
    ],
  };
  const requests: Array<{ method: string; args: unknown }> = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { method, payload } = JSON.parse(String(init.body));
    requests.push({ method, args: payload.args });
    return Response.json({ result: { ok: true, value: draftCatalog } });
  });
  const listListeners = new Set<() => void>();
  const subscribeList = (listener: () => void) => {
    listListeners.add(listener);
    return () => listListeners.delete(listener);
  };
  const noopSubscribe = () => () => {};
  const notify = vi.fn();
  const composer = { state: { getSnapshot: () => ({ draftRev: 1 }) }, notify };
  const scope = { get: () => ({ input: { for: () => composer } }) };
  const sources = new Map<string, InputTriggerSource>();
  registerHarnessDiscovery({
    get: () => ({ generation: { getSnapshot: () => ({}), subscribe: noopSubscribe } }),
    locale: { bind: () => (key: string) => key },
    sessions: {
      list: { getSnapshot: () => ({ byId: { [sessionId]: row } }), subscribe: subscribeList },
      subagentAddress: () => undefined,
      scope: () => scope,
    },
    commandUi: { reservedNames: async () => new Set(["/permission"]) },
    effect: (start: () => void) => start(),
    remote: { $on: noopSubscribe },
    inputTriggers: {
      registerSource: (source: InputTriggerSource) => sources.set(source.name, source),
    },
  } as unknown as Context);

  const source = sources.get(HARNESS_COMMAND_SOURCE)!;
  const session = { sessionId };
  const req = {
    menuEpoch: {},
    query: "",
    position: "leading" as const,
    drilled: false,
    signal: new AbortController().signal,
  };
  const candidates = await source.candidates(session, req);
  expect(candidates.map((item) => item.name)).toEqual([
    "/plan",
    "/compact",
    "/status",
    "discovery.static",
  ]);
  const plan = candidates.find((item) => item.value === "antigravity.plan")!;
  const compact = candidates.find((item) => item.value === "antigravity.compact")!;
  const status = candidates.find((item) => item.value === "antigravity.status")!;
  expect(plan.disabledReason).toBeUndefined();
  expect(compact.disabledReason).toBe("discovery.requiresConversation");
  expect(status.disabledReason).toBe("discovery.requiresConversation");

  const pick = (item: InputTriggerCandidate) =>
    source.onPick({
      candidate: item,
      session,
      position: "leading",
      via: "menu",
      action: "pick",
      span: { start: 0, end: 0, draftRev: 1 },
    });

  expect(pick(compact)).toBe("handled");
  expect(pick(status)).toBe("handled");
  expect(pick(plan)).toMatchObject({ insert: { label: "/plan" } });
  expect(requests).toEqual([
    { method: "codexhost/threadCommands", args: { request: { sessionId } } },
  ]);

  // Transitioning from draft to submitted Thread invalidates cached draft state.
  row.blank = false;
  row.projectionValues.nativeDiscovery = true;
  for (const listener of listListeners) listener();
  const submittedCandidates = await source.candidates(session, req);
  expect(
    submittedCandidates.find((item) => item.value === "antigravity.compact")?.disabledReason,
  ).toBeUndefined();
  expect(requests).toHaveLength(2);
});

it("prewarms local native commands and serves cached rows immediately across menu opens while revalidating in background", async () => {
  const sessionId = "local:antigravity" as SessionId;
  const row = {
    blank: false,
    running: false,
    projectionValues: {
      nativeDiscovery: true,
      harnessIdentity: { id: "antigravity" },
      threadReference: { hostId: "local" },
    },
  };
  let callIndex = 0;
  let resolveRevalidate: ((value: Response) => void) | undefined;
  vi.stubGlobal("fetch", async () => {
    callIndex += 1;
    if (callIndex === 1) {
      return Response.json({
        result: {
          ok: true,
          value: {
            source: "static",
            commands: [
              { id: "antigravity.plan", invocation: "/plan", label: "Plan", argumentMode: "text" },
            ],
          },
        },
      });
    }
    return await new Promise<Response>((resolve) => {
      resolveRevalidate = resolve;
    });
  });
  const noopSubscribe = () => () => {};
  const notify = vi.fn();
  const composer = { state: { getSnapshot: () => ({ draftRev: 1 }) }, notify };
  const scope = { get: () => ({ input: { for: () => composer } }) };
  const sources = new Map<string, InputTriggerSource>();
  registerHarnessDiscovery({
    get: () => ({ generation: { getSnapshot: () => ({}), subscribe: noopSubscribe } }),
    locale: { bind: () => (key: string) => key },
    sessions: {
      list: { getSnapshot: () => ({ byId: { [sessionId]: row } }), subscribe: noopSubscribe },
      subagentAddress: () => undefined,
      scope: () => scope,
    },
    modelDirectories: {
      harnessCatalog: { getSnapshot: () => ({ value: { groups: [] } }), subscribe: noopSubscribe },
    },
    commandUi: { reservedNames: async () => new Set(["/permission"]) },
    effect: (start: () => void) => start(),
    remote: { $on: noopSubscribe },
    inputTriggers: {
      registerSource: (source: InputTriggerSource) => sources.set(source.name, source),
    },
  } as unknown as Context);

  const source = sources.get(HARNESS_COMMAND_SOURCE)!;
  const session = { sessionId };
  const listener = vi.fn();
  const unsub = source.subscribeCandidates?.(session, listener);

  // Scope-birth warm pre-fetches local native commands.
  source.warm?.(session);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(callIndex).toBe(1);

  // Opening the menu returns the warmed snapshot immediately even while revalidation is still pending.
  const firstEpoch = {};
  const immediate = await source.candidates(session, {
    menuEpoch: firstEpoch,
    query: "",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  expect(immediate.map((item) => item.name)).toEqual(["/plan", "discovery.static"]);
  expect(callIndex).toBe(2);
  expect(listener).not.toHaveBeenCalled();

  // Picking the cached row succeeds before background revalidation completes.
  const pickOutcome = source.onPick({
    candidate: immediate[0]!,
    session,
    position: "leading",
    via: "menu",
    action: "pick",
    span: { start: 0, end: 0, draftRev: 1 },
  });
  expect(pickOutcome).toMatchObject({ insert: { label: "/plan" } });

  // When background revalidation returns an updated live catalog, subscribers are notified to refresh in place.
  resolveRevalidate!(
    Response.json({
      result: {
        ok: true,
        value: {
          source: "live",
          commands: [
            { id: "antigravity.plan", invocation: "/plan", label: "Plan", argumentMode: "text" },
            {
              id: "antigravity.compact",
              invocation: "/compact",
              label: "Compact",
              argumentMode: "text",
            },
          ],
        },
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(listener).toHaveBeenCalledTimes(1);

  const refreshed = await source.candidates(session, {
    menuEpoch: firstEpoch,
    query: "",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  expect(refreshed.map((item) => item.name)).toEqual(["/plan", "/compact"]);
  unsub?.();
});

it("prewarms local skills and serves cached skills immediately while revalidating in background", async () => {
  const sessionId = "local:antigravity" as SessionId;
  const row = {
    blank: false,
    running: false,
    projectionValues: {
      nativeDiscovery: true,
      harnessIdentity: { id: "antigravity" },
      threadReference: { hostId: "local" },
    },
  };
  let callIndex = 0;
  let resolveRevalidate: ((value: Response) => void) | undefined;
  vi.stubGlobal("fetch", async () => {
    callIndex += 1;
    if (callIndex === 1) {
      return Response.json({
        result: {
          ok: true,
          value: {
            revision: 1,
            complete: true,
            skills: [
              {
                name: "review",
                path: "/repo/.agents/skills/review/SKILL.md",
                scope: "project",
                source: "agents",
              },
            ],
          },
        },
      });
    }
    return await new Promise<Response>((resolve) => {
      resolveRevalidate = resolve;
    });
  });
  const noopSubscribe = () => () => {};
  const sources = new Map<string, InputTriggerSource>();
  registerSkillLibrary({
    get: () => ({ generation: { getSnapshot: () => ({}), subscribe: noopSubscribe } }),
    locale: { bind: () => (key: string) => key },
    sessions: {
      list: { getSnapshot: () => ({ byId: { [sessionId]: row } }), subscribe: noopSubscribe },
      subagentAddress: () => undefined,
    },
    effect: (start: () => void) => start(),
    remote: { $on: noopSubscribe },
    inputTriggers: {
      registerSource: (source: InputTriggerSource) => sources.set(source.name, source),
    },
  } as unknown as Context);

  const source = sources.get(SKILL_REFERENCE_SOURCE)!;
  const session = { sessionId };
  const listener = vi.fn();
  const unsub = source.subscribeCandidates?.(session, listener);

  source.warm?.(session);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(callIndex).toBe(1);

  const epoch = {};
  const immediate = await source.candidates(session, {
    menuEpoch: epoch,
    query: "",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  expect(immediate.map((item) => item.name)).toEqual(["review"]);
  expect(callIndex).toBe(2);

  resolveRevalidate!(
    Response.json({
      result: {
        ok: true,
        value: {
          revision: 2,
          complete: true,
          skills: [
            {
              name: "review",
              path: "/repo/.agents/skills/review/SKILL.md",
              scope: "project",
              source: "agents",
            },
            {
              name: "release",
              path: "/repo/.agents/skills/release/SKILL.md",
              scope: "project",
              source: "agents",
            },
          ],
        },
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(listener).toHaveBeenCalledTimes(1);

  const refreshed = await source.candidates(session, {
    menuEpoch: epoch,
    query: "",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  expect(refreshed.map((item) => item.name)).toEqual(["review", "release"]);
  unsub?.();
});

it("waits for revalidation when a typed query has no cached match, and surfaces retry alongside cached items on background failure", async () => {
  const sessionId = "local:antigravity" as SessionId;
  const row = {
    blank: false,
    running: false,
    projectionValues: {
      nativeDiscovery: true,
      harnessIdentity: { id: "antigravity" },
      threadReference: { hostId: "local" },
    },
  };
  let callIndex = 0;
  vi.stubGlobal("fetch", async () => {
    callIndex += 1;
    if (callIndex === 1) {
      return Response.json({
        result: {
          ok: true,
          value: {
            source: "static",
            commands: [
              { id: "antigravity.plan", invocation: "/plan", label: "Plan", argumentMode: "text" },
            ],
          },
        },
      });
    }
    if (callIndex === 2) {
      return Response.json({
        result: {
          ok: true,
          value: {
            source: "live",
            commands: [
              { id: "antigravity.plan", invocation: "/plan", label: "Plan", argumentMode: "text" },
              {
                id: "antigravity.deploy",
                invocation: "/deploy",
                label: "Deploy",
                argumentMode: "text",
              },
            ],
          },
        },
      });
    }
    return Response.json({
      result: { ok: false, error: { code: "host/offline", message: "Host disconnected" } },
    });
  });
  const noopSubscribe = () => () => {};
  const notify = vi.fn();
  const composer = { state: { getSnapshot: () => ({ draftRev: 1 }) }, notify };
  const scope = { get: () => ({ input: { for: () => composer } }) };
  const sources = new Map<string, InputTriggerSource>();
  registerHarnessDiscovery({
    get: () => ({ generation: { getSnapshot: () => ({}), subscribe: noopSubscribe } }),
    locale: { bind: () => (key: string) => key },
    sessions: {
      list: { getSnapshot: () => ({ byId: { [sessionId]: row } }), subscribe: noopSubscribe },
      subagentAddress: () => undefined,
      scope: () => scope,
    },
    modelDirectories: {
      harnessCatalog: { getSnapshot: () => ({ value: { groups: [] } }), subscribe: noopSubscribe },
    },
    commandUi: { reservedNames: async () => new Set(["/permission"]) },
    effect: (start: () => void) => start(),
    remote: { $on: noopSubscribe },
    inputTriggers: {
      registerSource: (source: InputTriggerSource) => sources.set(source.name, source),
    },
  } as unknown as Context);

  const source = sources.get(HARNESS_COMMAND_SOURCE)!;
  const session = { sessionId };
  const listener = vi.fn();
  const unsub = source.subscribeCandidates?.(session, listener);

  // Warm with static catalog containing only /plan.
  source.warm?.(session);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(callIndex).toBe(1);

  // Non-empty query missing from static cache awaits live revalidation so the menu does not auto-close.
  const deployRows = await source.candidates(session, {
    menuEpoch: {},
    query: "deploy",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  expect(deployRows.map((item) => item.name)).toEqual(["/deploy"]);
  expect(callIndex).toBe(2);

  // Subsequent menu open returns cached items immediately; background failure surfaces a retry row.
  const failEpoch = {};
  const beforeFail = await source.candidates(session, {
    menuEpoch: failEpoch,
    query: "",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  expect(beforeFail.map((item) => item.name)).toEqual(["/plan", "/deploy"]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(listener).toHaveBeenCalledTimes(1);

  const withRetry = await source.candidates(session, {
    menuEpoch: failEpoch,
    query: "",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  expect(withRetry.map((item) => item.name)).toEqual(["/plan", "/deploy", "discovery.retry"]);
  // Typing within the same failed menuEpoch does not trigger duplicate requests.
  await source.candidates(session, {
    menuEpoch: failEpoch,
    query: "plan",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  expect(callIndex).toBe(3);

  const retryRow = withRetry.find((item) => item.value === "retry")!;
  expect(
    source.onPick({
      candidate: retryRow,
      session,
      position: "leading",
      via: "menu",
      action: "pick",
      span: { start: 0, end: 0, draftRev: 1 },
    }),
  ).toBe("refresh");
  unsub?.();
});

it("invalidates cached skill rows on connection state change and avoids duplicate retries when warm fails", async () => {
  const sessionId = "local:antigravity" as SessionId;
  const row = {
    blank: false,
    running: false,
    projectionValues: {
      nativeDiscovery: true,
      nativeConnection: { state: "connected" },
      harnessIdentity: { id: "antigravity" },
      threadReference: { hostId: "local" },
    },
  };
  let callIndex = 0;
  let rejectWarm: ((error: Error) => void) | undefined;
  vi.stubGlobal("fetch", async () => {
    callIndex += 1;
    if (callIndex === 1) {
      return await new Promise<Response>((_resolve, reject) => {
        rejectWarm = reject;
      });
    }
    return Response.json({
      result: {
        ok: true,
        value: {
          revision: 1,
          complete: true,
          skills: [
            {
              name: "review",
              path: "/repo/.agents/skills/review/SKILL.md",
              scope: "project",
              source: "agents",
            },
          ],
        },
      },
    });
  });
  const listListeners = new Set<() => void>();
  const subscribeList = (listener: () => void) => {
    listListeners.add(listener);
    return () => listListeners.delete(listener);
  };
  const noopSubscribe = () => () => {};
  const sources = new Map<string, InputTriggerSource>();
  registerSkillLibrary({
    get: () => ({ generation: { getSnapshot: () => ({}), subscribe: noopSubscribe } }),
    locale: { bind: () => (key: string) => key },
    sessions: {
      list: { getSnapshot: () => ({ byId: { [sessionId]: row } }), subscribe: subscribeList },
      subagentAddress: () => undefined,
    },
    effect: (start: () => void) => start(),
    remote: { $on: noopSubscribe },
    inputTriggers: {
      registerSource: (source: InputTriggerSource) => sources.set(source.name, source),
    },
  } as unknown as Context);

  const source = sources.get(SKILL_REFERENCE_SOURCE)!;
  const session = { sessionId };

  // Menu joins an in-flight warm() that then rejects; typing in the same menuEpoch must not refetch.
  source.warm?.(session);
  const failedEpoch = {};
  const pendingCandidates = source.candidates(session, {
    menuEpoch: failedEpoch,
    query: "",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  rejectWarm!(new Error("boom"));
  const failedRows = await pendingCandidates;
  expect(failedRows.map((item) => item.name)).toEqual(["skills.retry"]);
  await source.candidates(session, {
    menuEpoch: failedEpoch,
    query: "rev",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  expect(callIndex).toBe(1);

  // Reopening retries cleanly and returns skills.
  const okRows = await source.candidates(session, {
    menuEpoch: {},
    query: "",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  expect(okRows.map((item) => item.name)).toEqual(["review"]);

  // Changing connection state invalidates cached skill snapshot so stale picks are rejected.
  row.projectionValues.nativeConnection.state = "reconnecting";
  for (const listener of listListeners) listener();
  expect(
    source.onPick({
      candidate: okRows[0]!,
      session,
      position: "leading",
      via: "menu",
      action: "pick",
      span: { start: 0, end: 0, draftRev: 1 },
    }),
  ).toBe("handled");
});
