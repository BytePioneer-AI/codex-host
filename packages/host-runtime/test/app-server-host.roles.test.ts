import { PassThrough } from "node:stream";
import {
  HARNESS_PREFERENCES_PATCH_METHOD,
  ROLES_DELETE_METHOD,
  ROLES_GET_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
  decodeHarnessPluginRoute,
  encodeHarnessPluginRoute,
  harnessIdSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  rolesSaveResultSchema,
  type JsonObject,
} from "@codexhost/shared-contracts";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { expect, it, vi } from "vitest";
import { runDelegationCli } from "../src/delegation-cli.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import type { DelegationControlRegistration } from "../src/delegation-types.js";
import { roleThreadParams } from "../src/role-threads.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import {
  createFixture,
  readJsonLine,
  requestId,
  requiredMessageId,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

const input = {
  name: '审查官 "甲"',
  description: "Check the evidence",
  harnessId: "pi",
  model: "fake-model-v1.primary",
  thinkingOptionId: "high",
  avatar: "builtin:reviewer-otter",
  accentColor: "sage",
  instructions: "# Private child context\n\n---\n\nExamine the original evidence.",
};
const snapshot = { name: input.name, avatar: input.avatar, accentColor: input.accentColor };
const envelope = `<codexhost_role slug="reviewer" name="审查官 &quot;甲&quot;">\n${input.instructions}\n</codexhost_role>`;

type Fixture = ReturnType<typeof createFixture>;
function client(fixture: Fixture) {
  let sequence = 0;
  return (method: string, params: JsonObject = {}) => {
    const id = ++sequence;
    writeRequest(fixture.desktopInput, { id, method, params });
    return fixture.collector.waitFor((message) => requestId(message, id));
  };
}

it("serves Role CRUD and injects the creation-time Role only on an external Thread's first Turn", async () => {
  const fixture = createFixture();
  const call = client(fixture);
  try {
    await fixture.ready;
    expect(await fixture.host.handleClientRequest(ROLES_LIST_METHOD, {})).toMatchObject({
      result: {
        roles: expect.arrayContaining([expect.objectContaining({ slug: "lead", harnessId: "pi" })]),
      },
    });
    Object.assign(fixture.adapter, {
      normalizeStoredThinkingOptionId: (id: string) =>
        id === "old-high"
          ? harnessThinkingOptionIdSchema.parse("high")
          : id === "old-off"
            ? harnessThinkingOptionIdSchema.parse("off")
            : undefined,
      normalizeStoredModelRef: (ref: { id: string }) =>
        ref.id === "legacy" ? fixture.adapter.catalog.models[0]?.ref : undefined,
    });
    const created = rolesSaveResultSchema.parse(
      (await call(ROLES_SAVE_METHOD, { ...input, model: "legacy", thinkingOptionId: "old-high" }))
        .result,
    ).role;
    const expectedSnapshot = { ...snapshot, slug: created.slug };
    expect(await call(ROLES_GET_METHOD, { slug: created.slug })).toMatchObject({
      result: { role: created },
    });
    const started = await fixture.host.handleClientRequest("thread/start", {
      roleSlug: created.slug,
      cwd: "/synthetic",
      historyMode: "paginated",
    });
    if ("error" in started) throw new Error(started.error.message);
    expect(started.result).toMatchObject({ thread: { roleSnapshot: expectedSnapshot } });
    const threadId = hostThreadIdSchema.parse(
      ((started.result as JsonObject).thread as JsonObject).id,
    );
    expect(fixture.adapter.sessions[0]?.initialState).toMatchObject({
      effectiveModel: { id: input.model },
      effectiveThinkingOptionId: input.thinkingOptionId,
    });

    expect(
      await call("codexhost/thread/thinking/select", { threadId, thinkingOptionId: "old-off" }),
    ).toMatchObject({ result: { effectiveThinkingOptionId: "off" } });
    expect(
      await call("codexhost/harness/selection/normalize", {
        harnessId: "pi",
        model: { id: "legacy" },
        thinkingOptionId: "old-high",
      }),
    ).toMatchObject({ result: { model: { id: input.model }, thinkingOptionId: "high" } });
    await call(ROLES_SAVE_METHOD, {
      ...input,
      slug: created.slug,
      name: "Renamed",
      instructions: "Changed prompt",
    });
    expect(await call(ROLES_DELETE_METHOD, { slug: created.slug })).toMatchObject({
      result: { deleted: true },
    });
    expect(await call(ROLES_GET_METHOD, { slug: created.slug })).toMatchObject({
      result: { role: null },
    });
    for (const text of ["first task", "second task"]) {
      const reply = await call("turn/start", { threadId, input: [{ type: "text", text }] });
      const turnId = String(((reply.result as JsonObject).turn as JsonObject).id);
      const session = fixture.adapter.sessions[0]!;
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      session.appendText("answer");
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
    }
    const native = await fixture.adapter.sessions[0]!.readSnapshot();
    if (!native.ok) throw new Error(native.error.message);
    // Official Codex Desktop (`origin === "desktop"`) must never inject `<codexhost_ui>`.
    expect(native.value.turns.map(({ input }) => input[0]?.text)).toEqual([
      `${envelope.replace('slug="reviewer"', `slug="${created.slug}"`)}\n\nfirst task`,
      "second task",
    ]);
    const history = await call("thread/turns/list", { threadId, limit: 20, itemsView: "full" });
    expect(history.result).toMatchObject({
      data: expect.arrayContaining([
        expect.objectContaining({
          items: expect.arrayContaining([
            expect.objectContaining({
              type: "userMessage",
              content: [{ type: "text", text: "first task", text_elements: [] }],
            }),
          ]),
        }),
      ]),
    });
    expect(await call("codexhost/thread/inspect", { threadId })).toMatchObject({
      result: { roleSnapshot: expectedSnapshot },
    });
    expect(
      await call("codexhost/thread/ownership/list", {
        threadIds: [threadId, "plain-codex-thread"],
        includeRoleSnapshots: true,
      }),
    ).toEqual({
      id: expect.any(Number),
      result: {
        threads: [
          { threadId, owner: "external", harnessId: "pi", roleSnapshot: expectedSnapshot },
          { threadId: "plain-codex-thread", owner: "codex" },
        ],
      },
    });
    expect(
      await call("codexhost/thread/ownership/list", {
        threadIds: [threadId],
      }),
    ).toEqual({
      id: expect.any(Number),
      result: {
        threads: [{ threadId, owner: "external", harnessId: "pi" }],
      },
    });
  } finally {
    await stopFixture(fixture);
  }
});

it.each([
  { desktopThinking: undefined, expectedThinking: "high" },
  { desktopThinking: "off", expectedThinking: "off" },
])(
  "uses the external Desktop draft's confirmed settings with thinking $desktopThinking",
  async ({ desktopThinking, expectedThinking }) => {
    const fixture = createFixture();
    const call = client(fixture);
    try {
      await fixture.ready;
      const { role } = rolesSaveResultSchema.parse(
        (
          await call(ROLES_SAVE_METHOD, {
            ...input,
            model: "fake-model-v1.secondary",
            thinkingOptionId: "low",
          })
        ).result,
      );
      const reply = await call("thread/start", {
        model: encodeHarnessPluginRoute({
          harnessId: "pi",
          model: { id: input.model },
          ...(desktopThinking ? { thinkingOptionId: desktopThinking } : {}),
        }),
        cwd: "/synthetic",
        config: { codexhostRoleSlug: role.slug, model_reasoning_effort: "low" },
      });
      expect(reply).toMatchObject({
        result: { thread: { roleSnapshot: { ...snapshot, slug: role.slug } } },
      });
      expect(fixture.adapter.sessions[0]?.initialState).toMatchObject({
        effectiveModel: { id: input.model },
        effectiveThinkingOptionId: expectedThinking,
      });
    } finally {
      await stopFixture(fixture);
    }
  },
);

it("keeps an external Desktop role's default Thinking when the shared Host owns creation", async () => {
  const owner = createFixture();
  const bridge = new SharedThreadBridge({
    delegateCreates: true,
    diagnose: () => undefined,
    connect: async () => ({
      request: async (method, params) =>
        (await owner.host.handleClientRequest(method, params)) as JsonObject,
      respond: async () => undefined,
      subscribe: () => () => undefined,
      close: () => undefined,
      closed: new Promise<void>(() => {}),
    }),
  });
  const desktop = createFixture({ sharedThreads: bridge });
  try {
    await Promise.all([owner.ready, desktop.ready]);
    const desktopCall = client(desktop);
    const configured = {
      ...input,
      slug: "reviewer",
      model: "fake-model-v1.secondary",
      thinkingOptionId: "low",
    };
    await client(owner)(ROLES_SAVE_METHOD, configured);
    await desktopCall(ROLES_SAVE_METHOD, configured);
    const result = await desktopCall("thread/start", {
      model: encodeHarnessPluginRoute({ harnessId: "pi", model: { id: input.model } }),
      cwd: "/synthetic",
      config: { codexhostRoleSlug: configured.slug, model_reasoning_effort: "low" },
    });
    expect(result).toMatchObject({
      result: { thread: { roleSnapshot: { ...snapshot, slug: configured.slug } } },
    });
    expect(desktop.adapter.sessions).toHaveLength(0);
    expect(owner.adapter.sessions[0]?.initialState).toMatchObject({
      effectiveModel: { id: input.model },
      effectiveThinkingOptionId: "high",
    });
  } finally {
    await stopFixture(desktop);
    await stopFixture(owner);
  }
});

it("creates a native Codex Role Thread from a Desktop draft with hidden instructions and rewrites a parent Role mention without leaking its prompt", async () => {
  const fixture = createFixture();
  const call = client(fixture);
  try {
    await fixture.ready;
    const initializing = call("initialize", {
      clientInfo: { name: "roles-test", version: "1" },
      capabilities: { experimentalApi: true },
    });
    const init = await readJsonLine(fixture.official.stdin);
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(init),
      result: { userAgent: "official" },
    });
    await initializing;
    expect(await readJsonLine(fixture.official.stdin)).toMatchObject({ method: "initialized" });
    await call(ROLES_SAVE_METHOD, {
      ...input,
      slug: "reviewer",
      harnessId: "codex",
      model: "role-model~fast",
      thinkingOptionId: "medium",
    });
    const starting = call("thread/start", {
      request: {
        cwd: "/synthetic",
        model: "override-model",
        config: { codexhostRoleSlug: "reviewer", model_reasoning_effort: "low" },
      },
    });
    const start = await readJsonLine(fixture.official.stdin);
    // Official Codex Desktop (`origin === "desktop"`) must never inject `<codexhost_ui>`.
    expect(start).toMatchObject({
      method: "thread/start",
      params: {
        model: "override-model",
        config: { model_reasoning_effort: "low" },
        developerInstructions: envelope,
      },
    });
    expect(start.params).not.toHaveProperty("roleSlug");
    expect(start.params).not.toHaveProperty("config.codexhostRoleSlug");
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(start),
      result: { thread: { id: "codex-role-thread", cwd: "/synthetic" } },
    });
    expect(await starting).toMatchObject({
      result: { thread: { roleSnapshot: { ...snapshot, slug: "reviewer" } } },
    });
    for (const [index, selection] of [{ model: "native-default-thinking" }, {}].entries()) {
      const creating = call("thread/start", {
        cwd: "/synthetic",
        ...selection,
        config: { codexhostRoleSlug: "reviewer" },
      });
      const request = await readJsonLine(fixture.official.stdin);
      expect(request.params).toEqual({
        cwd: "/synthetic",
        ...selection,
        config: {},
        developerInstructions: envelope,
      });
      writeRequest(fixture.official.stdout, {
        id: requiredMessageId(request),
        result: { thread: { id: `native-default-${index}`, cwd: "/synthetic" } },
      });
      expect(await creating).toMatchObject({
        result: { thread: { roleSnapshot: { ...snapshot, slug: "reviewer" } } },
      });
    }

    const resumingBeforeFirstTurn = call("thread/resume", {
      threadId: "codex-role-thread",
    });
    const resumeBeforeTurn = await readJsonLine(fixture.official.stdin);
    expect(resumeBeforeTurn).toMatchObject({
      method: "thread/resume",
      params: { threadId: "codex-role-thread" },
    });
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(resumeBeforeTurn),
      error: { code: -32600, message: "no rollout found for thread id codex-role-thread" },
    });
    expect(await resumingBeforeFirstTurn).toMatchObject({
      result: {
        thread: {
          id: "codex-role-thread",
          turns: [],
          roleSnapshot: { ...snapshot, slug: "reviewer" },
        },
        initialTurnsPage: null,
        turnsBackwardsCursor: null,
        itemsBackwardsCursor: null,
      },
    });

    const resumeSuccessId = "desktop-resume-success-1";
    writeRequest(fixture.desktopInput, {
      id: resumeSuccessId,
      method: "thread/resume",
      params: { threadId: "codex-role-thread" },
    });
    const resumeSucceeded = await readJsonLine(fixture.official.stdin);
    expect(resumeSucceeded).toMatchObject({
      method: "thread/resume",
      params: { threadId: "codex-role-thread" },
    });
    const brokerResumeId = requiredMessageId(resumeSucceeded);
    expect(brokerResumeId).not.toBe(resumeSuccessId);
    const resumedResult = {
      thread: {
        id: "codex-role-thread",
        turns: [{ id: "turn-1" }],
      },
      initialTurnsPage: null,
    };
    writeRequest(fixture.official.stdout, {
      id: brokerResumeId,
      result: resumedResult,
    });
    const resumeSuccessReply = await fixture.collector.waitFor(
      (message) => message.id === resumeSuccessId || message.id === brokerResumeId,
    );
    expect(resumeSuccessReply).toEqual({
      id: resumeSuccessId,
      result: resumedResult,
    });

    const steering = call("turn/start", {
      threadId: "another-codex-thread",
      input: [
        {
          type: "text",
          text: "First ask [@审查官](subagent://codexhost-role/reviewer), then summarize.",
        },
      ],
    });
    const turn = await readJsonLine(fixture.official.stdin);
    expect(turn).toMatchObject({
      method: "turn/start",
      params: {
        input: expect.arrayContaining([
          expect.objectContaining({
            type: "text",
            text: expect.stringContaining("First ask @审查官, then summarize."),
          }),
        ]),
      },
    });
    expect(JSON.stringify(turn.params)).toContain("delegate start --role reviewer");
    expect(JSON.stringify(turn.params)).toContain(input.description);
    expect(JSON.stringify(turn.params)).not.toContain("Private child context");
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(turn),
      result: { turn: { id: "parent-turn" } },
    });
    await steering;

    // #9: Official queue writes rewrite @role mentions while preserving presentationInput.
    const presentation = [
      { type: "text", text: "Queued [@审查官](subagent://codexhost-role/reviewer)" },
    ];
    for (const [method, extra] of [
      ["thread/queue/add", {}],
      ["thread/queue/update", { queuedSubmissionId: "q-1" }],
    ] as const) {
      const queued = call(method, {
        threadId: "another-codex-thread",
        ...extra,
        input: presentation,
        presentationInput: presentation,
      });
      const forwarded = await readJsonLine(fixture.official.stdin);
      expect(forwarded).toMatchObject({
        method,
        params: {
          presentationInput: presentation,
          input: expect.arrayContaining([
            expect.objectContaining({
              type: "text",
              text: expect.stringContaining("Queued @审查官"),
            }),
          ]),
        },
      });
      expect(JSON.stringify(forwarded.params)).toContain("delegate start --role reviewer");
      expect(JSON.stringify(forwarded.params)).toContain(input.description);
      expect(JSON.stringify(forwarded.params)).not.toContain("Private child context");
      writeRequest(fixture.official.stdout, {
        id: requiredMessageId(forwarded),
        result: { queuedSubmission: { id: "q-1" } },
      });
      await queued;
    }

    await call(ROLES_DELETE_METHOD, { slug: "reviewer" });
    expect(await call("codexhost/thread/inspect", { threadId: "codex-role-thread" })).toMatchObject(
      {
        result: { owner: "codex", roleSnapshot: { ...snapshot, slug: "reviewer" } },
      },
    );

    // #10: Official roleSnapshot is attached to catalog/read and sections/list rows as well.
    const catalogRead = call("codexhost/thread/catalog/read", {});
    const catalogList = await readJsonLine(fixture.official.stdin);
    expect(catalogList).toMatchObject({ method: "thread/list" });
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(catalogList),
      result: {
        data: [{ id: "codex-role-thread", cwd: "/synthetic", createdAt: 1, updatedAt: 1 }],
        nextCursor: null,
        backwardsCursor: null,
      },
    });
    expect(await catalogRead).toMatchObject({
      result: {
        threads: expect.arrayContaining([
          expect.objectContaining({
            id: "codex-role-thread",
            roleSnapshot: { ...snapshot, slug: "reviewer" },
          }),
        ]),
      },
    });

    const sectionsRead = call("codexhost/thread/sections/list", {});
    const sectionListReq = await readJsonLine(fixture.official.stdin);
    expect(sectionListReq).toMatchObject({ method: "threadSection/list" });
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(sectionListReq),
      result: { data: [{ id: "sec-1", name: "Roles" }], nextCursor: null },
    });
    const sectionThreadsReq = await readJsonLine(fixture.official.stdin);
    expect(sectionThreadsReq).toMatchObject({
      method: "thread/list",
      params: { sectionId: "sec-1" },
    });
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(sectionThreadsReq),
      result: {
        data: [{ id: "codex-role-thread", cwd: "/synthetic" }],
        nextCursor: null,
        backwardsCursor: null,
      },
    });
    expect(await sectionsRead).toMatchObject({
      result: {
        sections: [
          expect.objectContaining({
            id: "sec-1",
            threads: [
              expect.objectContaining({
                id: "codex-role-thread",
                roleSnapshot: { ...snapshot, slug: "reviewer" },
              }),
            ],
          }),
        ],
      },
    });
    expect(
      await call("codexhost/thread/ownership/list", {
        threadIds: ["codex-role-thread", "another-codex-thread"],
        includeRoleSnapshots: true,
      }),
    ).toEqual({
      id: expect.any(Number),
      result: {
        threads: [
          {
            threadId: "codex-role-thread",
            owner: "codex",
            roleSnapshot: { ...snapshot, slug: "reviewer" },
          },
          { threadId: "another-codex-thread", owner: "codex" },
        ],
      },
    });
    expect(
      await call("codexhost/thread/ownership/list", {
        threadIds: ["codex-role-thread"],
      }),
    ).toEqual({
      id: expect.any(Number),
      result: {
        threads: [{ threadId: "codex-role-thread", owner: "codex" }],
      },
    });
  } finally {
    await stopFixture(fixture);
  }
});

it("dispatches --role through the CLI and Host with explicit, Role, and Harness preference precedence", async () => {
  let api: DelegationControlRegistration | undefined;
  const fixture = createFixture({
    onDelegationApi: (registered) => {
      api = registered;
      return undefined;
    },
  });
  if (!api) throw new Error("Delegation API was not registered");
  const server = await startDelegationControlServer({ token: "roles-token", api });
  const call = client(fixture);
  const run = async (parentId: string, task: string, role: string, args: string[] = []) => {
    const output = new PassThrough();
    const diagnosticOutput = new PassThrough();
    const code = await runDelegationCli({
      arguments: [
        "delegate",
        "start",
        "--role",
        role,
        "--task",
        task,
        "--parent-thread",
        parentId,
        "--cwd",
        fixture.mappingStoreDirectory,
        ...args,
      ],
      environment: {
        CODEXHOST_RUNTIME_ENDPOINT: server.endpoint,
        CODEXHOST_RUNTIME_TOKEN: "roles-token",
      },
      output,
      diagnosticOutput,
    });
    const payload = (code === 0 ? output : diagnosticOutput).read()?.toString() ?? "";
    return { code, payload };
  };
  try {
    await fixture.ready;
    const parent = await call("thread/start", { cwd: "/synthetic", model: "codexhost/pi-native" });
    const parentId = String(((parent.result as JsonObject).thread as JsonObject).id);
    expect(
      await call(HARNESS_PREFERENCES_PATCH_METHOD, {
        operations: [
          {
            kind: "delegation",
            harnessId: "pi",
            configuration: { model: { id: "fake-model-v1.secondary" }, thinkingOptionId: "low" },
          },
        ],
      }),
    ).not.toHaveProperty("error");
    Object.assign(fixture.adapter, {
      normalizeStoredThinkingOptionId: (id: string) =>
        id === "old-high" ? harnessThinkingOptionIdSchema.parse("high") : undefined,
    });
    await call(ROLES_SAVE_METHOD, { ...input, slug: "reviewer", thinkingOptionId: "old-high" });
    await call(ROLES_SAVE_METHOD, {
      ...input,
      slug: "override",
      harnessId: "codex",
      model: "codex-only-model",
      thinkingOptionId: "xhigh",
    });
    const { model: _model, thinkingOptionId: _thinking, ...inherit } = input;
    await call(ROLES_SAVE_METHOD, { ...inherit, slug: "inheriting" });
    const missing = await run(parentId, "should not start", "missing", [
      "--worktree",
      "missing-role-branch",
    ]);
    expect(missing.code).not.toBe(0);
    expect(missing.payload).toContain("ROLE_NOT_FOUND");
    expect(
      (await fixture.mappingStore.listThreads()).map(({ hostThreadId }) => hostThreadId),
    ).toEqual([parentId]);
    for (const choice of [
      { slug: "reviewer", flags: [], model: input.model, thinking: "high" },
      {
        slug: "override",
        flags: ["--harness", "pi"],
        model: "fake-model-v1.secondary",
        thinking: "low",
      },
      {
        slug: "override",
        flags: ["--harness", "pi", "--model", "fake-model-v1.secondary", "--thinking", "off"],
        model: "fake-model-v1.secondary",
        thinking: "off",
      },
      { slug: "inheriting", flags: [], model: "fake-model-v1.secondary", thinking: "low" },
    ]) {
      const task = `Review with ${choice.thinking}`;
      const result = await run(parentId, task, choice.slug, choice.flags);
      expect(result.code, result.payload).toBe(0);
      const started = JSON.parse(result.payload);
      if (choice.slug === "reviewer") {
        for (const id of ["high", "old-high"]) {
          const retry = await run(parentId, task, choice.slug, ["--thinking=" + id]);
          expect(JSON.parse(retry.payload).threadId).toBe(started.threadId);
        }
      }
      expect(started).toMatchObject({
        harnessId: "pi",
        configuration: {
          requested: { model: { id: choice.model }, thinkingOptionId: choice.thinking },
        },
      });
      const record = await fixture.mappingStore.getThread(
        hostThreadIdSchema.parse(started.threadId),
      );
      expect(record?.roleSnapshot).toEqual({ ...snapshot, slug: choice.slug });
      expect(record?.injectedTurnPrefixes?.[0]?.hostTurnId).toBe(started.turnId);
      expect(record?.pendingInjectedText).toBeUndefined();
      const session = fixture.adapter.sessions.at(-1)!;
      session.appendText("review");
      session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", started.turnId),
      );
      const native = await session.readSnapshot();
      if (!native.ok) throw new Error(native.error.message);
      // Desktop-hosted delegated turns must never inject `<codexhost_ui>`.
      expect(native.value.turns[0]?.input[0]?.text).toBe(
        `${envelope.replace('slug="reviewer"', `slug="${choice.slug}"`)}\n\n${task}`,
      );
    }
  } finally {
    await server.close();
    await stopFixture(fixture);
  }
});

it("resolves ~fast/~ultrafast Role models and drops Role model/thinking when overriding Harness", () => {
  const baseRole = {
    slug: "fast-reviewer",
    name: "Fast Reviewer",
    description: "Fast",
    avatar: "builtin:reviewer-otter" as const,
    accentColor: "sage" as const,
    harnessId: harnessIdSchema.parse("pi"),
    model: "gpt-5.4~fast",
    thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
    instructions: "Review",
    updatedAt: "2026-12-02T00:00:00.000Z",
  };
  const external = roleThreadParams(
    { id: 1, method: "thread/start", params: { roleSlug: baseRole.slug } },
    { roleSlug: baseRole.slug },
    baseRole,
  );
  expect(decodeHarnessPluginRoute(external.model)).toEqual({
    harnessId: "pi",
    model: { id: "gpt-5.4", serviceTier: "priority" },
    thinkingOptionId: "high",
  });

  const codex = roleThreadParams(
    { id: 2, method: "thread/start", params: { roleSlug: baseRole.slug } },
    { roleSlug: baseRole.slug },
    { ...baseRole, harnessId: harnessIdSchema.parse("codex"), model: "gpt-5.4~ultrafast" },
  );
  expect(codex).toMatchObject({
    model: "gpt-5.4",
    serviceTier: "ultrafast",
    config: { model_reasoning_effort: "high" },
  });

  const overridden = roleThreadParams(
    { id: 3, method: "thread/start", params: { roleSlug: baseRole.slug, harnessId: "claude" } },
    { roleSlug: baseRole.slug, harnessId: "claude" },
    baseRole,
  );
  expect(decodeHarnessPluginRoute(overridden.model)).toEqual({ harnessId: "claude" });

  const overriddenToCodex = roleThreadParams(
    { id: 4, method: "thread/start", params: { roleSlug: baseRole.slug, harnessId: "codex" } },
    { roleSlug: baseRole.slug, harnessId: "codex" },
    baseRole,
  );
  expect(overriddenToCodex).not.toHaveProperty("model");
  expect(overriddenToCodex).not.toHaveProperty("serviceTier");
  expect(overriddenToCodex).not.toHaveProperty("config");

  // #13: Plain native Codex model (string or HarnessModelRef) without harnessId stays on Codex.
  const nativeModelString = roleThreadParams(
    { id: 5, method: "thread/start", params: { roleSlug: baseRole.slug, model: "gpt-5.4" } },
    { roleSlug: baseRole.slug, model: "gpt-5.4" },
    baseRole,
  );
  expect(nativeModelString).toMatchObject({ model: "gpt-5.4" });
  expect(nativeModelString).not.toHaveProperty("config");

  const nativeModelRef = roleThreadParams(
    {
      id: 6,
      method: "thread/start",
      params: { roleSlug: baseRole.slug, model: { id: "gpt-5.4", serviceTier: "priority" } },
    },
    { roleSlug: baseRole.slug, model: { id: "gpt-5.4", serviceTier: "priority" } },
    baseRole,
  );
  expect(nativeModelRef).toMatchObject({ model: { id: "gpt-5.4", serviceTier: "priority" } });
  expect(nativeModelRef).not.toHaveProperty("config");

  // Explicit thinkingOptionId: null clears the Role's incompatible default without dropping roleSlug/model.
  const clearedExternal = roleThreadParams(
    {
      id: 7,
      method: "thread/start",
      params: {
        roleSlug: baseRole.slug,
        model: encodeHarnessPluginRoute({ harnessId: "pi", model: { id: "orchestrator-neon" } }),
        thinkingOptionId: null,
      },
    },
    {
      roleSlug: baseRole.slug,
      model: encodeHarnessPluginRoute({ harnessId: "pi", model: { id: "orchestrator-neon" } }),
      thinkingOptionId: null,
    },
    baseRole,
  );
  expect(clearedExternal).not.toHaveProperty("thinkingOptionId");
  expect(decodeHarnessPluginRoute(clearedExternal.model)).toEqual({
    harnessId: "pi",
    model: { id: "orchestrator-neon" },
  });

  const clearedCodex = roleThreadParams(
    {
      id: 8,
      method: "thread/start",
      params: {
        roleSlug: baseRole.slug,
        model: { id: "o1-mini" },
        thinkingOptionId: null,
      },
    },
    {
      roleSlug: baseRole.slug,
      model: { id: "o1-mini" },
      thinkingOptionId: null,
    },
    { ...baseRole, harnessId: harnessIdSchema.parse("codex"), model: "gpt-5.4" },
  );
  expect(clearedCodex).toMatchObject({ roleSlug: baseRole.slug, model: { id: "o1-mini" } });
  expect(clearedCodex).not.toHaveProperty("thinkingOptionId");
  expect(clearedCodex).not.toHaveProperty("config");
});

it("seeds Roles once the first ready fallback is known without probing the preference twice", async () => {
  const preferred = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
  const fallback = new FakeHarnessAdapter(harnessIdSchema.parse("antigravity"));
  const slow = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
  const release = Promise.withResolvers<void>();
  const inspect = vi.spyOn(preferred, "inspect").mockResolvedValue({
    status: "notInstalled",
    error: { code: "notInstalled", message: "Not installed", retryable: false },
  });
  const original = slow.inspect.bind(slow);
  vi.spyOn(slow, "inspect").mockImplementation(async (input) => {
    await release.promise;
    return original(input);
  });
  const fixture = createFixture({
    externalAdapters: new Map([
      ["pi", preferred],
      ["antigravity", fallback],
      ["claude-code", slow],
    ]),
  });
  try {
    await fixture.ready;
    await fixture.host.handleClientRequest(HARNESS_PREFERENCES_PATCH_METHOD, {
      scope: "external",
      operations: [{ kind: "newThread", lastHarness: "pi" }],
    });
    const result = vi.fn();
    const list = fixture.host.handleClientRequest(ROLES_LIST_METHOD, {}).then(result);
    try {
      await vi.waitFor(() => expect(result).toHaveBeenCalled(), { timeout: 2000 });
      expect(result).toHaveBeenCalledWith(
        expect.objectContaining({
          result: expect.objectContaining({
            roles: expect.arrayContaining([
              expect.objectContaining({ slug: "lead", harnessId: "antigravity" }),
            ]),
          }),
        }),
      );
      expect(inspect).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await list;
    }
  } finally {
    release.resolve();
    await stopFixture(fixture);
  }
});

it("seeds default Roles with the preferred lastHarness when available, falling back to the first ready adapter", async () => {
  const preferredFixture = createFixture();
  try {
    await preferredFixture.ready;
    await preferredFixture.host.handleClientRequest(HARNESS_PREFERENCES_PATCH_METHOD, {
      scope: "external",
      operations: [{ kind: "newThread", lastHarness: "codex" }],
    });
    expect(await preferredFixture.host.handleClientRequest(ROLES_LIST_METHOD, {})).toMatchObject({
      result: {
        roles: expect.arrayContaining([
          expect.objectContaining({ slug: "lead", harnessId: "codex" }),
        ]),
      },
    });
  } finally {
    await stopFixture(preferredFixture);
  }

  const fallbackFixture = createFixture();
  try {
    await fallbackFixture.ready;
    await fallbackFixture.host.handleClientRequest(HARNESS_PREFERENCES_PATCH_METHOD, {
      scope: "external",
      operations: [{ kind: "newThread", lastHarness: "antigravity" }],
    });
    expect(await fallbackFixture.host.handleClientRequest(ROLES_LIST_METHOD, {})).toMatchObject({
      result: {
        roles: expect.arrayContaining([expect.objectContaining({ slug: "lead", harnessId: "pi" })]),
      },
    });
  } finally {
    await stopFixture(fallbackFixture);
  }
});

it("announces thread/started immediately for a Role Thread with deferred native identity while keeping prewarms hidden", async () => {
  const fixture = createFixture();
  const open = fixture.adapter.open.bind(fixture.adapter);
  vi.spyOn(fixture.adapter, "open").mockImplementation(async (openInput) => {
    const result = await open(openInput);
    if (result.ok && openInput.kind === "create") {
      Object.defineProperty(result.value, "initialState", {
        value: { ...result.value.initialState, nativeRef: undefined },
      });
    }
    return result;
  });
  const call = client(fixture);
  try {
    await fixture.ready;
    Object.assign(fixture.adapter, {
      normalizeStoredThinkingOptionId: (id: string) =>
        id === "old-high"
          ? harnessThinkingOptionIdSchema.parse("high")
          : id === "old-off"
            ? harnessThinkingOptionIdSchema.parse("off")
            : undefined,
      normalizeStoredModelRef: (ref: { id: string }) =>
        ref.id === "legacy" ? fixture.adapter.catalog.models[0]?.ref : undefined,
    });
    const created = rolesSaveResultSchema.parse(
      (await call(ROLES_SAVE_METHOD, { ...input, model: "legacy", thinkingOptionId: "old-high" }))
        .result,
    ).role;

    const prewarmReply = await call("thread/start", {
      cwd: "/synthetic",
      model: "codexhost/pi-native",
      codexhostPrewarm: true,
    });
    expect(prewarmReply).not.toHaveProperty("error");
    const prewarmId = hostThreadIdSchema.parse(
      ((prewarmReply.result as JsonObject).thread as JsonObject).id,
    );
    expect(
      fixture.collector.messages.filter(
        (message) =>
          message.method === "thread/started" &&
          ((message.params as JsonObject | undefined)?.thread as JsonObject | undefined)?.id ===
            prewarmId,
      ),
    ).toEqual([]);

    const roleReply = await call("thread/start", {
      roleSlug: created.slug,
      cwd: "/synthetic",
      historyMode: "paginated",
    });
    expect(roleReply).not.toHaveProperty("error");
    const roleThreadId = hostThreadIdSchema.parse(
      ((roleReply.result as JsonObject).thread as JsonObject).id,
    );
    expect(await fixture.mappingStore.getThread(roleThreadId)).toMatchObject({
      state: "creating",
      pendingInjectedText: [expect.stringContaining(input.instructions)],
    });
    const startedNotification = await fixture.collector.waitFor(
      (message) =>
        message.method === "thread/started" &&
        ((message.params as JsonObject | undefined)?.thread as JsonObject | undefined)?.id ===
          roleThreadId,
      500,
    );
    expect(startedNotification).toMatchObject({
      method: "thread/started",
      params: {
        thread: {
          id: roleThreadId,
          roleSnapshot: { ...snapshot, slug: created.slug },
        },
      },
    });
    expect(
      fixture.collector.messages.filter(
        (message) =>
          message.method === "thread/started" &&
          ((message.params as JsonObject | undefined)?.thread as JsonObject | undefined)?.id ===
            prewarmId,
      ),
    ).toEqual([]);
  } finally {
    await stopFixture(fixture);
  }
});

it("re-injects the Role card on the next official Codex turn after compaction and not on uncompacted turns (#3167)", async () => {
  const fixture = createFixture();
  const call = client(fixture);
  try {
    await fixture.ready;
    const initializing = call("initialize", {
      clientInfo: { name: "roles-compact-test", version: "1" },
      capabilities: { experimentalApi: true },
    });
    const init = await readJsonLine(fixture.official.stdin);
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(init),
      result: { userAgent: "official" },
    });
    await initializing;
    expect(await readJsonLine(fixture.official.stdin)).toMatchObject({ method: "initialized" });

    await call(ROLES_SAVE_METHOD, {
      ...input,
      slug: "reviewer",
      harnessId: "codex",
      model: undefined,
      thinkingOptionId: undefined,
    });

    const starting = call("thread/start", {
      cwd: "/synthetic",
      config: { codexhostRoleSlug: "reviewer" },
    });
    const startReq = await readJsonLine(fixture.official.stdin);
    expect(startReq.params).toMatchObject({ developerInstructions: envelope });
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(startReq),
      result: { thread: { id: "codex-compact-role", cwd: "/synthetic" } },
    });
    await starting;

    const sendTurn = async (text: string, turnId: string) => {
      const pending = call("turn/start", {
        threadId: "codex-compact-role",
        input: [{ type: "text", text }],
      });
      const req = await readJsonLine(fixture.official.stdin);
      writeRequest(fixture.official.stdout, {
        id: requiredMessageId(req),
        result: { turn: { id: turnId, status: "inProgress", items: [] } },
      });
      await pending;
      writeRequest(fixture.official.stdout, {
        method: "turn/completed",
        params: {
          threadId: "codex-compact-role",
          turn: { id: turnId, status: "completed", items: [] },
        },
      });
      return req.params as { input: Array<{ type: string; text?: string }> };
    };

    const turn1 = await sendTurn("first message", "t1");
    expect(turn1.input[0]?.text).toBe("first message");

    writeRequest(fixture.official.stdout, {
      method: "thread/compacted",
      params: { threadId: "codex-compact-role" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const turn2 = await sendTurn("after thread/compacted", "t2");
    expect(turn2.input[0]?.text).toBe(`${envelope}\n\nafter thread/compacted`);

    const turn3 = await sendTurn("uncompacted follow-up", "t3");
    expect(turn3.input[0]?.text).toBe("uncompacted follow-up");

    writeRequest(fixture.official.stdout, {
      method: "item/completed",
      params: {
        threadId: "codex-compact-role",
        turnId: "t3",
        item: { id: "cmp-1", type: "contextCompaction" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const turn4 = await sendTurn("after item contextCompaction", "t4");
    expect(turn4.input[0]?.text).toBe(`${envelope}\n\nafter item contextCompaction`);

    // Rejected turn/start (JSON-RPC error) must NOT clear the compaction token.
    writeRequest(fixture.official.stdout, {
      method: "thread/compacted",
      params: { threadId: "codex-compact-role" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const rejectedPending = call("turn/start", {
      threadId: "codex-compact-role",
      input: [{ type: "text", text: "rejected attempt" }],
    });
    const rejectedReq = await readJsonLine(fixture.official.stdin);
    expect((rejectedReq.params as { input: Array<{ text?: string }> }).input[0]?.text).toBe(
      `${envelope}\n\nrejected attempt`,
    );
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(rejectedReq),
      error: { code: -32000, message: "busy" },
    });
    expect(await rejectedPending).toHaveProperty("error");

    const retryAfterError = await sendTurn("retry after error", "t5");
    expect(retryAfterError.input[0]?.text).toBe(`${envelope}\n\nretry after error`);

    // Non-array input cannot receive the Role envelope and must NOT consume the compaction token.
    writeRequest(fixture.official.stdout, {
      method: "thread/compacted",
      params: { threadId: "codex-compact-role" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const nonArrayPending = call("turn/start", {
      threadId: "codex-compact-role",
      input: "invalid-non-array",
    });
    const nonArrayReq = await readJsonLine(fixture.official.stdin);
    expect((nonArrayReq.params as { input: unknown }).input).toBe("invalid-non-array");
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(nonArrayReq),
      result: { turn: { id: "t-non-array", status: "inProgress", items: [] } },
    });
    await nonArrayPending;
    writeRequest(fixture.official.stdout, {
      method: "turn/completed",
      params: {
        threadId: "codex-compact-role",
        turn: { id: "t-non-array", status: "completed", items: [] },
      },
    });

    const afterNonArray = await sendTurn("valid after non-array", "t6");
    expect(afterNonArray.input[0]?.text).toBe(`${envelope}\n\nvalid after non-array`);

    // Role re-injection must read from the already-rewritten frame params (preserving delegation rewrites).
    writeRequest(fixture.official.stdout, {
      method: "thread/compacted",
      params: { threadId: "codex-compact-role" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const delegationTurn = await sendTurn(
      "First ask [@审查官](subagent://codexhost-role/reviewer), then summarize.",
      "t7",
    );
    expect(delegationTurn.input[0]?.text).toContain(envelope);
    expect(delegationTurn.input[0]?.text).toContain("First ask @审查官, then summarize.");
    expect(JSON.stringify(delegationTurn)).toContain("delegate start --role reviewer");
  } finally {
    await stopFixture(fixture);
  }
});

it("re-injects the Role card on the next external Harness turn after compaction and strips it from replay (#3167)", async () => {
  const fixture = createFixture();
  const call = client(fixture);
  try {
    await fixture.ready;
    const saved = rolesSaveResultSchema.parse(
      (
        await call(ROLES_SAVE_METHOD, {
          ...input,
          slug: "ext-reviewer",
          harnessId: "pi",
        })
      ).result,
    ).role;
    const started = await call("thread/start", {
      roleSlug: saved.slug,
      cwd: "/synthetic",
      historyMode: "paginated",
    });
    const threadId = hostThreadIdSchema.parse(
      ((started.result as JsonObject).thread as JsonObject).id,
    );
    const extEnvelope = `<codexhost_role slug="ext-reviewer" name="审查官 &quot;甲&quot;">\n${input.instructions}\n</codexhost_role>`;

    const sendTurn = async (text: string, compact = false) => {
      const reply = await call("turn/start", { threadId, input: [{ type: "text", text }] });
      const turnId = String(((reply.result as JsonObject).turn as JsonObject).id);
      const session = fixture.adapter.sessions[0]!;
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      if (compact) {
        const itemId = session.startContextCompaction();
        session.completeItem(itemId, { status: "succeeded" });
      }
      session.appendText("answer");
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
    };

    await sendTurn("first", true);
    await sendTurn("second after compact", false);
    await sendTurn("third uncompacted", false);

    const native = await fixture.adapter.sessions[0]!.readSnapshot();
    if (!native.ok) throw new Error(native.error.message);
    expect(native.value.turns.map(({ input }) => input[0]?.text)).toEqual([
      `${extEnvelope}\n\nfirst`,
      `${extEnvelope}\n\nsecond after compact`,
      "third uncompacted",
    ]);

    const history = await call("thread/turns/list", { threadId, limit: 20, itemsView: "full" });
    expect(history.result).toMatchObject({
      data: expect.arrayContaining([
        expect.objectContaining({
          items: expect.arrayContaining([
            expect.objectContaining({
              type: "userMessage",
              content: [{ type: "text", text: "second after compact", text_elements: [] }],
            }),
          ]),
        }),
      ]),
    });
    const record = await fixture.mappingStore.getThread(threadId);
    expect(record?.injectedTurnPrefixes?.length).toBeGreaterThanOrEqual(2);
  } finally {
    await stopFixture(fixture);
  }
});
