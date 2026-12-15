import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  InputTriggerCandidate,
  InputTriggerSource,
} from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import { afterEach, expect, it, vi } from "vitest";
import { HARNESS_COMMAND_SOURCE } from "../src/client/harness-command-reference.ts";
import { registerHarnessDiscovery } from "../src/client/harness-discovery.tsx";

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
