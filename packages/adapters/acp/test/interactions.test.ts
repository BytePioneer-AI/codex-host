import type { CreateElicitationRequest, RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { AcpInteractions, AcpProcess, type AcpInteractionsOptions } from "@codexhost/adapter-acp";
import { createInMemoryAcpStreamPair, FakeAcpAgent } from "@codexhost/adapter-acp/testing";
import type {
  HarnessOutput,
  HostInteraction,
  HostInteractionResponse,
} from "@codexhost/harness-adapter";
import { hostInteractionIdSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";
import { expect, test } from "vitest";

const context = { turnId: hostTurnIdSchema.parse("native-turn") };
const permission: RequestPermissionRequest = {
  sessionId: "session",
  toolCall: { toolCallId: "tool", title: "Edit files" },
  options: [
    { optionId: "allow", kind: "allow_once", name: "Allow once" },
    { optionId: "deny", kind: "reject_always", name: "Always deny" },
  ],
};
const elicitation: CreateElicitationRequest = {
  sessionId: "session",
  mode: "form",
  message: "Configure",
  requestedSchema: {
    type: "object",
    required: ["name", "projects", "enabled", "count"],
    properties: {
      name: { type: "string", title: "Name" },
      projects: {
        type: "array",
        items: {
          anyOf: [
            { const: "lib", title: "Library" },
            { const: "app", title: "Application" },
          ],
        },
      },
      enabled: { type: "boolean" },
      count: { type: "integer", minimum: 1 },
      optional: { type: "string" },
    },
  },
};

function setup(interceptPermission?: AcpInteractionsOptions["interceptPermission"]) {
  const cards: HostInteraction[] = [];
  const events: HarnessOutput[] = [];
  let nextCard = Promise.withResolvers<HostInteraction>();
  const interactions = new AcpInteractions({
    ...(interceptPermission ? { interceptPermission } : {}),
    emit: (output) => {
      if (output.kind === "interaction") {
        cards.push(output.interaction);
        nextCard.resolve(output.interaction);
        nextCard = Promise.withResolvers<HostInteraction>();
      } else events.push(output);
    },
  });
  return {
    interactions,
    cards,
    events,
    nextCard: () => nextCard.promise,
    respond: (card: HostInteraction, response: HostInteractionResponse) =>
      interactions.respond({
        type: "interaction.respond",
        interactionId: card.interactionId,
        response,
      }),
  };
}

test.each(["allow", "deny"])(
  "validates the approval and returns the native %s option",
  async (actionId) => {
    const { interactions, nextCard, respond, events } = setup();
    const pair = createInMemoryAcpStreamPair();
    const agent = new FakeAcpAgent(pair.agent);
    const acp = AcpProcess.fromStreams(pair.client, {
      clientHandlers: {
        requestPermission: (request) => interactions.requestPermission(request, context),
      },
    });
    try {
      const cardReady = nextCard();
      const result = agent.requestPermission(permission);
      const card = await cardReady;
      expect(card).toMatchObject({
        type: "approval",
        title: "Edit files",
        actions: [
          { id: "allow", effect: "allowOnce" },
          { id: "deny", effect: "deny" },
        ],
      });
      expect(respond(card, { type: "approval", actionId: "invented" })).toMatchObject({
        ok: false,
        error: { code: "invalidRequest" },
      });
      expect(respond(card, { type: "approval", actionId })).toEqual({
        ok: true,
        value: { accepted: true },
      });
      await expect(result).resolves.toEqual({
        outcome: { outcome: "selected", optionId: actionId },
      });
      expect(respond(card, { type: "approval", actionId })).toMatchObject({
        ok: false,
        error: { code: "invalidState" },
      });
      expect(events).toMatchObject([
        { kind: "event", event: { type: "interaction.closed", reason: "responded" } },
      ]);
    } finally {
      interactions.cancelAll();
      await acp.close();
    }
  },
);

test("validates a standard form, preserves native field types, and handles cancellation", async () => {
  const { interactions, nextCard, respond } = setup();
  const pair = createInMemoryAcpStreamPair();
  const agent = new FakeAcpAgent(pair.agent);
  const acp = AcpProcess.fromStreams(pair.client, {
    clientHandlers: {
      createElicitation: (request) => interactions.requestElicitation(request, context),
    },
  });
  try {
    const ready = nextCard();
    const work = agent.createElicitation(elicitation);
    const card = await ready;
    expect(card).toMatchObject({
      type: "question",
      questions: [
        { id: "name", type: "text", optional: false },
        { id: "projects", type: "choice", multiple: true },
        { id: "enabled", type: "choice", multiple: false },
        { id: "count", type: "text" },
        { id: "optional", optional: true },
      ],
    });
    const answers = { name: ["Ada"], projects: ["lib", "app"], enabled: ["false"], count: ["2"] };
    for (const invalid of [
      { ...answers, projects: ["unknown"] },
      { ...answers, count: ["1.5"] },
    ]) {
      expect(respond(card, { type: "question", answers: invalid })).toMatchObject({
        ok: false,
        error: { code: "invalidRequest" },
      });
    }
    expect(respond(card, { type: "question", answers })).toMatchObject({ ok: true });
    await expect(work).resolves.toEqual({
      action: "accept",
      content: { name: "Ada", projects: ["lib", "app"], enabled: false, count: 2 },
    });

    const readyCancel = nextCard();
    const cancellation = agent.createElicitation(elicitation);
    expect(
      respond(await readyCancel, { type: "question", answers: {}, cancelled: true }),
    ).toMatchObject({ ok: true });
    await expect(cancellation).resolves.toEqual({ action: "cancel" });
  } finally {
    interactions.cancelAll();
    await acp.close();
  }
});

test("reprojects permission as a question and cancels all outstanding card types", async () => {
  const interaction = {
    type: "question" as const,
    interactionId: hostInteractionIdSchema.parse("confirm-plan"),
    turnId: context.turnId,
    questions: [
      {
        type: "text" as const,
        id: "decision",
        prompt: "Type approve",
        multiline: false,
        secret: false,
        optional: false,
      },
    ],
  };
  const { interactions, cards, respond, events } = setup((request) =>
    request.toolCall.toolCallId === "plan"
      ? {
          interaction,
          parseResponse: (response) => ({
            outcome: {
              outcome: "selected",
              optionId:
                response.type === "question" && response.answers.decision?.[0] === "approve"
                  ? "allow"
                  : "deny",
            },
          }),
        }
      : undefined,
  );
  const planRequest = { ...permission, toolCall: { toolCallId: "plan" } };
  const plan = interactions.requestPermission(planRequest, context);
  expect(cards).toEqual([interaction]);
  expect(respond(interaction, { type: "approval", actionId: "allow" })).toMatchObject({
    ok: false,
  });
  expect(
    respond(interaction, { type: "question", answers: { decision: ["approve"] } }),
  ).toMatchObject({ ok: true });
  await expect(plan).resolves.toEqual({ outcome: { outcome: "selected", optionId: "allow" } });

  const pending = [
    interactions.requestPermission(planRequest, context),
    interactions.requestPermission(permission, context),
    interactions.requestElicitation(elicitation, context),
  ];
  interactions.cancelAll();
  await expect(Promise.all(pending)).resolves.toEqual([
    { outcome: { outcome: "cancelled" } },
    { outcome: { outcome: "cancelled" } },
    { action: "cancel" },
  ]);
  expect(events.slice(1)).toEqual(
    cards.slice(1).map((card) => ({
      kind: "event",
      event: {
        type: "interaction.closed",
        turnId: context.turnId,
        interactionId: card.interactionId,
        reason: "cancelled",
      },
    })),
  );
});

test("falls back for non-unicode form patterns and cancels forms with invalid patterns", async () => {
  const { interactions, cards, nextCard, respond } = setup();
  const nonUnicodeRequest: CreateElicitationRequest = {
    sessionId: "session",
    mode: "form",
    message: "Branch name",
    requestedSchema: {
      type: "object",
      required: ["branch"],
      properties: {
        branch: { type: "string", pattern: "^[a-z\\-]+$" },
      },
    },
  };
  const ready = nextCard();
  const pending = interactions.requestElicitation(nonUnicodeRequest, context);
  const card = await ready;
  expect(respond(card, { type: "question", answers: { branch: ["BAD_NAME"] } })).toMatchObject({
    ok: false,
    error: { code: "invalidRequest" },
  });
  expect(respond(card, { type: "question", answers: { branch: ["feature-ok"] } })).toMatchObject({
    ok: true,
  });
  await expect(pending).resolves.toEqual({
    action: "accept",
    content: { branch: "feature-ok" },
  });

  const invalidPatternRequest: CreateElicitationRequest = {
    sessionId: "session",
    mode: "form",
    message: "Broken pattern",
    requestedSchema: {
      type: "object",
      required: ["value"],
      properties: {
        value: { type: "string", pattern: "[unclosed" },
      },
    },
  };
  const cardCountBefore = cards.length;
  await expect(interactions.requestElicitation(invalidPatternRequest, context)).resolves.toEqual({
    action: "cancel",
  });
  expect(cards).toHaveLength(cardCountBefore);
});
