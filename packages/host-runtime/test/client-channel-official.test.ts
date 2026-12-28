import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  hostThreadIdSchema,
  NATIVE_CODEX_GOAL_METHOD,
  PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_CODE,
  PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_PREFIX,
} from "@codexhost/shared-contracts";
import { ClientChannelHost } from "../src/client-channel-host.js";
import { DesktopRequestQueue } from "../src/desktop-request-queue.js";
import { NativeThreadIdleRelease } from "../src/native-thread-idle-release.js";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { officialCodexModelRef } from "../src/official-codex-model-ref.js";
import { formatHostSkillsPrompt } from "../src/host-skills-prompt.js";
import {
  createFixture,
  startPiThread,
  stopFixture,
  writeRequest,
} from "./app-server-host-fixture.js";
import {
  NativeClientChannel,
  type NativeClientChannelDependencies,
  type NativeClientReply,
} from "../src/native-client-channel.js";
import { OfficialRuntimeClient } from "../src/codex-runtime/official-runtime-scope.js";
import { OfficialAdmissionError } from "../src/codex-runtime/official-work-gate.js";
import { CODEX_APPROVE_FOR_ME_MODE } from "../src/codex-runtime/native-permission-presets.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it("routes official and external fork, metadata, queue, configuration, command, pin and usage methods by owner", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  const external = await startPiThread(fixture);
  const record = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(external));
  if (!record) throw new Error("Missing fixture Thread");
  const home = mkdtempSync(path.join(tmpdir(), "official-create-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const request = vi.fn(async (method: string): Promise<NativeClientReply> => ({
    result:
      method === "thread/read"
        ? { thread: { id: "official", status: { type: "idle" } } }
        : method === "thread/turns/list"
          ? { data: [], nextCursor: null }
          : method === "thread/queue/list"
            ? { data: [{ id: "native-queued", clientUserMessageId: "web-message", input: [] }] }
            : method === "thread/queue/add"
              ? { queuedSubmission: { id: "native-queued", input: [] } }
              : method === "thread/queue/start"
                ? { turn: { id: "started", status: "inProgress", items: [] } }
                : method === "thread/goal/get"
                  ? { goal: null }
                  : {},
  }));
  const submit = vi.fn(async () => ({ result: {} }));
  const events = new ClientChannelEvents();
  const host = new ClientChannelHost({
    events,
    environment: () => ({ HOME: home, USERPROFILE: home }),
    waitForPlugins: async () => {},
    listRecords: async () => [],
    listSectionPlacements: async () => [],
    locateExternalThread: async (id) =>
      id === external ? { kind: "external", record, thread: null } : { kind: "official" },
    loadedThread: () => undefined,
    clientHistoryTurns: () => [],
    queueSnapshot: () => ({ items: [], pausedReason: null }),
    interactions: {
      approvals: new Map(),
      questions: () => new Map(),
      isApprovalRequestId: (value): value is number => typeof value === "number",
      isQuestionRequestId: (value): value is number => typeof value === "number",
      respondApproval: async () => false,
      respondQuestion: async () => false,
    },
    native: { events, request, respond: async () => {} },
    submit,
  });
  expect(await host.handleClientRequest("experimentalFeature/list", {})).toEqual({ result: {} });
  expect(request).toHaveBeenLastCalledWith("experimentalFeature/list", {});
  expect(submit).not.toHaveBeenCalled();
  expect(
    await host.handleClientRequest(NATIVE_CODEX_GOAL_METHOD, {
      threadId: "official",
      action: "get",
    }),
  ).toEqual({ result: { goal: null } });
  expect(
    await host.handleClientRequest(NATIVE_CODEX_GOAL_METHOD, {
      threadId: external,
      action: "get",
    }),
  ).toMatchObject({ error: { code: -32078 } });
  const goalInput = [{ type: "text", text: "/goal test", text_elements: [] }];
  expect(
    await host.handleClientRequest("turn/start", { threadId: "official", input: goalInput }),
  ).toMatchObject({ error: { code: -32078 } });
  expect(
    await host.handleClientRequest("turn/start", { threadId: external, input: goalInput }),
  ).toEqual({ result: {} });
  expect(submit).toHaveBeenLastCalledWith(
    "turn/start",
    { threadId: external, input: goalInput },
    undefined,
  );
  for (const method of [
    "thread/fork",
    "thread/inject_items",
    "thread/metadata/update",
    "thread/queue/list",
    "thread/queue/add",
    "thread/queue/update",
    "thread/queue/delete",
    "thread/queue/reorder",
    "thread/queue/start",
  ]) {
    request.mockClear();
    submit.mockClear();
    const params = {
      threadId: "official",
      ...(method === "thread/fork"
        ? { lastTurnId: "native-cut", excludeTurns: true }
        : method === "thread/inject_items"
          ? {
              items: [
                {
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text: "boundary" }],
                },
              ],
            }
          : method === "thread/metadata/update"
            ? { projectId: "next-project" }
            : { queuedSubmissionId: "queued" }),
    };
    await host.handleClientRequest(method, params);
    expect(request).toHaveBeenLastCalledWith(method, params);
    expect(submit).not.toHaveBeenCalled();
    await host.handleClientRequest(method, { ...params, threadId: external });
    expect(submit).toHaveBeenLastCalledWith(method, { ...params, threadId: external }, undefined);
  }
  expect(
    await host.handleClientRequest("thread/inject_items", { threadId: "official", items: [{}] }),
  ).toMatchObject({ error: { code: -32602 } });
  expect(await host.handleClientRequest("thread/fork", {})).toMatchObject({
    error: { code: -32602, message: "threadId is required" },
  });
  expect(
    await host.handleClientRequest("codexhost/thread/fork", { threadId: "official" }),
  ).toMatchObject({ error: { code: -32078 } });
  for (const method of [
    "codexhost/thread/model/select",
    "codexhost/thread/thinking/select",
    "codexhost/thread/permission-mode/select",
    "codexhost/thread/commands/inspect",
    "codexhost/thread/command/execute",
    "codexhost/thread/pins/set",
    "codexhost/thread/usage/inspect",
  ]) {
    request.mockClear();
    submit.mockClear();
    for (const threadId of ["official", external]) {
      await host.handleClientRequest(method, { threadId });
      expect(submit).toHaveBeenLastCalledWith(method, { threadId }, undefined);
    }
    expect(request).not.toHaveBeenCalled();
  }
  request.mockClear();
  submit.mockClear();
  await host.handleClientRequest("codexhost/thread/queue/send-now", {
    threadId: "official",
    itemId: "second-queued",
  });
  expect(request).toHaveBeenLastCalledWith("thread/queue/start", {
    threadId: "official",
    queuedSubmissionId: "second-queued",
  });
  expect(request).toHaveBeenCalledTimes(2);
  await host.handleClientRequest("codexhost/thread/queue/send-now", {
    threadId: "official",
    itemId: "second-queued",
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(submit).not.toHaveBeenCalled();
  await host.handleClientRequest("codexhost/thread/queue/send-now", {
    threadId: external,
    itemId: "external-queued",
  });
  expect(submit).toHaveBeenLastCalledWith(
    "codexhost/thread/queue/send-now",
    { threadId: external, itemId: "external-queued" },
    undefined,
  );
  request.mockClear();
  const previousRequest = request.getMockImplementation();
  if (!previousRequest) throw new Error("Missing native fixture");
  request.mockImplementation(async (method) => {
    if (method === "thread/turns/list")
      return { result: { data: [{ id: "active", status: "inProgress" }] } };
    if (method === "thread/queue/list")
      return {
        result: { data: [{ id: "cleanup-unconfirmed", clientUserMessageId: "client", input: [] }] },
      };
    if (method === "turn/steer") return { result: { turnId: "active" } };
    if (method === "thread/queue/delete") return { error: { code: -32093, message: "Timeout" } };
    return { result: {} };
  });
  const sendUnconfirmed = () =>
    host.handleClientRequest("codexhost/thread/queue/send-now", {
      threadId: "official",
      itemId: "cleanup-unconfirmed",
    });
  const [accepted, duplicate] = await Promise.all([sendUnconfirmed(), sendUnconfirmed()]);
  expect(accepted).toEqual({
    error: {
      code: -32095,
      message: "Codex accepted the steer, but queue removal was not confirmed. Do not resend.",
    },
  });
  expect(duplicate).toEqual(accepted);
  expect(await sendUnconfirmed()).toEqual(accepted);
  expect(request.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
  expect(request.mock.calls.filter(([method]) => method === "thread/queue/delete")).toHaveLength(1);
  request.mockImplementation(previousRequest);
  request.mockClear();
  submit.mockClear();
  expect(
    await host.handleClientRequest("codexhost/thread/inspect", { threadId: "official" }),
  ).toMatchObject({ result: { owner: "codex", locked: false } });
  expect(request).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  await host.handleClientRequest("codexhost/thread/inspect", { threadId: external });
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    "codexhost/thread/inspect",
    { threadId: external },
    undefined,
  );
  const queuedInput = {
    threadId: "official",
    delivery: "queue",
    input: [],
    clientUserMessageId: "web-message",
  };
  const acceptedQueue = await host.handleClientRequest("turn/start", queuedInput);
  expect(request).toHaveBeenLastCalledWith("thread/queue/start", {
    threadId: "official",
    queuedSubmissionId: "native-queued",
  });
  const calls = request.mock.calls.length;
  expect(await host.handleClientRequest("turn/start", queuedInput)).toEqual(acceptedQueue);
  expect(request).toHaveBeenCalledTimes(calls);
  const expectedDeveloperInstructions = formatHostSkillsPrompt({
    uiCards: true,
    sidebarBrowser: true,
    environment: { HOME: home, USERPROFILE: home },
  });
  await host.handleClientRequest("thread/start", {
    model: { id: "gpt/test" },
    projectlessWorkspace: { prompt: "a new task" },
  });
  expect(request).toHaveBeenLastCalledWith("thread/start", {
    model: "gpt/test",
    serviceTier: null,
    cwd: expect.stringContaining(path.join(home, "Documents", "Codex")),
    developerInstructions: expectedDeveloperInstructions,
  });
  // A failed allocation happens before Codex creates a Thread, so it carries the retryable code.
  const projectlessRoot = path.join(home, "Documents", "Codex");
  rmSync(projectlessRoot, { recursive: true, force: true });
  writeFileSync(projectlessRoot, "");
  const startsBeforeFailure = request.mock.calls.length;
  expect(
    await host.handleClientRequest("thread/start", { projectlessWorkspace: { prompt: "blocked" } }),
  ).toEqual({
    error: {
      code: PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_CODE,
      message: expect.stringMatching(
        new RegExp(`^${PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_PREFIX}: `),
      ),
    },
  });
  expect(
    await host.handleClientRequest("thread/start", {
      projectlessWorkspace: { prompt: "blocked" },
      cwd: "/workspace",
    }),
  ).toEqual({ error: { code: -32602, message: "Invalid projectless workspace choice" } });
  expect(request).toHaveBeenCalledTimes(startsBeforeFailure);
  await host.handleClientRequest("thread/start", {
    model: { id: "gpt/test", serviceTier: "priority" },
    cwd: "/workspace",
  });
  expect(request).toHaveBeenLastCalledWith("thread/start", {
    model: "gpt/test",
    serviceTier: "priority",
    cwd: "/workspace",
    developerInstructions: expectedDeveloperInstructions,
  });
  await host.handleClientRequest("thread/start", { cwd: "/workspace" });
  expect(request).toHaveBeenLastCalledWith("thread/start", {
    cwd: "/workspace",
    developerInstructions: expectedDeveloperInstructions,
  });
  expect(await fixture.mappingStore.listThreads()).toHaveLength(1);
});

it("uses official profiles and waits for settings confirmation; forwards commands and lists enabled Skills", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  let settings: JsonObject = {
    model: "old",
    serviceTier: null,
    effort: "low",
    activePermissionProfile: { id: ":workspace" },
    approvalsReviewer: "user",
    approvalPolicy: "on-request",
  };
  let requirements: JsonObject | null | undefined = null;
  const updates: JsonObject[] = [];
  const calls: Array<{ method: string; params: JsonObject }> = [];
  let buffer = "";
  fixture.official.stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const request = JSON.parse(buffer.slice(0, end)) as JsonObject;
      buffer = buffer.slice(end + 1);
      const method = String(request.method),
        params = (request.params ?? {}) as JsonObject;
      calls.push({ method, params });
      let result: JsonObject = {};
      if (method === "model/list")
        result = {
          data: [
            {
              model: "old",
              displayName: "Old",
              isDefault: true,
              supportedReasoningEfforts: [
                "none",
                "minimal",
                "low",
                "medium",
                "high",
                "xhigh",
                "max",
                "ultra",
                "future-effort",
              ].map((reasoningEffort) => ({
                reasoningEffort,
                description: "Fast responses with lighter reasoning",
              })),
            },
          ],
        };
      if (method === "permissionProfile/list")
        result = {
          data: [
            { id: ":workspace", description: "Workspace", allowed: true },
            { id: ":read-only", description: "Read without writing files", allowed: true },
            { id: ":danger-full-access", description: "Unrestricted access", allowed: true },
            { id: ":future-profile", description: "Future", allowed: true },
            { id: "custom-profile", description: "Custom", allowed: true },
            { id: ":blocked-profile", allowed: false },
          ],
          nextCursor: null,
        };
      if (method === "configRequirements/read")
        result = requirements === undefined ? {} : { requirements };
      if (method === "thread/resume")
        result = { ...settings, reasoningEffort: settings.effort ?? null };
      if (method === "thread/settings/update") updates.push(params);
      if (method === "thread/read") result = { thread: { id: "official", cwd: "/workspace" } };
      if (method === "skills/list")
        result = {
          data: [
            {
              cwd: "/workspace",
              skills: [
                {
                  name: "build",
                  description: "Build it",
                  path: "/workspace/.agents/skills/build/SKILL.md",
                  enabled: true,
                },
                { name: "hidden", enabled: false },
              ],
            },
          ],
        };
      if (method === "review/start") result = { turn: { id: "review-turn" } };
      if (request.id !== undefined)
        fixture.official.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
    }
  });
  const inspection = await fixture.host.handleClientRequest("codexhost/harness/inspect", {
    harnessId: "codex",
  });
  expect(inspection).toMatchObject({
    result: {
      status: "ready",
      permissionModes: {
        modes: [
          { id: ":workspace", label: "Workspace write", description: "Workspace" },
          { id: CODEX_APPROVE_FOR_ME_MODE, label: "Approve for me" },
          { id: ":read-only", label: "Read only", description: "Read without writing files" },
          {
            id: ":danger-full-access",
            label: "Full access",
            description: "Unrestricted access",
            dangerous: true,
          },
          { id: ":codexhost-full-access-user", dangerous: true },
          { id: ":codexhost-full-access-auto", dangerous: true },
          { id: ":future-profile", label: "future-profile", description: "Future" },
          { id: "custom-profile", label: "custom-profile", description: "Custom" },
        ],
      },
      capabilities: {
        configuration: { selectPermissionMode: true },
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
      },
    },
  });
  const restrictions: [JsonObject, string[]][] = [
    [{ allowedApprovalsReviewers: ["user"] }, [":codexhost-full-access-user"]],
    [
      { allowedApprovalsReviewers: ["auto_review"] },
      [CODEX_APPROVE_FOR_ME_MODE, ":codexhost-full-access-auto"],
    ],
    [{ allowedApprovalPolicies: ["never"] }, []],
    [{ allowedApprovalPolicies: ["on-request"] }, [CODEX_APPROVE_FOR_ME_MODE]],
  ];
  for (const [restricted, expected] of restrictions) {
    requirements = restricted;
    const inspection = await fixture.host.handleClientRequest("codexhost/harness/inspect", {
      harnessId: "codex",
    });
    expect(inspection).toMatchObject({ result: { status: "ready" } });
    for (const id of [
      CODEX_APPROVE_FOR_ME_MODE,
      ":codexhost-full-access-user",
      ":codexhost-full-access-auto",
    ]) {
      const matcher = expect(inspection);
      (expected.includes(id) ? matcher : matcher.not).toHaveProperty(
        "result.permissionModes.modes",
        expect.arrayContaining([expect.objectContaining({ id })]),
      );
    }
  }
  requirements = null;
  expect(inspection).toHaveProperty("result.catalog.thinkingOptions", [
    { id: "none", label: "None" },
    { id: "minimal", label: "Minimal" },
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
    { id: "xhigh", label: "Extra High" },
    { id: "max", label: "Max" },
    { id: "ultra", label: "Ultra" },
    { id: "future-effort", label: "future-effort" },
  ]);
  writeRequest(fixture.desktopInput, {
    id: 1001,
    method: "codexhost/thread/inspect",
    params: { threadId: "official" },
  });
  expect(await fixture.collector.waitFor((message) => message.id === 1001)).toMatchObject({
    result: { owner: "codex", locked: true },
  });
  expect(calls.some((call) => call.method === "thread/resume")).toBe(false);
  for (const [method, selection, applied] of [
    ["model", { model: { id: "new" } }, { model: "new" }],
    ["thinking", { thinkingOptionId: "high" }, { effort: "high" }],
    [
      "permission-mode",
      { permissionModeId: "custom-profile" },
      { activePermissionProfile: { id: "custom-profile" } },
    ],
  ] as const) {
    let resolved = false;
    const selectionResult = fixture.host
      .handleClientRequest(`codexhost/thread/${method}/select`, {
        threadId: "official",
        ...selection,
      })
      .then((reply) => {
        resolved = true;
        return reply;
      });
    await vi.waitFor(() => expect(updates.length).toBeGreaterThan(0));
    updates.shift();
    expect(resolved).toBe(false);
    settings = { ...settings, ...applied };
    fixture.official.stdout.write(
      `${JSON.stringify({ method: "thread/settings/updated", params: { threadId: "official", threadSettings: settings } })}\n`,
    );
    expect(await selectionResult).toMatchObject({
      result: {
        effectiveModel: officialCodexModelRef(String(settings.model)),
        effectiveThinkingOptionId: settings.effort,
        effectivePermissionModeId: (settings.activePermissionProfile as JsonObject).id,
      },
    });
  }
  expect(
    await fixture.host.handleClientRequest("codexhost/thread/commands/inspect", {
      threadId: "official",
    }),
  ).toMatchObject({
    result: {
      commands: [
        { id: "compact", invocation: "/compact" },
        { id: "review", invocation: "/review" },
        { id: "skill:build", invocation: "$build", kind: "skill" },
      ],
    },
  });
  writeRequest(fixture.desktopInput, {
    id: 1002,
    method: "codexhost/thread/commands/inspect",
    params: { threadId: "official" },
  });
  expect(await fixture.collector.waitFor((message) => message.id === 1002)).toMatchObject({
    result: { commands: [] },
  });
  expect(calls.filter((call) => call.method === "skills/list")).toHaveLength(1);
  expect(
    await fixture.host.handleClientRequest("codexhost/thread/command/execute", {
      threadId: "official",
      commandId: "compact",
    }),
  ).toEqual({ result: { accepted: true } });
  expect(calls).toContainEqual({
    method: "thread/compact/start",
    params: { threadId: "official" },
  });
  expect(
    await fixture.host.handleClientRequest("codexhost/thread/command/execute", {
      threadId: "official",
      commandId: "review",
      arguments: { text: "check tests" },
    }),
  ).toMatchObject({ result: { accepted: true, turnId: "review-turn" } });
  expect(calls).toContainEqual({
    method: "review/start",
    params: {
      threadId: "official",
      target: { type: "custom", instructions: "check tests" },
      delivery: "inline",
    },
  });
  expect(calls).toContainEqual({ method: "skills/list", params: { cwds: ["/workspace"] } });
  expect(calls.filter((call) => call.method === "thread/resume")).toHaveLength(5);
  expect(
    calls
      .filter((call) => call.method === "thread/resume")
      .every((call) => call.params.excludeTurns === true),
  ).toBe(true);
  const notifySettings = () =>
    fixture.official.stdout.write(
      `${JSON.stringify({ method: "thread/settings/updated", params: { threadId: "official", threadSettings: settings } })}\n`,
    );
  let approved = false;
  const selectPermission = (permissionModeId: string) =>
    fixture.host.handleClientRequest("codexhost/thread/permission-mode/select", {
      threadId: "official",
      permissionModeId,
    });
  const automatic = selectPermission(CODEX_APPROVE_FOR_ME_MODE).then((reply) => {
    approved = true;
    return reply;
  });
  await vi.waitFor(() => expect(updates[0]?.approvalsReviewer).toBe("auto_review"));
  expect(updates.shift()).toEqual({
    threadId: "official",
    permissions: ":workspace",
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
  });
  settings = { ...settings, activePermissionProfile: { id: ":workspace" } };
  notifySettings();
  await new Promise((resolve) => setImmediate(resolve));
  expect(approved).toBe(false);
  settings = { ...settings, approvalsReviewer: "auto_review" };
  notifySettings();
  await expect(automatic).resolves.toMatchObject({
    result: { effectivePermissionModeId: CODEX_APPROVE_FOR_ME_MODE },
  });

  const readOnly = selectPermission(":read-only");
  await vi.waitFor(() => expect(updates[0]?.permissions).toBe(":read-only"));
  const readOnlyUpdate = updates.shift();
  settings = {
    ...settings,
    activePermissionProfile: { id: ":read-only" },
    approvalsReviewer: readOnlyUpdate?.approvalsReviewer ?? settings.approvalsReviewer ?? null,
  };
  notifySettings();
  await expect(readOnly).resolves.toMatchObject({
    result: { effectivePermissionModeId: ":read-only" },
  });
  expect(readOnlyUpdate).toEqual({
    threadId: "official",
    permissions: ":read-only",
    approvalsReviewer: "user",
  });

  // Codex can also resume a read-only Thread with automatic review from another client.
  settings = { ...settings, approvalsReviewer: "auto_review" };
  const manual = selectPermission(":workspace");
  await vi.waitFor(() => expect(updates[0]?.permissions).toBe(":workspace"));
  const manualUpdate = updates.shift();
  settings = {
    ...settings,
    activePermissionProfile: { id: ":workspace" },
    approvalsReviewer: manualUpdate?.approvalsReviewer ?? settings.approvalsReviewer ?? null,
  };
  notifySettings();
  await expect(manual).resolves.toMatchObject({
    result: { effectivePermissionModeId: ":workspace" },
  });
  expect(manualUpdate).toEqual({
    threadId: "official",
    permissions: ":workspace",
    approvalsReviewer: "user",
  });

  // Selecting Full access must set approvalPolicy: "never" and reset automatic reviewer to "user".
  settings = { ...settings, approvalPolicy: "on-request", approvalsReviewer: "auto_review" };
  let fullAccessConfirmed = false;
  const fullAccess = selectPermission(":danger-full-access").then((reply) => {
    fullAccessConfirmed = true;
    return reply;
  });
  await vi.waitFor(() => expect(updates[0]?.permissions).toBe(":danger-full-access"));
  expect(updates.shift()).toEqual({
    threadId: "official",
    permissions: ":danger-full-access",
    approvalPolicy: "never",
    approvalsReviewer: "user",
  });
  // Profile update alone without approvalPolicy: "never" must not settle confirmation.
  settings = {
    ...settings,
    activePermissionProfile: { id: ":danger-full-access" },
    approvalsReviewer: "user",
  };
  notifySettings();
  await new Promise((resolve) => setImmediate(resolve));
  expect(fullAccessConfirmed).toBe(false);
  settings = { ...settings, approvalPolicy: "never" };
  notifySettings();
  await expect(fullAccess).resolves.toMatchObject({
    result: { effectivePermissionModeId: ":danger-full-access" },
  });

  for (const [mode, reviewer] of [
    [":codexhost-full-access-auto", "auto_review"],
    [":codexhost-full-access-user", "user"],
  ] as const) {
    const change = selectPermission(mode);
    await vi.waitFor(() => expect(updates[0]?.permissions).toBe(":danger-full-access"));
    expect(updates.shift()).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: reviewer,
    });
    settings = { ...settings, approvalPolicy: "on-request", approvalsReviewer: reviewer };
    notifySettings();
    await expect(change).resolves.toMatchObject({ result: { effectivePermissionModeId: mode } });
  }
  // Never must remain selectable when the managed reviewer cannot be reset to user.
  requirements = { allowedApprovalsReviewers: ["auto_review"] };
  settings = { ...settings, approvalsReviewer: "auto_review" };
  notifySettings();
  const never = selectPermission(":danger-full-access");
  await vi.waitFor(() => expect(updates[0]?.approvalPolicy).toBe("never"));
  expect(updates.shift()).not.toHaveProperty("approvalsReviewer");
  settings = { ...settings, approvalPolicy: "never" };
  notifySettings();
  await expect(never).resolves.toMatchObject({
    result: { effectivePermissionModeId: ":danger-full-access" },
  });
  requirements = null;
  settings = { ...settings, approvalsReviewer: "user" };
  notifySettings();

  // Downgrading from Full access ("never") back to :workspace explicitly resets approvalPolicy to "on-request".
  let downgradeConfirmed = false;
  const downgrade = selectPermission(":workspace").then((reply) => {
    downgradeConfirmed = true;
    return reply;
  });
  await vi.waitFor(() => expect(updates[0]?.permissions).toBe(":workspace"));
  expect(updates.shift()).toEqual({
    threadId: "official",
    permissions: ":workspace",
    approvalPolicy: "on-request",
  });
  // Must not confirm while approvalPolicy is still "never".
  settings = { ...settings, activePermissionProfile: { id: ":workspace" } };
  notifySettings();
  await new Promise((resolve) => setImmediate(resolve));
  expect(downgradeConfirmed).toBe(false);
  settings = { ...settings, approvalPolicy: "on-request" };
  notifySettings();
  await expect(downgrade).resolves.toMatchObject({
    result: { effectivePermissionModeId: ":workspace" },
  });

  // When enterprise requirements forbid "never", selecting Full access must NOT inject approvalPolicy: "never".
  requirements = { allowedApprovalPolicies: ["on-request"] };
  const policyClamped = selectPermission(":danger-full-access");
  await vi.waitFor(() => expect(updates[0]?.permissions).toBe(":danger-full-access"));
  expect(updates.shift()).toEqual({
    threadId: "official",
    permissions: ":danger-full-access",
  });
  settings = { ...settings, activePermissionProfile: { id: ":danger-full-access" } };
  notifySettings();
  await expect(policyClamped).resolves.toMatchObject({
    result: { effectivePermissionModeId: ":codexhost-full-access-user" },
  });

  // A managed or unreadable reviewer policy must not force a switch to user.
  for (const policy of [{ allowedApprovalsReviewers: ["auto_review"] }, undefined]) {
    requirements = policy;
    settings = {
      ...settings,
      activePermissionProfile: { id: ":danger-full-access" },
      approvalsReviewer: "auto_review",
    };
    const restricted = selectPermission(":read-only");
    await vi.waitFor(() => expect(updates[0]?.permissions).toBe(":read-only"));
    const update = updates.shift();
    settings = {
      ...settings,
      activePermissionProfile: { id: ":read-only" },
      approvalsReviewer: update?.approvalsReviewer ?? "auto_review",
    };
    notifySettings();
    await expect(restricted).resolves.toMatchObject({
      result: { effectivePermissionModeId: ":read-only" },
    });
    expect(update).toEqual({ threadId: "official", permissions: ":read-only" });
  }
});

it("keeps writer-conflicted snapshots readable and falls back to queue IDs for missing client message IDs", async () => {
  const events = new ClientChannelEvents();
  const thread = {
    id: "official",
    cwd: "/workspace",
    modelProvider: "openai",
    createdAt: 1,
    updatedAt: 1,
    status: { type: "idle" },
    turns: [],
  };
  let occupied = true;
  let loaded = false;
  let expireBetweenReads = false;
  const idle = new NativeThreadIdleRelease({
    queue: new DesktopRequestQueue(),
    isRunning: () => false,
    canRelease: () => true,
    unsubscribe: async () => {
      loaded = false;
    },
    diagnose: (error) => {
      throw error;
    },
  });
  cleanup.push(() => idle.stop());
  let latestStatus: string | undefined;
  const request = vi.fn<NativeClientChannelDependencies["request"]>(
    async (method): Promise<NativeClientReply> => {
      if (method === "thread/resume") {
        loaded = !occupied;
        return occupied
          ? { error: { code: -32600, message: "thread official already has an active writer" } }
          : {
              result: {
                thread,
                model: "gpt-5.4",
                reasoningEffort: "high",
                activePermissionProfile: { id: ":workspace" },
              },
            };
      }
      if (method === "thread/read") return { result: { thread } };
      if (method === "thread/turns/list")
        return {
          result: {
            data: latestStatus ? [{ id: "latest", status: latestStatus, items: [] }] : [],
            nextCursor: null,
          },
        };
      if (method === "thread/queue/list")
        return !loaded
          ? { error: { code: -32600, message: "Thread is not loaded" } }
          : {
              result: {
                data: [
                  { id: "missing-client-id", input: [] },
                  { id: "with-client-id", input: [], clientUserMessageId: "original-client-id" },
                ],
              },
            };
      throw new Error(`Unexpected native method ${method}`);
    },
  );
  const submit = vi.fn(async () => {
    throw new Error("Snapshots must not call Host inspect");
  });
  const host = new ClientChannelHost({
    events,
    environment: () => ({}),
    waitForPlugins: async () => {},
    listRecords: async () => [],
    listSectionPlacements: async () => [],
    locateExternalThread: async () => ({ kind: "official" }),
    loadedThread: () => undefined,
    clientHistoryTurns: () => [],
    queueSnapshot: () => ({ items: [], pausedReason: null }),
    interactions: {
      approvals: new Map(),
      questions: () => new Map(),
      isApprovalRequestId: (value): value is number => typeof value === "number",
      isQuestionRequestId: (value): value is number => typeof value === "number",
      respondApproval: async () => false,
      respondQuestion: async () => false,
    },
    native: {
      events,
      request,
      respond: async () => {},
      runThreadOperation: async (id, operation, options) => {
        const result = await idle.runOperation(id, operation, options);
        if (expireBetweenReads) {
          expireBetweenReads = false;
          idle.check();
        }
        return result;
      },
    },
    submit,
  });
  const readOnly = await host.clientSnapshot("official");
  expect(readOnly.thread.nativeSendError).toContain("请先在另一端关闭此会话");
  expect(readOnly.queue).toEqual({ items: [], pausedReason: null });
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "thread/resume",
    "thread/read",
    "thread/turns/list",
  ]);
  occupied = false;
  const writable = await host.clientSnapshot("official");
  expect(writable.thread.nativeSendError).toBeUndefined();
  expect(writable.queue?.items).toEqual([
    { id: "missing-client-id", input: [], clientUserMessageId: "missing-client-id" },
    { id: "with-client-id", input: [], clientUserMessageId: "original-client-id" },
  ]);
  expect(writable.configuration).toMatchObject({
    effectiveModel: { id: "gpt-5.4" },
    effectiveThinkingOptionId: "high",
    effectivePermissionModeId: ":workspace",
  });
  expect(submit).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledWith("thread/resume", {
    threadId: "official",
    excludeTurns: true,
  });
  for (const status of ["interrupted", "failed", "inProgress", "completed"]) {
    latestStatus = status;
    const snapshot = await host.clientSnapshot("official");
    expect(snapshot.queue?.pausedReason).toBe(
      status === "interrupted" || status === "failed" ? status : null,
    );
    expect(snapshot.queue?.items).toHaveLength(2);
  }

  const clock = vi.spyOn(Date, "now").mockReturnValue(0);
  cleanup.push(() => clock.mockRestore());
  idle.configure({ enabled: true, timeoutMinutes: 5 });
  idle.track("official");
  clock.mockReturnValue(5 * 60_000);
  expireBetweenReads = true;
  expect((await host.clientSnapshot("official")).queue?.items).toHaveLength(2);
});

it.each(["direct", "queue"])(
  "opens a fresh official Thread and pairs %s Web submissions with snapshot Items",
  async (delivery) => {
    const events = new ClientChannelEvents();
    const turns: JsonObject[] = [];
    const queued: JsonObject[] = [];
    const thread = {
      id: "official",
      cwd: "/workspace",
      modelProvider: "openai",
      createdAt: 1,
      updatedAt: 1,
      status: { type: "idle" },
      turns: [],
    };
    const request: NativeClientChannelDependencies["request"] = async (method, params) => {
      if (["thread/start", "thread/resume", "thread/read"].includes(method))
        return { result: { thread } };
      if (method === "thread/queue/list") return { result: { data: structuredClone(queued) } };
      if (method === "thread/turns/list")
        return turns.length > 0
          ? { result: { data: structuredClone([...turns].reverse()), nextCursor: null } }
          : {
              error: {
                code: -32600,
                message: `thread ${thread.id} is not materialized yet; thread/turns/list is unavailable before first user message`,
              },
            };
      if (method === "thread/queue/add") {
        const item = {
          id: String(params.clientUserMessageId),
          input: params.input ?? [],
          clientUserMessageId: String(params.clientUserMessageId),
        };
        queued.push(item);
        return { result: { queuedSubmission: item } };
      }
      if (method === "turn/start" || method === "thread/queue/start") {
        const input = method === "turn/start" ? params.input : queued.shift()?.input;
        const id = `turn-${turns.length + 1}`;
        // Official history does not echo the Web's clientUserMessageId.
        turns.push({
          id,
          status: "completed",
          items: [{ id: `${id}-user`, type: "userMessage", content: input ?? [] }],
        });
        return { result: { turn: { id, status: "inProgress", items: [] } } };
      }
      throw new Error(`Unexpected native method ${method}`);
    };
    const host = new ClientChannelHost({
      events,
      environment: () => ({}),
      waitForPlugins: async () => {},
      listRecords: async () => [],
      listSectionPlacements: async () => [],
      locateExternalThread: async () => ({ kind: "official" }),
      loadedThread: () => undefined,
      clientHistoryTurns: () => [],
      queueSnapshot: () => ({ items: [], pausedReason: null }),
      interactions: {
        approvals: new Map(),
        questions: () => new Map(),
        isApprovalRequestId: (value): value is number => typeof value === "number",
        isQuestionRequestId: (value): value is number => typeof value === "number",
        respondApproval: async () => false,
        respondQuestion: async () => false,
      },
      native: { events, request, respond: async () => {} },
      submit: async () => {
        throw new Error("Must use the official client");
      },
    });
    expect(await host.handleClientRequest("thread/start", { cwd: thread.cwd })).toHaveProperty(
      "result",
    );
    const empty = await host.clientSnapshot(thread.id);
    expect(empty.turnsPage).toEqual({ data: [], nextCursor: null });
    expect(empty.queue?.items).toEqual([]);
    expect(turns).toEqual([]);
    for (const [index, text] of ["你好", "你在做是什么"].entries()) {
      expect(
        await host.handleClientRequest("turn/start", {
          threadId: thread.id,
          ...(delivery === "queue" ? { delivery } : {}),
          clientUserMessageId: `web-${index + 1}`,
          input: [{ type: "text", text }],
        }),
      ).toHaveProperty("result");
    }
    const snapshot = await host.clientSnapshot(thread.id, { knownTurns: [] });
    expect(snapshot.turnsPage.data.map((turn) => turn.items[0]?.clientId)).toEqual([
      "web-2",
      "web-1",
    ]);
    expect(snapshot.activeTurnId).toBeUndefined();
    expect(snapshot.queue?.items).toEqual([]);
    expect(snapshot.turnsPage.data.map((turn) => turn.items[0]?.content)).toEqual([
      [{ type: "text", text: "你在做是什么" }],
      [{ type: "text", text: "你好" }],
    ]);
    const knownTurns = snapshot.turnsPage.data.map((turn) => ({
      id: String(turn.id),
      fingerprint: String(turn.fingerprint),
    }));
    const compacted = await host.clientSnapshot(thread.id, { knownTurns });
    expect(compacted.turnsPage.data.every((turn) => turn.unchanged === true)).toBe(true);
  },
);

it("only reports official admission failures as notInstalled and preserves other inspection errors", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  const request = vi
    .spyOn(OfficialRuntimeClient.prototype, "request")
    .mockRejectedValueOnce(new OfficialAdmissionError("unavailable"))
    .mockRejectedValueOnce(new Error("catalog query failed"));
  cleanup.push(() => request.mockRestore());
  expect(
    await fixture.host.handleClientRequest("codexhost/harness/inspect", { harnessId: "codex" }),
  ).toMatchObject({ result: { status: "notInstalled" } });
  expect(
    await fixture.host.handleClientRequest("codexhost/harness/inspect", { harnessId: "codex" }),
  ).toMatchObject({ result: { status: "error", error: { message: "catalog query failed" } } });
});

it("routes thread/delete to native Codex and external Host and emits thread/deleted", async () => {
  const events = new ClientChannelEvents();
  const observed: Array<{ threadId: string; method: string }> = [];
  events.subscribe((event) => {
    if (event.type === "changed") observed.push({ threadId: event.threadId, method: event.method });
  });
  const nativeCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const submitted: Array<{ method: string; params: Record<string, unknown> }> = [];
  const forgotten: string[] = [];
  const host = new ClientChannelHost({
    events,
    interactions: {
      approvals: new Map(),
      questions: () => new Map(),
      isApprovalRequestId: (_value): _value is number => false,
      isQuestionRequestId: (_value): _value is number => false,
      respondApproval: async () => false,
      respondQuestion: async () => false,
    },
    environment: () => ({}),
    waitForPlugins: async () => {},
    listRecords: async () => [],
    listSectionPlacements: async () => [],
    locateExternalThread: async (threadId) =>
      threadId === "ext-1"
        ? ({
            kind: "external",
            record: { hostThreadId: "ext-1" },
          } as never)
        : ({ kind: "official" } as const),
    loadedThread: () => undefined,
    clientHistoryTurns: () => [],
    queueSnapshot: () => ({ items: [], pausedReason: null }),
    onNativeThreadDeleted: (threadId) => {
      forgotten.push(threadId);
    },
    native: {
      events,
      request: async (method, params) => {
        nativeCalls.push({ method, params });
        return { result: {} };
      },
      respond: async () => {},
    },
    submit: async (method, params) => {
      submitted.push({ method, params });
      host.observeDesktopMessage({ method: "thread/deleted", params: { threadId: "ext-1" } });
      return { result: {} };
    },
  });

  expect(await host.handleClientRequest("thread/delete", { threadId: "codex-1" })).toEqual({
    result: {},
  });
  expect(nativeCalls).toEqual([{ method: "thread/delete", params: { threadId: "codex-1" } }]);
  expect(forgotten).toEqual(["codex-1"]);

  expect(await host.handleClientRequest("thread/delete", { threadId: "ext-1" })).toEqual({
    result: {},
  });
  expect(submitted).toEqual([{ method: "thread/delete", params: { threadId: "ext-1" } }]);
  expect(observed).toEqual([
    { threadId: "codex-1", method: "thread/deleted" },
    { threadId: "ext-1", method: "thread/deleted" },
  ]);
});

it("confirms Codex Plan Mode from native settings, fences sends, and restores from resume", async () => {
  const thread = {
    id: "plan-demo",
    cwd: "/demo",
    modelProvider: "openai",
    createdAt: 1,
    updatedAt: 1,
    status: { type: "idle" },
    turns: [],
  };
  let mode = "default";
  let queued = false;
  let materialized = false;
  let resumeUnavailable = false;
  let settingsResponse: Promise<NativeClientReply> | undefined;
  let model = "gpt-5.4";
  let effort = "medium";
  const issued: JsonObject[] = [];
  const startSettings = () => ({
    model,
    effort,
    serviceTier: "priority",
  });
  const settings = () => ({
    ...startSettings(),
    collaborationMode: { mode, settings: { model, reasoning_effort: effort } },
  });
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    respond: async () => {},
    async request(method, params): Promise<NativeClientReply> {
      if (method === "thread/start") return { result: { thread, ...startSettings() } };
      if (method === "thread/resume")
        return resumeUnavailable
          ? { error: { code: -32603, message: "Native mode is temporarily unavailable" } }
          : materialized
            ? { result: { thread, ...settings() } }
            : { error: { code: -32600, message: `no rollout found for thread id ${thread.id}` } };
      if (method === "turn/start") {
        materialized = true;
        return { result: { turn: { id: "first-turn", status: "completed" } } };
      }
      if (method === "thread/read") return { result: { thread } };
      if (method === "thread/turns/list")
        return materialized
          ? { result: { data: [], nextCursor: null } }
          : {
              error: {
                code: -32600,
                message: `thread ${thread.id} is not materialized yet; thread/turns/list is unavailable before first user message`,
              },
            };
      if (method === "thread/queue/list")
        return { result: { data: queued ? [{ id: "queued" }] : [] } };
      if (method === "thread/settings/update") {
        issued.push(params);
        return settingsResponse ?? { result: {} };
      }
      return { error: { code: -32601, message: `Unexpected ${method}` } };
    },
  });
  const select = (value: string) =>
    channel.request("codexhost/thread/collaboration-mode/select", {
      threadId: thread.id,
      mode: value,
    });
  const notify = () =>
    channel.observeMessage({
      method: "thread/settings/updated",
      params: { threadId: thread.id, threadSettings: settings() },
    });
  expect(await channel.request("thread/start", { cwd: thread.cwd })).toMatchObject({
    result: { thread },
  });
  expect((await channel.snapshot(thread.id, {})).configuration.codexCollaborationMode).toBe(
    "default",
  );
  const fresh = select("plan");
  await vi.waitFor(() =>
    expect(issued.at(-1)).toMatchObject({ collaborationMode: { mode: "plan" } }),
  );
  mode = "plan";
  notify();
  expect(await fresh).toEqual({ result: { mode: "plan" } });
  const failedWrite = { error: { code: -32093, message: "Native outcome unknown" } };
  settingsResponse = Promise.resolve(failedWrite);
  expect(await select("default")).toMatchObject({ error: { message: failedWrite.error.message } });
  settingsResponse = undefined;
  const retry = select("plan");
  await vi.waitFor(() =>
    expect(issued.at(-1)).toMatchObject({ collaborationMode: { mode: "plan" } }),
  );
  notify();
  expect(await retry).toEqual({ result: { mode: "plan" } });
  settingsResponse = Promise.resolve(failedWrite);
  expect(await select("default")).toMatchObject({ error: { message: failedWrite.error.message } });
  expect(await channel.request("turn/start", { threadId: thread.id, input: [] })).toMatchObject({
    error: { code: -32078 },
  });
  expect(
    await channel.request("thread/realtime/start", {
      threadId: thread.id,
      voiceSessionId: "voice-unconfirmed-mode",
      sdp: "offer",
    }),
  ).toMatchObject({ error: { code: -32078 } });
  expect(await channel.snapshot(thread.id, {})).toMatchObject({
    thread: { id: thread.id },
    turnsPage: { data: [] },
  });
  expect(
    (await channel.snapshot(thread.id, {})).configuration.codexCollaborationMode,
  ).toBeUndefined();
  // Native settings changed, but the notification was lost before the very first Turn.
  mode = "default";
  settingsResponse = undefined;
  expect(await channel.request("turn/start", { threadId: thread.id, input: [] })).toMatchObject({
    result: { turn: { status: "completed" } },
  });
  expect(await channel.request("turn/start", { threadId: thread.id, input: [] })).toMatchObject({
    error: { code: -32078 },
  });
  expect((await channel.snapshot(thread.id, {})).configuration.codexCollaborationMode).toBe(
    "default",
  );
  issued.length = 0;
  queued = true;
  expect(await select("plan")).toMatchObject({
    error: { message: expect.stringContaining("queued") },
  });
  expect(await select("default")).toMatchObject({
    error: { message: expect.stringContaining("queued") },
  });
  expect(issued).toEqual([]);
  queued = false;
  // Another client changed these settings after the initial snapshot.
  model = "gpt-5.4-mini";
  effort = "high";
  let settled = false;
  const switching = select("plan").then((reply) => {
    settled = true;
    return reply;
  });
  await vi.waitFor(() =>
    expect(issued).toContainEqual({
      threadId: thread.id,
      collaborationMode: {
        mode: "plan",
        settings: { model: "gpt-5.4-mini", reasoning_effort: "high", developer_instructions: null },
      },
    }),
  );
  notify();
  expect(await channel.request("turn/start", { threadId: thread.id, input: [] })).toMatchObject({
    error: { message: expect.stringContaining("confirm plan mode") },
  });
  expect(
    await channel.request("thread/realtime/start", {
      threadId: thread.id,
      voiceSessionId: "voice-changing-mode",
      sdp: "offer",
    }),
  ).toMatchObject({ error: { code: -32078, message: expect.stringContaining("plan mode") } });
  expect(settled).toBe(false);
  mode = "plan";
  effort = "low";
  notify();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
  effort = "high";
  notify();
  expect(await switching).toEqual({ result: { mode: "plan" } });
  channel.resetGeneration();
  expect((await channel.snapshot(thread.id, {})).configuration.codexCollaborationMode).toBe("plan");
  expect((await channel.snapshot(thread.id, {})).configuration).toMatchObject({
    effectiveModel: officialCodexModelRef(model, "priority"),
    effectiveThinkingOptionId: "high",
  });
  const exiting = select("default");
  await vi.waitFor(() =>
    expect(issued.at(-1)).toMatchObject({ collaborationMode: { mode: "default" } }),
  );
  mode = "default";
  notify();
  expect(await exiting).toEqual({ result: { mode: "default" } });

  const pendingWrite = Promise.withResolvers<NativeClientReply>();
  settingsResponse = pendingWrite.promise;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const entering = select("plan");
    await vi.advanceTimersByTimeAsync(0);
    expect(issued.at(-1)).toMatchObject({ collaborationMode: { mode: "plan" } });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await entering).toMatchObject({
      error: { message: expect.stringContaining("timed out") },
    });
  } finally {
    vi.useRealTimers();
  }

  const send = () => channel.request("turn/start", { threadId: thread.id, input: [] });
  expect(await send()).toMatchObject({ error: { code: -32078 } });
  expect(
    (await channel.snapshot(thread.id, {})).configuration.codexCollaborationMode,
  ).toBeUndefined();
  expect(await send()).toMatchObject({ error: { code: -32078 } });

  const expectedModel = model;
  const expectedEffort = effort;
  model = "stale-model";
  mode = "plan";
  notify();
  expect(await send()).toMatchObject({ error: { code: -32078 } });
  model = expectedModel;
  effort = "low";
  notify();
  expect(await send()).toMatchObject({ error: { code: -32078 } });
  effort = expectedEffort;

  const unknownWrite = { error: { code: -32093, message: "Native outcome unknown" } };
  pendingWrite.resolve(unknownWrite);
  await new Promise<void>((resolve) => setImmediate(resolve));
  resumeUnavailable = true;
  await expect(channel.snapshot(thread.id, {})).rejects.toThrow("temporarily unavailable");
  expect(await send()).toMatchObject({ error: { code: -32078 } });
  resumeUnavailable = false;
  expect((await channel.snapshot(thread.id, {})).configuration.codexCollaborationMode).toBe("plan");
  expect(await send()).toMatchObject({ result: { turn: { status: "completed" } } });

  // The write may also have failed without changing the native mode.
  issued.length = 0;
  expect(await select("default")).toMatchObject({ error: { message: "Native outcome unknown" } });
  expect(await send()).toMatchObject({ error: { code: -32078 } });
  expect((await channel.snapshot(thread.id, {})).configuration.codexCollaborationMode).toBe("plan");
  expect(await send()).toMatchObject({ result: { turn: { status: "completed" } } });

  issued.length = 0;
  const responseAfterNotification = Promise.withResolvers<NativeClientReply>();
  settingsResponse = responseAfterNotification.promise;
  const confirmedExit = select("default");
  await vi.waitFor(() =>
    expect(issued.at(-1)).toMatchObject({ collaborationMode: { mode: "default" } }),
  );
  mode = "default";
  notify();
  responseAfterNotification.resolve(unknownWrite);
  expect(await confirmedExit).toEqual({ result: { mode: "default" } });
  expect(await send()).toMatchObject({ result: { turn: { status: "completed" } } });
});

it("defaults omitted/null collaborationMode on start and resume, preserves unconfirmed fences, and resumes forked Threads", async () => {
  const makeThread = (id: string) => ({
    id,
    cwd: "/demo",
    modelProvider: "openai",
    createdAt: 1,
    updatedAt: 1,
    status: { type: "idle" },
    turns: [],
  });
  const threads = new Map([
    ["resume-null", makeThread("resume-null")],
    ["resume-omitted", makeThread("resume-omitted")],
    ["fork-source", makeThread("fork-source")],
    ["fork-child", makeThread("fork-child")],
  ]);
  const resumePayloads = new Map<string, JsonObject>([
    [
      "resume-null",
      { thread: threads.get("resume-null")!, model: "gpt-5.4", collaborationMode: null },
    ],
    ["resume-omitted", { thread: threads.get("resume-omitted")!, model: "gpt-5.4" }],
    [
      "fork-child",
      {
        thread: threads.get("fork-child")!,
        model: "gpt-5.4",
        collaborationMode: { mode: "plan", settings: { model: "gpt-5.4", reasoning_effort: null } },
      },
    ],
  ]);
  const calls: string[] = [];
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    respond: async () => {},
    async request(method, params): Promise<NativeClientReply> {
      calls.push(`${method}:${String(params.threadId ?? "")}`);
      if (method === "thread/resume") {
        const id = String(params.threadId);
        return { result: resumePayloads.get(id) ?? { thread: makeThread(id), model: "gpt-5.4" } };
      }
      if (method === "thread/fork")
        return { result: { thread: threads.get("fork-child")!, model: "gpt-5.4" } };
      if (method === "thread/read")
        return { result: { thread: threads.get(String(params.threadId))! } };
      if (method === "thread/turns/list") return { result: { data: [], nextCursor: null } };
      if (method === "thread/queue/list") return { result: { data: [] } };
      if (method === "thread/settings/update")
        return { error: { code: -32093, message: "Native outcome unknown" } };
      return { error: { code: -32601, message: `Unexpected ${method}` } };
    },
  });

  // Normal resume with explicit null or omitted collaborationMode defaults to "default".
  expect((await channel.snapshot("resume-null", {})).configuration.codexCollaborationMode).toBe(
    "default",
  );
  expect((await channel.snapshot("resume-omitted", {})).configuration.codexCollaborationMode).toBe(
    "default",
  );

  // Unknown write outcome: null collaborationMode confirms "default"; omitted keeps the fence.
  expect(
    await channel.request("codexhost/thread/collaboration-mode/select", {
      threadId: "resume-null",
      mode: "plan",
    }),
  ).toMatchObject({ error: { code: -32078 } });
  expect((await channel.snapshot("resume-null", {})).configuration.codexCollaborationMode).toBe(
    "default",
  );

  expect(
    await channel.request("codexhost/thread/collaboration-mode/select", {
      threadId: "resume-omitted",
      mode: "plan",
    }),
  ).toMatchObject({ error: { code: -32078 } });
  expect(
    (await channel.snapshot("resume-omitted", {})).configuration.codexCollaborationMode,
  ).toBeUndefined();

  // thread/fork omits collaborationMode; snapshot resumes once to read the authoritative mode.
  calls.length = 0;
  expect(await channel.request("thread/fork", { threadId: "fork-source" })).toMatchObject({
    result: { thread: { id: "fork-child" } },
  });
  expect((await channel.snapshot("fork-child", {})).configuration.codexCollaborationMode).toBe(
    "plan",
  );
  expect(calls.filter((entry) => entry === "thread/resume:fork-child")).toHaveLength(1);
});

it.each(["turn/start", "thread/queue/add", "thread/queue/start"])(
  "rejects mode changes while %s is awaiting native resume",
  async (method) => {
    let release!: () => void;
    let resumed!: () => void;
    const waiting = new Promise<void>((resolve) => (resumed = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const channel = new NativeClientChannel({
      events: new ClientChannelEvents(),
      respond: async () => {},
      async request(name) {
        if (name === "thread/resume") {
          resumed();
          await gate;
          return { result: { thread: { id: "sending" } } };
        }
        if (name === method) return { result: {} };
        return { error: { code: -32601, message: `Unexpected ${name}` } };
      },
    });
    const sending = channel.request(method, { threadId: "sending", input: [] });
    await waiting;
    const select = () =>
      channel.request("codexhost/thread/collaboration-mode/select", {
        threadId: "sending",
        mode: "plan",
      });
    expect(await select()).toMatchObject({
      error: { message: expect.stringContaining("sending") },
    });
    release();
    expect(await sending).toEqual({ result: {} });
    expect(await select()).not.toMatchObject({
      error: { message: expect.stringContaining("sending") },
    });
  },
);

it("routes thread/revert for official Codex threads through ClientChannelHost", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  const external = await startPiThread(fixture);
  const record = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(external));
  if (!record) throw new Error("Missing fixture Thread");
  const home = mkdtempSync(path.join(tmpdir(), "official-revert-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const calls: Array<{ method: string; params: JsonObject }> = [];
  const nativeReply: NativeClientReply = {
    result: {
      thread: { id: "official", cwd: "/workspace", turns: [] },
      turnsBackwardsCursor: null,
      itemsBackwardsCursor: null,
    },
  };
  const request = vi.fn(async (method: string, params: JsonObject): Promise<NativeClientReply> => {
    calls.push({ method, params });
    if (method === "thread/resume")
      return { result: { thread: { id: "official", cwd: "/workspace" } } };
    if (method === "thread/read")
      return {
        result: { thread: { id: "official", cwd: "/workspace", status: { type: "idle" } } },
      };
    if (method === "thread/queue/list") return { result: { data: [], nextCursor: null } };
    if (method === "thread/turns/list")
      return {
        result: { data: [{ id: "turn-last", status: "completed", items: [] }], nextCursor: null },
      };
    if (method === "thread/revert") return nativeReply;
    return { result: {} };
  });
  const submit = vi.fn(async () => ({ result: { thread: { id: external, turns: [] } } }));
  const events = new ClientChannelEvents();
  const changed = vi.spyOn(events, "changed");
  const host = new ClientChannelHost({
    events,
    environment: () => ({ HOME: home, USERPROFILE: home }),
    waitForPlugins: async () => {},
    listRecords: async () => [],
    listSectionPlacements: async () => [],
    locateExternalThread: async (id) =>
      id === external ? { kind: "external", record, thread: null } : { kind: "official" },
    loadedThread: () => undefined,
    clientHistoryTurns: () => [],
    queueSnapshot: () => ({ items: [], pausedReason: null }),
    interactions: {
      approvals: new Map(),
      questions: () => new Map(),
      isApprovalRequestId: (value): value is number => typeof value === "number",
      isQuestionRequestId: (value): value is number => typeof value === "number",
      respondApproval: async () => false,
      respondQuestion: async () => false,
    },
    native: { events, request, respond: async () => {} },
    submit,
  });

  const reply = await host.handleClientRequest("thread/revert", {
    threadId: "official",
    beforeTurnId: "turn-last",
  });
  expect(reply).toEqual(nativeReply);
  expect(submit).not.toHaveBeenCalled();
  expect(calls).toContainEqual({
    method: "thread/revert",
    params: { threadId: "official", beforeTurnId: "turn-last" },
  });
  expect(changed).toHaveBeenCalledWith("official", "thread/reverted");

  await host.handleClientRequest("thread/revert", {
    threadId: external,
    beforeTurnId: "turn-last",
  });
  expect(submit).toHaveBeenLastCalledWith(
    "thread/revert",
    { threadId: external, beforeTurnId: "turn-last" },
    undefined,
  );
});

it("routes codexhost/thread/rewind for official Codex and external threads through ClientChannelHost", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  const external = await startPiThread(fixture);
  const record = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(external));
  if (!record) throw new Error("Missing fixture Thread");
  const home = mkdtempSync(path.join(tmpdir(), "official-rewind-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const calls: Array<{ method: string; params: JsonObject }> = [];
  const nativeReply: NativeClientReply = {
    result: {
      thread: { id: "official", cwd: "/workspace", turns: [] },
      turnsBackwardsCursor: null,
      itemsBackwardsCursor: null,
    },
  };
  const request = vi.fn(async (method: string, params: JsonObject): Promise<NativeClientReply> => {
    calls.push({ method, params });
    if (method === "thread/resume")
      return { result: { thread: { id: "official", cwd: "/workspace" } } };
    if (method === "thread/read")
      return {
        result: { thread: { id: "official", cwd: "/workspace", status: { type: "idle" } } },
      };
    if (method === "thread/queue/list") return { result: { data: [], nextCursor: null } };
    if (method === "thread/turns/list")
      return {
        result: {
          data: [
            { id: "turn-2", status: "completed", items: [] },
            { id: "turn-1", status: "completed", items: [] },
          ],
          nextCursor: null,
        },
      };
    if (method === "thread/revert") return nativeReply;
    return { result: {} };
  });
  const submit = vi.fn(async () => ({ result: { thread: { id: external, turns: [] } } }));
  const events = new ClientChannelEvents();
  const changed = vi.spyOn(events, "changed");
  const host = new ClientChannelHost({
    events,
    environment: () => ({ HOME: home, USERPROFILE: home }),
    waitForPlugins: async () => {},
    listRecords: async () => [],
    listSectionPlacements: async () => [],
    locateExternalThread: async (id) =>
      id === external ? { kind: "external", record, thread: null } : { kind: "official" },
    loadedThread: () => undefined,
    clientHistoryTurns: () => [],
    queueSnapshot: () => ({ items: [], pausedReason: null }),
    interactions: {
      approvals: new Map(),
      questions: () => new Map(),
      isApprovalRequestId: (value): value is number => typeof value === "number",
      isQuestionRequestId: (value): value is number => typeof value === "number",
      respondApproval: async () => false,
      respondQuestion: async () => false,
    },
    native: { events, request, respond: async () => {} },
    submit,
  });

  const missingThreadId = await host.handleClientRequest("codexhost/thread/rewind", {
    beforeTurnId: "turn-1",
  });
  expect(missingThreadId).toEqual({
    error: { code: -32602, message: "threadId is required" },
  });

  const reply = await host.handleClientRequest("codexhost/thread/rewind", {
    threadId: "official",
    beforeTurnId: "turn-1",
  });
  expect(reply).toEqual(nativeReply);
  expect(submit).not.toHaveBeenCalled();
  expect(calls).toContainEqual({
    method: "thread/revert",
    params: { threadId: "official", beforeTurnId: "turn-1" },
  });
  expect(changed).toHaveBeenCalledWith("official", "thread/reverted");

  await host.handleClientRequest("codexhost/thread/rewind", {
    threadId: external,
    beforeTurnId: "turn-1",
  });
  expect(submit).toHaveBeenLastCalledWith(
    "codexhost/thread/rewind",
    { threadId: external, beforeTurnId: "turn-1" },
    undefined,
  );
});

it("dispatches thread/read, thread/turns/list, and thread/queue/list in parallel during snapshot", async () => {
  const arrived = new Set<string>();
  const barrier = Promise.withResolvers<void>();
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    respond: async () => {},
    async request(method, params): Promise<NativeClientReply> {
      if (method === "thread/resume") {
        return {
          result: {
            thread: {
              id: String(params.threadId),
              cwd: "/tmp/ws",
              modelProvider: "openai",
              createdAt: 1,
              updatedAt: 1,
              status: { type: "idle" },
              turns: [],
            },
            model: "gpt-5.4",
            collaborationMode: null,
          },
        };
      }
      if (
        method === "thread/read" ||
        method === "thread/turns/list" ||
        method === "thread/queue/list"
      ) {
        arrived.add(method);
        if (arrived.size === 3) barrier.resolve();
        // If these three requests ran serially, waiting on the 3-way barrier would stall.
        await Promise.race([
          barrier.promise,
          new Promise<never>((_, reject) =>
            setTimeout(
              () =>
                reject(new Error(`Snapshot requests were not parallel: ${[...arrived].join(",")}`)),
              500,
            ),
          ),
        ]);
        if (method === "thread/read") {
          return {
            result: {
              thread: {
                id: String(params.threadId),
                cwd: "/tmp/ws",
                modelProvider: "openai",
                createdAt: 1,
                updatedAt: 1,
                status: { type: "idle" },
                turns: [],
              },
            },
          };
        }
        if (method === "thread/turns/list") return { result: { data: [], nextCursor: null } };
        return {
          result: {
            data: [
              {
                id: "q-1",
                input: [{ type: "text", text: "queued" }],
                presentationInput: null,
              },
            ],
          },
        };
      }
      return { error: { code: -32601, message: `Unexpected ${method}` } };
    },
  });

  const snapshot = await channel.snapshot("parallel-thread", {}, { includeQueue: true });
  expect(arrived).toEqual(new Set(["thread/read", "thread/turns/list", "thread/queue/list"]));
  expect(snapshot.queue?.items).toHaveLength(1);
  expect(snapshot.queue?.items[0]?.clientUserMessageId).toBe("q-1");
});

it("does not emit unhandledRejection when handoff or roleSnapshot rejects after early snapshot failure", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const events = new ClientChannelEvents();
    const host = new ClientChannelHost({
      events,
      locateExternalThread: async () => ({ kind: "official" }),
      loadedThread: () => undefined,
      readThreadHandoff: () =>
        new Promise((_, reject) => setTimeout(() => reject(new Error("handoff boom")), 5)),
      readThreadRoleSnapshot: () =>
        new Promise((_, reject) => setTimeout(() => reject(new Error("role boom")), 5)),
      environment: () => ({}),
      request: async () => ({ error: { code: -32601, message: "unused" } }),
      notify: () => {},
      onNativeResponse: () => {},
      native: {
        events,
        respond: async () => {},
        request: async (method: string) => {
          if (method === "thread/resume") {
            return { error: { code: -32600, message: "resume failed early" } };
          }
          return { error: { code: -32601, message: `Unexpected ${method}` } };
        },
      },
    } as never);

    await expect(host.clientSnapshot("early-fail-thread")).rejects.toThrow("resume failed early");
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
