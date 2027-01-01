import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  InputTriggerCandidate,
  InputTriggerSource,
} from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import { afterEach, expect, it, vi } from "vitest";
import { SKILL_REFERENCE_SOURCE } from "@codexhost/shared-contracts/skill-reference";
import { HARNESS_COMMAND_SOURCE } from "../src/client/harness-command-reference.ts";
import {
  readPersistedHarnessCommandSnapshot,
  writePersistedHarnessCommandSnapshot,
} from "../src/client/harness-command-cache-storage.ts";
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

it("evicts remote skill cache on skills/changed, chains invalidated in-flight reads, and ignores warnings when awaiting uncached queries", async () => {
  const remoteId = "web-remote:peer-skills" as SessionId;
  const localId = "local:skills-race" as SessionId;
  const rowsById: Record<string, unknown> = {
    [remoteId]: {
      blank: false,
      running: false,
      projectionValues: {
        nativeDiscovery: true,
        harnessIdentity: { id: "antigravity" },
        remoteHost: { state: "connected" },
        threadReference: { hostId: "remote-peer:peer-1" },
      },
    },
    [localId]: {
      blank: false,
      running: false,
      projectionValues: {
        nativeDiscovery: true,
        harnessIdentity: { id: "antigravity" },
        threadReference: { hostId: "local" },
      },
    },
  };
  let remoteCalls = 0;
  let localCalls = 0;
  let resolveLocalFirst: ((value: Response) => void) | undefined;
  let resolveRemoteSecond: ((value: Response) => void) | undefined;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { payload } = JSON.parse(String(init.body));
    const sessionId = payload.args.sessionId;
    if (sessionId === remoteId) {
      remoteCalls += 1;
      if (remoteCalls === 1) {
        return Response.json({
          result: {
            ok: true,
            value: {
              revision: 1,
              complete: true,
              skills: [{ name: "alpha", path: "/r/alpha", scope: "project", source: "agents" }],
            },
          },
        });
      }
      return await new Promise<Response>((resolve) => {
        resolveRemoteSecond = resolve;
      });
    }
    localCalls += 1;
    if (localCalls === 1) {
      return await new Promise<Response>((resolve) => {
        resolveLocalFirst = resolve;
      });
    }
    if (localCalls === 2) {
      return Response.json({
        result: {
          ok: true,
          value: {
            revision: 2,
            complete: true,
            warnings: ["partial scan"],
            skills: [{ name: "review", path: "/l/review", scope: "project", source: "agents" }],
          },
        },
      });
    }
    return Response.json({
      result: {
        ok: true,
        value: {
          revision: 3,
          complete: true,
          skills: [
            { name: "review", path: "/l/review", scope: "project", source: "agents" },
            { name: "release", path: "/l/release", scope: "project", source: "agents" },
          ],
        },
      },
    });
  });

  const skillsChanged = new Set<() => void>();
  const noopSubscribe = () => () => {};
  const sources = new Map<string, InputTriggerSource>();
  registerSkillLibrary({
    get: () => ({ generation: { getSnapshot: () => ({}), subscribe: noopSubscribe } }),
    locale: { bind: () => (key: string) => key },
    sessions: {
      list: { getSnapshot: () => ({ byId: rowsById }), subscribe: noopSubscribe },
      subagentAddress: () => undefined,
    },
    effect: (start: () => void) => start(),
    remote: {
      $on: (event: string, listener: () => void) => {
        if (event === "codexhost/skills/changed") skillsChanged.add(listener);
        return () => skillsChanged.delete(listener);
      },
    },
    inputTriggers: {
      registerSource: (source: InputTriggerSource) => sources.set(source.name, source),
    },
  } as unknown as Context);

  const source = sources.get(SKILL_REFERENCE_SOURCE)!;
  const remoteEpoch = {};
  const remoteInitial = await source.candidates(
    { sessionId: remoteId },
    {
      menuEpoch: remoteEpoch,
      query: "",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  expect(remoteInitial.map((item) => item.name)).toEqual(["alpha"]);

  // skills/changed must evict non-SWR remote entries so same-epoch refetch awaits fresh data.
  for (const listener of skillsChanged) listener();
  const remoteRefetch = source.candidates(
    { sessionId: remoteId },
    {
      menuEpoch: remoteEpoch,
      query: "alpha",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  await Promise.resolve();
  expect(remoteCalls).toBe(2);
  resolveRemoteSecond!(
    Response.json({
      result: {
        ok: true,
        value: {
          revision: 2,
          complete: true,
          skills: [{ name: "alpha-v2", path: "/r/alpha-v2", scope: "project", source: "agents" }],
        },
      },
    }),
  );
  expect((await remoteRefetch).map((item) => item.name)).toEqual(["alpha-v2"]);

  // Local cold-start in-flight invalidated by skills/changed must chain a follow-up read.
  const localEpoch = {};
  const coldQuery = source.candidates(
    { sessionId: localId },
    {
      menuEpoch: localEpoch,
      query: "review",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  for (const listener of skillsChanged) listener();
  const postChangeQuery = source.candidates(
    { sessionId: localId },
    {
      menuEpoch: localEpoch,
      query: "review",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  resolveLocalFirst!(
    Response.json({
      result: {
        ok: true,
        value: { revision: 1, complete: true, skills: [] },
      },
    }),
  );
  await coldQuery;
  const chained = await postChangeQuery;
  expect(chained.map((item) => item.name)).toEqual(["review", "skills.warnings"]);
  expect(localCalls).toBe(2);

  // Warning rows must not prevent awaiting revalidation for an uncached typed query.
  const releaseRows = await source.candidates(
    { sessionId: localId },
    {
      menuEpoch: {},
      query: "release",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  expect(releaseRows.map((item) => item.name)).toEqual(["release"]);
  expect(localCalls).toBe(3);
});

it("notifies cached command queries when an earlier uncached query's in-flight refresh settles", async () => {
  const sessionId = "local:cmd-notify" as SessionId;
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
  let resolveRefresh: ((value: Response) => void) | undefined;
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
      resolveRefresh = resolve;
    });
  });
  const noopSubscribe = () => () => {};
  const sources = new Map<string, InputTriggerSource>();
  registerHarnessDiscovery({
    get: () => ({ generation: { getSnapshot: () => ({}), subscribe: noopSubscribe } }),
    locale: { bind: () => (key: string) => key },
    sessions: {
      list: { getSnapshot: () => ({ byId: { [sessionId]: row } }), subscribe: noopSubscribe },
      subagentAddress: () => undefined,
      scope: () => undefined,
    },
    modelDirectories: {
      harnessCatalog: { getSnapshot: () => ({ value: { groups: [] } }), subscribe: noopSubscribe },
    },
    commandUi: { reservedNames: async () => new Set<string>() },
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

  source.warm?.(session);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(callIndex).toBe(1);

  const epoch = {};
  // User first types an uncached query (starts in-flight fetch with notifyOnSettle=false).
  const deployPromise = source.candidates(session, {
    menuEpoch: epoch,
    query: "deploy",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  // Before it resolves, user edits back to a cached query in the same epoch.
  const cachedPlan = await source.candidates(session, {
    menuEpoch: epoch,
    query: "plan",
    position: "leading",
    drilled: false,
    signal: new AbortController().signal,
  });
  expect(cachedPlan.map((item) => item.name)).toEqual(["/plan"]);
  expect(listener).not.toHaveBeenCalled();

  resolveRefresh!(
    Response.json({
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
    }),
  );
  await deployPromise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(listener).toHaveBeenCalledTimes(1);
  unsub?.();
});

it("drills from Delegation Agents into on-demand Models (including Fast) and Thinking with retry support", async () => {
  const sessionId = "local:main" as SessionId;
  const row = {
    blank: false,
    running: false,
    cwd: "/repo/app",
    projectionValues: {
      nativeDiscovery: true,
      harnessIdentity: { id: "codex" },
      threadReference: { hostId: "local" },
    },
  };
  const inspectCalls: Array<Record<string, unknown>> = [];
  let failOnce = true;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { method, payload } = JSON.parse(String(init.body));
    if (method === "codexhost/harness/inspect") {
      const args = payload.args as Record<string, unknown>;
      inspectCalls.push(args);
      if (failOnce) {
        failOnce = false;
        return Response.json({
          result: {
            ok: true,
            value: {
              harnessId: args.harnessId,
              status: "error",
              error: { code: "unavailable", message: "catalog timed out", retryable: true },
            },
          },
        });
      }
      return Response.json({
        result: {
          ok: true,
          value: {
            harnessId: args.harnessId,
            status: "ready",
            capabilities: {
              configuration: {
                selectModel: true,
                selectThinkingOption: true,
              },
            },
            catalog: {
              defaultModel: { id: "claude-opus-4-6" },
              defaultThinkingOptionId: "high",
              thinkingOptionsScope: "activeModel",
              thinkingOptions: [
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
                { id: "xhigh", label: "Extra High" },
              ],
              models: [
                {
                  ref: { id: "claude-opus-4-6" },
                  label: "Opus 5.5",
                  fastModel: { id: "claude-opus-4-6", serviceTier: "priority" },
                  supportedThinkingOptionIds: ["high", "xhigh"],
                },
                {
                  ref: { id: "claude-sonnet-4-6" },
                  label: "Sonnet 4.6",
                  // Omitted supportedThinkingOptionIds under activeModel scope must NOT inherit
                  // active-model thinking options for an unobserved model.
                },
                {
                  ref: { id: "provider-a/m1" },
                  label: "Model A (1m)",
                  supportedThinkingOptionIds: [],
                },
                {
                  ref: { id: "provider-b/m2" },
                  label: "Model A [1m]",
                  supportedThinkingOptionIds: [],
                },
                {
                  ref: { id: "ollama/qwen2.5:32b" },
                  label: "Qwen 2.5 32B",
                  supportedThinkingOptionIds: [],
                },
              ],
            },
          },
        },
      });
    }
    return Response.json({ result: { ok: true, value: {} } });
  });

  const noopSubscribe = () => () => {};
  const sources = new Map<string, InputTriggerSource>();
  registerHarnessDiscovery({
    get: () => ({ generation: { getSnapshot: () => ({}), subscribe: noopSubscribe } }),
    locale: {
      bind: () => (key: string, params?: Record<string, string>) =>
        params ? `${key}:${JSON.stringify(params)}` : key,
    },
    sessions: {
      list: { getSnapshot: () => ({ byId: { [sessionId]: row } }), subscribe: noopSubscribe },
      subagentAddress: () => undefined,
      scope: () => undefined,
    },
    modelDirectories: {
      harnessCatalog: {
        getSnapshot: () => ({
          value: {
            groups: [
              { id: "claude-code", name: "Claude Code" },
              { id: "qoder", name: "Qoder" },
            ],
          },
        }),
        subscribe: noopSubscribe,
      },
    },
    commandUi: { reservedNames: async () => new Set() },
    effect: (start: () => void) => start(),
    remote: { $on: noopSubscribe },
    inputTriggers: {
      registerSource: (source: InputTriggerSource) => sources.set(source.name, source),
    },
  } as unknown as Context);

  const agents = sources.get("codexhost-delegation")!;
  const session = { sessionId };
  const req = (query = "", drilled = false) => ({
    menuEpoch: {},
    query,
    position: "inline" as const,
    drilled,
    signal: new AbortController().signal,
  });

  // 1. Opening the root menu does NOT pre-inspect any Harness.
  const rootRows = await agents.candidates(session, req());
  expect(inspectCalls).toHaveLength(0);
  expect(rootRows.map((item) => ({ id: item.value, drill: item.drill }))).toEqual([
    { id: "claude-code", drill: true },
    { id: "qoder", drill: true },
  ]);

  // 2. Picking an Agent directly preserves default behavior (no model/thinking override).
  const directPick = agents.onPick({
    trigger: "@",
    candidate: rootRows[0]!,
    session,
    position: "inline",
    via: "menu",
    action: "pick",
    span: { start: 0, end: 1, draftRev: 1 },
  });
  expect(directPick).toEqual({
    insert: {
      source: "codexhost-delegation",
      ref: "[@Claude Code](subagent://codexhost.claude-code)",
      label: "Claude Code",
      appearance: "session",
      clipboardText: "[@Claude Code](subagent://codexhost.claude-code)",
    },
  });

  // 3. Drilling into Claude Code triggers on-demand inspect with cwd; first call fails with retry row.
  const drillToModel = agents.onPick({
    trigger: "#",
    candidate: rootRows[0]!,
    session,
    position: "inline",
    via: "menu",
    action: "drill",
    span: { start: 0, end: 4, draftRev: 1 },
  });
  expect(drillToModel).toEqual({ text: "#", continue: true });
  expect(agents.header?.(session, { trigger: "#", drilled: true })).toEqual([
    { label: "discovery.agents", value: "__agents_root__" },
    { label: "Claude Code", value: "__agent_models__", current: true },
  ]);
  const errorRows = await agents.candidates(session, req("", true));
  expect(inspectCalls).toEqual([{ harnessId: "claude-code", cwd: "/repo/app" }]);
  const retryRow = errorRows.find((item) => item.value === "__retry_models__");
  expect(retryRow?.description).toBe("catalog timed out");

  // 4. Picking retry calls inspect with refresh: true and lists Default + Models + Fast variant.
  expect(
    agents.onPick({
      trigger: "#",
      candidate: retryRow!,
      session,
      position: "inline",
      via: "menu",
      action: "pick",
      span: { start: 0, end: 1, draftRev: 2 },
    }),
  ).toBe("refresh");
  const modelRows = await agents.candidates(session, req("", true));
  expect(inspectCalls).toEqual([
    { harnessId: "claude-code", cwd: "/repo/app" },
    { harnessId: "claude-code", cwd: "/repo/app", refresh: true },
  ]);
  expect(
    modelRows.map((item) => ({ value: item.value, label: item.label, drill: item.drill })),
  ).toEqual([
    {
      value: "__default_model__",
      label: 'discovery.defaultModel:{"agent":"Claude Code"}',
      drill: undefined,
    },
    { value: "model:claude-opus-4-6", label: "Opus 5.5", drill: true },
    { value: "model:claude-opus-4-6~fast", label: "Opus 5.5 · Fast", drill: true },
    { value: "model:claude-sonnet-4-6", label: "Sonnet 4.6", drill: undefined },
    { value: "model:provider-a/m1", label: "Model A (1m) · provider-a/m1", drill: undefined },
    { value: "model:provider-b/m2", label: "Model A [1m] · provider-b/m2", drill: undefined },
    { value: "model:ollama/qwen2.5:32b", label: "Qwen 2.5 32B", drill: undefined },
  ]);

  // 5. Filtering at model level narrows only models (safe with ':' and '/').
  const filteredModels = await agents.candidates(session, req("qwen2.5:32b", true));
  expect(filteredModels.map((item) => item.value)).toEqual(["model:ollama/qwen2.5:32b"]);

  // 6. Drilling into Opus 5.5 · Fast shows Thinking level with 3 breadcrumbs and inserts full carrier.
  const opusFastRow = modelRows.find((item) => item.value === "model:claude-opus-4-6~fast")!;
  expect(
    agents.onPick({
      trigger: "#",
      candidate: opusFastRow,
      session,
      position: "inline",
      via: "menu",
      action: "drill",
      span: { start: 0, end: 1, draftRev: 2 },
    }),
  ).toBe("refresh");
  expect(agents.header?.(session, { trigger: "#", drilled: true })).toEqual([
    { label: "discovery.agents", value: "__agents_root__" },
    { label: "Claude Code", value: "__agent_models__" },
    { label: "Opus 5.5 · Fast", value: "__agent_thinking__", current: true },
  ]);
  const thinkingRows = await agents.candidates(session, req("", true));
  expect(thinkingRows.map((item) => item.value)).toEqual([
    "__default_thinking__",
    "thinking:high",
    "thinking:xhigh",
  ]);
  const xhighRow = thinkingRows.find((item) => item.value === "thinking:xhigh")!;
  expect(
    agents.onPick({
      trigger: "#",
      candidate: xhighRow,
      session,
      position: "inline",
      via: "menu",
      action: "pick",
      span: { start: 0, end: 1, draftRev: 2 },
    }),
  ).toEqual({
    insert: {
      source: "codexhost-delegation",
      ref: "[@Claude Code · Opus 5.5 · Fast · Extra High](subagent://codexhost.claude-code/m/claude-opus-4-6~fast/t/xhigh)",
      label: "Claude Code · Opus 5.5 · Fast · Extra High",
      appearance: "session",
      clipboardText:
        "[@Claude Code · Opus 5.5 · Fast · Extra High](subagent://codexhost.claude-code/m/claude-opus-4-6~fast/t/xhigh)",
    },
  });

  // 7. Re-drilling into Claude Code reuses the cached catalog and lets unobserved activeModel models pick directly.
  agents.onPick({
    trigger: "#",
    candidate: rootRows[0]!,
    session,
    position: "inline",
    via: "menu",
    action: "drill",
    span: { start: 0, end: 1, draftRev: 3 },
  });
  const cachedModels = await agents.candidates(session, req("", true));
  expect(inspectCalls).toHaveLength(2);
  const sonnetRow = cachedModels.find((item) => item.value === "model:claude-sonnet-4-6")!;
  expect(sonnetRow.drill).toBeUndefined();
  expect(
    agents.onPick({
      trigger: "#",
      candidate: sonnetRow,
      session,
      position: "inline",
      via: "menu",
      action: "pick",
      span: { start: 0, end: 1, draftRev: 3 },
    }),
  ).toEqual({
    insert: {
      source: "codexhost-delegation",
      ref: "[@Claude Code · Sonnet 4.6](subagent://codexhost.claude-code/m/claude-sonnet-4-6)",
      label: "Claude Code · Sonnet 4.6",
      appearance: "session",
      clipboardText:
        "[@Claude Code · Sonnet 4.6](subagent://codexhost.claude-code/m/claude-sonnet-4-6)",
    },
  });

  // 8. Drilling via command launcher with a non-empty text selection preserves the selection ("refresh").
  expect(
    agents.onPick({
      trigger: "/",
      launcher: "command",
      candidate: rootRows[0]!,
      session,
      position: "inline",
      via: "menu",
      action: "drill",
      span: { start: 2, end: 9, draftRev: 4 },
    }),
  ).toBe("refresh");
  expect(
    agents.onPick({
      trigger: "/",
      launcher: "command",
      candidate: { name: "Agents", value: "__agents_root__" },
      session,
      position: "inline",
      via: "menu",
      action: "drill",
      span: { start: 2, end: 9, draftRev: 4 },
    }),
  ).toBe("refresh");
  expect(inspectCalls).toHaveLength(2);
});

it("drills from Remote Hosts through Agent, Model, and Thinking without leaking local cwd", async () => {
  const sessionId = "local:main" as SessionId;
  const row = {
    blank: false,
    running: false,
    cwd: "/local/only/path",
    projectionValues: {
      nativeDiscovery: true,
      harnessIdentity: { id: "codex" },
      threadReference: { hostId: "local" },
    },
  };
  const inspectCalls: Array<Record<string, unknown>> = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { method, payload } = JSON.parse(String(init.body));
    if (method === "codexhost/delegation/remoteHosts") {
      return Response.json({
        result: {
          ok: true,
          value: {
            hosts: [{ hostId: "remote-peer:peer-studio", name: "Mac Studio", isLocal: false }],
          },
        },
      });
    }
    if (method === "codexhost/delegation/hostHarnesses") {
      return Response.json({
        result: {
          ok: true,
          value: { harnesses: [{ id: "pi", name: "Pi" }] },
        },
      });
    }
    if (method === "codexhost/harness/inspect") {
      inspectCalls.push(payload.args as Record<string, unknown>);
      return Response.json({
        result: {
          ok: true,
          value: {
            harnessId: "pi",
            status: "ready",
            capabilities: { configuration: { selectModel: true, selectThinkingOption: true } },
            catalog: {
              thinkingOptions: [{ id: "high", label: "High" }],
              models: [
                {
                  ref: { id: "codex-alice/gpt-5.4" },
                  label: "GPT-5.4",
                  fastModel: { id: "codex-alice/gpt-5.4", serviceTier: "priority" },
                  supportedThinkingOptionIds: ["high"],
                },
              ],
            },
          },
        },
      });
    }
    return Response.json({ result: { ok: true, value: {} } });
  });

  const noopSubscribe = () => () => {};
  const sources = new Map<string, InputTriggerSource>();
  registerHarnessDiscovery({
    get: () => ({ generation: { getSnapshot: () => ({}), subscribe: noopSubscribe } }),
    locale: { bind: () => (key: string) => key },
    sessions: {
      list: { getSnapshot: () => ({ byId: { [sessionId]: row } }), subscribe: noopSubscribe },
      subagentAddress: () => undefined,
      scope: () => undefined,
    },
    modelDirectories: {
      harnessCatalog: { getSnapshot: () => ({ value: { groups: [] } }), subscribe: noopSubscribe },
    },
    commandUi: { reservedNames: async () => new Set() },
    effect: (start: () => void) => start(),
    remote: { $on: noopSubscribe },
    inputTriggers: {
      registerSource: (source: InputTriggerSource) => sources.set(source.name, source),
    },
  } as unknown as Context);

  const remote = sources.get("codexhost-remote-hosts")!;
  const session = { sessionId };
  const req = (query = "", drilled = false) => ({
    menuEpoch: {},
    query,
    position: "inline" as const,
    drilled,
    signal: new AbortController().signal,
  });

  const hosts = await remote.candidates(session, req());
  expect(hosts.map((item) => item.value)).toEqual(["host:remote-peer:peer-studio"]);

  expect(
    remote.onPick({
      trigger: "/",
      launcher: "command",
      candidate: hosts[0]!,
      session,
      position: "inline",
      via: "menu",
      action: "drill",
      span: { start: 2, end: 9, draftRev: 1 },
    }),
  ).toBe("refresh");
  const remoteAgents = await remote.candidates(session, req("", true));
  const piRow = remoteAgents.find((item) => item.value === "harness:remote-peer:peer-studio:pi")!;
  expect(piRow.drill).toBe(true);

  remote.onPick({
    trigger: "@",
    candidate: piRow,
    session,
    position: "inline",
    via: "menu",
    action: "drill",
    span: { start: 0, end: 1, draftRev: 1 },
  });
  const remoteModels = await remote.candidates(session, req("", true));
  expect(inspectCalls).toEqual([{ harnessId: "pi", hostId: "remote-peer:peer-studio" }]);
  const fastRow = remoteModels.find((item) => item.value === "model:codex-alice/gpt-5.4~fast")!;

  remote.onPick({
    trigger: "@",
    candidate: fastRow,
    session,
    position: "inline",
    via: "menu",
    action: "drill",
    span: { start: 0, end: 1, draftRev: 1 },
  });
  const remoteThinking = await remote.candidates(session, req("", true));
  const highRow = remoteThinking.find((item) => item.value === "thinking:high")!;
  expect(
    remote.onPick({
      trigger: "@",
      candidate: highRow,
      session,
      position: "inline",
      via: "menu",
      action: "pick",
      span: { start: 0, end: 1, draftRev: 1 },
    }),
  ).toEqual({
    insert: {
      source: "codexhost-remote-hosts",
      ref: "[@Mac Studio · Pi · GPT-5.4 · Fast · High](subagent://codexhost-remote/remote-peer%3Apeer-studio/pi/m/codex-alice%2Fgpt-5.4~fast/t/high)",
      label: "Mac Studio · Pi · GPT-5.4 · Fast · High",
      appearance: "session",
      clipboardText:
        "[@Mac Studio · Pi · GPT-5.4 · Fast · High](subagent://codexhost-remote/remote-peer%3Apeer-studio/pi/m/codex-alice%2Fgpt-5.4~fast/t/high)",
    },
  });
});

it("prevents an older failed Retry refresh from overwriting a newer ready model catalog", async () => {
  const { HarnessModelCatalogCache } = await import("../src/client/harness-model-drill.ts");
  const resolvers: Array<(res: Response) => void> = [];
  vi.stubGlobal(
    "fetch",
    () =>
      new Promise<Response>((resolve) => {
        resolvers.push(resolve);
      }),
  );

  const cache = new HarnessModelCatalogCache();
  const target = { hostId: "local", harnessId: "claude-code", cwd: "/repo/app" };

  // Start retry #1 (slow, will fail later) and immediately start retry #2 (will succeed first).
  const firstRetry = cache.load(target, { refresh: true });
  const secondRetry = cache.load(target, { refresh: true });
  expect(resolvers).toHaveLength(2);

  resolvers[1]!(
    Response.json({
      result: {
        ok: true,
        value: {
          harnessId: "claude-code",
          status: "ready",
          capabilities: { configuration: { selectModel: true, selectThinkingOption: false } },
          catalog: {
            models: [{ ref: { id: "claude-opus-4-6" }, label: "Opus 5.5" }],
          },
        },
      },
    }),
  );
  const secondResult = await secondRetry;
  expect(secondResult.status).toBe("ready");
  expect(cache.peek(target)?.status).toBe("ready");

  // Now the older retry #1 settles with an error; it must NOT clobber the cached ready catalog.
  resolvers[0]!(
    Response.json({
      result: {
        ok: true,
        value: {
          harnessId: "claude-code",
          status: "error",
          error: { code: "unavailable", message: "stale retry timeout", retryable: true },
        },
      },
    }),
  );
  const firstResult = await firstRetry;
  expect(firstResult.status).toBe("error");
  expect(cache.peek(target)).toEqual(secondResult);
});

it("persists remote Harness command catalogs across reload, sibling sessions, and reconnects with SWR (#3694)", async () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => [...store.keys()][i] ?? null,
    removeItem: (k: string) => {
      store.delete(k);
    },
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  });

  const makeRow = (cwd: string) => ({
    blank: false,
    running: false,
    cwd,
    projectionValues: {
      nativeDiscovery: true,
      harnessIdentity: { id: "claude-code" },
      remoteHost: { state: "connected" },
      threadReference: { hostId: "remote-peer:peer-9" },
    },
  });

  const s1 = "web-remote:s1" as SessionId;
  const s2 = "web-remote:s2" as SessionId;
  const noopSubscribe = () => () => {};

  const mountDiscovery = (
    byId: Record<string, unknown>,
    onGenSubscribe?: (fn: () => void) => () => void,
  ) => {
    const sources = new Map<string, InputTriggerSource>();
    registerHarnessDiscovery({
      get: () => ({
        generation: {
          getSnapshot: () => ({}),
          subscribe: onGenSubscribe ?? noopSubscribe,
        },
      }),
      locale: { bind: () => (key: string) => key },
      sessions: {
        list: { getSnapshot: () => ({ byId }), subscribe: noopSubscribe },
        subagentAddress: () => undefined,
        scope: () => undefined,
      },
      modelDirectories: {
        harnessCatalog: {
          getSnapshot: () => ({ value: { groups: [] } }),
          subscribe: noopSubscribe,
        },
      },
      commandUi: { reservedNames: async () => new Set(["/permission"]) },
      effect: (start: () => void) => start(),
      remote: { $on: noopSubscribe },
      inputTriggers: {
        registerSource: (source: InputTriggerSource) => sources.set(source.name, source),
      },
    } as unknown as Context);
    return sources.get(HARNESS_COMMAND_SOURCE)!;
  };

  // 1. First load populates persisted cache for remote-peer:peer-9 + claude-code.
  vi.stubGlobal("fetch", async () =>
    Response.json({
      result: {
        ok: true,
        value: {
          source: "live",
          commands: [
            {
              id: "claude.compact",
              invocation: "/compact",
              label: "Compact",
              argumentMode: "text",
            },
          ],
        },
      },
    }),
  );
  const firstSource = mountDiscovery({ [s1]: makeRow("/repo/app") });
  const initial = await firstSource.candidates(
    { sessionId: s1 },
    {
      menuEpoch: {},
      query: "",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  expect(initial.map((item) => item.name)).toEqual(["/compact"]);

  // 2. Fresh runtime (page reload) + sibling session s2 on same remote host & agent hydrates in 0ms.
  let resolveRevalidate!: (res: Response) => void;
  let fetchCount = 0;
  vi.stubGlobal("fetch", async () => {
    fetchCount += 1;
    return await new Promise<Response>((resolve) => {
      resolveRevalidate = resolve;
    });
  });

  const genListeners = new Set<() => void>();
  const secondSource = mountDiscovery({ [s2]: makeRow("/repo/other") }, (fn) => {
    genListeners.add(fn);
    return () => genListeners.delete(fn);
  });
  const onNotify = vi.fn();
  const unsub = secondSource.subscribeCandidates?.({ sessionId: s2 }, onNotify);

  const epochA = {};
  const hydrated = await secondSource.candidates(
    { sessionId: s2 },
    {
      menuEpoch: epochA,
      query: "",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  expect(hydrated.map((item) => item.name)).toEqual(["/compact"]);
  expect(fetchCount).toBe(1);

  // Background revalidation discovers a new /review command and notifies UI.
  resolveRevalidate(
    Response.json({
      result: {
        ok: true,
        value: {
          source: "live",
          commands: [
            {
              id: "claude.compact",
              invocation: "/compact",
              label: "Compact",
              argumentMode: "text",
            },
            { id: "claude.review", invocation: "/review", label: "Review", argumentMode: "text" },
          ],
        },
      },
    }),
  );
  await vi.waitFor(() => expect(onNotify).toHaveBeenCalledTimes(1));

  const refreshed = await secondSource.candidates(
    { sessionId: s2 },
    {
      menuEpoch: epochA,
      query: "",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  expect(refreshed.map((item) => item.name)).toEqual(["/compact", "/review"]);

  // 3. Transport reconnect keeps cached commands visible instead of collapsing back to skeleton.
  for (const fn of genListeners) fn();
  const duringReconnect = await secondSource.candidates(
    { sessionId: s2 },
    {
      menuEpoch: {},
      query: "",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  expect(duringReconnect.map((item) => item.name)).toEqual(["/compact", "/review"]);
  expect(fetchCount).toBe(2);
  unsub?.();
});

it("keeps local reserved command names and does not corrupt localStorage when reservedNames fails", async () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => [...store.keys()][i] ?? null,
    removeItem: (k: string) => {
      store.delete(k);
    },
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  });

  const sessionId = "thread-reserved-fallback" as SessionId;
  const cachedKey = { hostId: "local", harnessId: "claude-code", cwd: "/repo/fallback" };
  writePersistedHarnessCommandSnapshot(cachedKey, {
    catalog: {
      source: "live",
      commands: [
        {
          id: "claude.file",
          invocation: "/file",
          label: "File",
          argumentMode: "none",
        },
      ],
    },
    reserved: new Set(["/permission", "/file"]),
  });

  let inspectCalls = 0;
  vi.stubGlobal("fetch", async () => {
    inspectCalls += 1;
    return Response.json({
      result: {
        ok: true,
        value: {
          source: "live",
          commands: [
            {
              id: "claude.file",
              invocation: "/file",
              label: "File",
              argumentMode: "none",
            },
            {
              id: "claude.review",
              invocation: "/review",
              label: "Review",
              argumentMode: "none",
            },
          ],
        },
      },
    });
  });

  const noopSubscribe = () => () => {};
  const sources = new Map<string, InputTriggerSource>();
  registerHarnessDiscovery({
    get: () => ({
      generation: { getSnapshot: () => ({}), subscribe: noopSubscribe },
    }),
    locale: { bind: () => (key: string) => key },
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: {
            [sessionId]: {
              cwd: "/repo/fallback",
              blank: false,
              running: false,
              projectionValues: {
                nativeDiscovery: true,
                harnessIdentity: { id: "claude-code", name: "Claude Code" },
                threadReference: { hostId: "local" },
                nativeConnection: { state: "connected" },
              },
            },
          },
        }),
        subscribe: noopSubscribe,
      },
      subagentAddress: () => undefined,
      scope: () => undefined,
    },
    modelDirectories: {
      harnessCatalog: { getSnapshot: () => ({ value: { groups: [] } }), subscribe: noopSubscribe },
    },
    commandUi: {
      reservedNames: async () => {
        throw new Error("remote command list failed");
      },
      localReservedNames: () => new Set(["/file", "/model"]),
    },
    effect: (start: () => void) => start(),
    remote: { $on: noopSubscribe },
    inputTriggers: {
      registerSource: (source: InputTriggerSource) => sources.set(source.name, source),
    },
  } as unknown as Context);

  const slashSource = sources.get(HARNESS_COMMAND_SOURCE)!;
  await slashSource.candidates(
    { sessionId },
    {
      menuEpoch: {},
      query: "",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  await vi.waitFor(() => expect(inspectCalls).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 15));

  const rows = await slashSource.candidates(
    { sessionId },
    {
      menuEpoch: {},
      query: "",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  // /file keeps its collision guard (does NOT shadow local /file as an unguarded command).
  expect(rows.find((r) => r.name === "/file")?.disabledReason).toBe("discovery.conflict");
  expect(rows.some((r) => r.name === "/review")).toBe(true);

  // Persisted localStorage snapshot was NOT overwritten with an incomplete reserved set.
  const persisted = readPersistedHarnessCommandSnapshot(cachedKey);
  expect(persisted?.reserved.has("/permission")).toBe(true);
  expect(persisted?.reserved.has("/file")).toBe(true);
});

it("reconnect preserves cached SWR snapshot while superseding pre-reconnect in-flight requests", async () => {
  const sessionId = "sess-reconnect-inflight" as SessionId;
  let callIndex = 0;
  let resolveStalled!: (response: Response) => void;
  vi.stubGlobal("fetch", async () => {
    callIndex += 1;
    if (callIndex === 1) {
      return Response.json({
        result: {
          ok: true,
          value: {
            source: "live",
            commands: [{ id: "c.old", invocation: "/old", label: "Old", argumentMode: "none" }],
          },
        },
      });
    }
    if (callIndex === 2) {
      return await new Promise<Response>((resolve) => {
        resolveStalled = resolve;
      });
    }
    return Response.json({
      result: {
        ok: true,
        value: {
          source: "live",
          commands: [
            { id: "c.old", invocation: "/old", label: "Old", argumentMode: "none" },
            { id: "c.new", invocation: "/new", label: "New", argumentMode: "none" },
          ],
        },
      },
    });
  });

  const generationListeners = new Set<() => void>();
  let generation = {};
  const noopSubscribe = () => () => {};
  const sources = new Map<string, InputTriggerSource>();
  registerHarnessDiscovery({
    get: () => ({
      generation: {
        getSnapshot: () => generation,
        subscribe: (fn: () => void) => {
          generationListeners.add(fn);
          return () => generationListeners.delete(fn);
        },
      },
    }),
    locale: { bind: () => (key: string) => key },
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: {
            [sessionId]: {
              cwd: "/repo/reconnect",
              blank: false,
              running: false,
              projectionValues: {
                nativeDiscovery: true,
                harnessIdentity: { id: "claude-code", name: "Claude Code" },
                threadReference: { hostId: "local" },
                nativeConnection: { state: "connected" },
              },
            },
          },
        }),
        subscribe: noopSubscribe,
      },
      subagentAddress: () => undefined,
      scope: () => undefined,
    },
    modelDirectories: {
      harnessCatalog: { getSnapshot: () => ({ value: { groups: [] } }), subscribe: noopSubscribe },
    },
    commandUi: { reservedNames: async () => new Set<string>() },
    effect: (start: () => void) => start(),
    remote: { $on: noopSubscribe },
    inputTriggers: {
      registerSource: (source: InputTriggerSource) => sources.set(source.name, source),
    },
  } as unknown as Context);

  const slashSource = sources.get(HARNESS_COMMAND_SOURCE)!;
  // 1. Cold fetch populates /old.
  const first = await slashSource.candidates(
    { sessionId },
    {
      menuEpoch: {},
      query: "",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  expect(first.map((r) => r.name)).toEqual(["/old"]);
  expect(callIndex).toBe(1);

  // 2. Start a background refresh (call 2) that stays pending across a reconnect.
  const duringStalled = await slashSource.candidates(
    { sessionId },
    {
      menuEpoch: {},
      query: "",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  expect(duringStalled.map((r) => r.name)).toEqual(["/old"]);
  expect(callIndex).toBe(2);

  // 3. Reconnect fires before call 2 settles -> cached /old survives, and new query starts call 3 immediately.
  generation = {};
  for (const fn of generationListeners) fn();
  const afterReconnect = await slashSource.candidates(
    { sessionId },
    {
      menuEpoch: {},
      query: "new",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  expect(callIndex).toBe(3);
  await vi.waitFor(async () => {
    const updated = await slashSource.candidates(
      { sessionId },
      {
        menuEpoch: {},
        query: "new",
        position: "leading",
        drilled: false,
        signal: new AbortController().signal,
      },
    );
    expect(updated.map((r) => r.name)).toEqual(["/new"]);
  });

  // 4. Late settlement of the pre-reconnect stalled request must not clobber the fresh /new snapshot.
  resolveStalled(
    Response.json({
      result: {
        ok: true,
        value: {
          source: "live",
          commands: [{ id: "c.stale", invocation: "/stale", label: "Stale", argumentMode: "none" }],
        },
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 15));
  const finalRows = await slashSource.candidates(
    { sessionId },
    {
      menuEpoch: {},
      query: "",
      position: "leading",
      drilled: false,
      signal: new AbortController().signal,
    },
  );
  expect(finalRows.map((r) => r.name)).toEqual(["/old", "/new"]);
  expect(afterReconnect.length).toBeGreaterThanOrEqual(0);
});
