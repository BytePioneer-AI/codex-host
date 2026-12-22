import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { HubCall } from "../src/desktop-hub.js";
import { answerQuestion, readQuestion } from "../src/native-questions.js";

const cascadeId = randomUUID();
const trajectoryId = randomUUID();
const stepIndex = 9;

function fixture() {
  const options = [
    { id: "1", text: "Blue" },
    { id: "2", text: "Green" },
  ];
  const questions = [
    { question: "Color?", options },
    { question: "Also include?", options, isMultiSelect: true },
    { question: "Notes?" },
    { question: "Details?" },
  ];
  const step = {
    type: "CORTEX_STEP_TYPE_GENERIC",
    status: "CORTEX_STEP_STATUS_WAITING",
    metadata: {
      toolCall: { name: "ask_question" },
      sourceTrajectoryStepInfo: { cascadeId, trajectoryId, stepIndex },
    },
    requestedInteraction: { askQuestion: { questions } },
  };
  const summary = {
    trajectoryId,
    status: "CASCADE_RUN_STATUS_RUNNING",
    lastUserInputStepIndex: 7,
    stepCount: 10,
    trajectoryMetadata: { rootConversationId: cascadeId },
    waitingSteps: [{ stepIndex, step }],
  };
  const sent: unknown[] = [];
  const hub: HubCall = async (method, body) => {
    if (method === "GetAllCascadeTrajectories")
      return { trajectorySummaries: { [cascadeId]: summary } };
    if (method !== "HandleCascadeUserInteraction") throw new Error("Unexpected Hub request");
    sent.push(body);
    return {};
  };
  return { summary, step, questions, options, sent, hub };
}

it("answers a native form in order with Desktop option IDs, write-ins and skips", async () => {
  const { questions, hub, sent } = fixture();
  const form = await readQuestion(hub, cascadeId, 7);
  expect(form?.questions).toMatchObject([
    {
      id: "q1",
      type: "choice",
      multiple: false,
      allowOther: true,
      options: [
        { value: "Blue", label: "Blue" },
        { value: "Green", label: "Green" },
      ],
    },
    { id: "q2", type: "choice", multiple: true },
    { id: "q3", type: "text", prompt: "Notes?", secret: false },
    { id: "q4", type: "text", optional: true },
  ]);
  await answerQuestion(
    hub,
    cascadeId,
    7,
    form!,
    {
      type: "question",
      answers: { q3: ["Extra"], q1: ["1"], q2: ["Green", "Blue", "Gold"] },
    },
    () => false,
  );
  expect(sent).toEqual([
    {
      cascadeId,
      interaction: {
        trajectoryId,
        stepIndex,
        askQuestion: {
          cancelled: false,
          responses: [
            { ...questions[0], selectedOptionIds: [], writeInResponse: "1", skipped: false },
            {
              ...questions[1],
              selectedOptionIds: ["2", "1"],
              writeInResponse: "Gold",
              skipped: false,
            },
            { ...questions[2], selectedOptionIds: [], writeInResponse: "Extra", skipped: false },
            { ...questions[3], selectedOptionIds: [], writeInResponse: "", skipped: true },
          ],
        },
      },
    },
  ]);
});

it("cancels a default_api:ask_question interaction without answering it", async () => {
  const { hub, sent, step } = fixture();
  step.metadata.toolCall.name = "default_api:ask_question";
  const form = await readQuestion(hub, cascadeId, 7);
  expect(form?.questions).toHaveLength(4);
  await answerQuestion(
    hub,
    cascadeId,
    7,
    form!,
    { type: "question", answers: {}, cancelled: true },
    () => false,
  );
  expect(sent).toEqual([
    {
      cascadeId,
      interaction: { trajectoryId, stepIndex, askQuestion: { responses: [], cancelled: true } },
    },
  ]);
});

it.each([
  [
    "changed option ID",
    ({ options }) => {
      options[0]!.id = "3";
    },
  ],
  [
    "ambiguous choices",
    ({ options }) => {
      options[0]!.text = "Green";
    },
  ],
  [
    "another tool",
    ({ step }) => {
      step.metadata.toolCall.name = "run_command";
    },
  ],
  [
    "child step",
    ({ step }) => {
      step.metadata.sourceTrajectoryStepInfo.cascadeId = randomUUID();
    },
  ],
  [
    "later input",
    ({ summary }) => {
      summary.lastUserInputStepIndex = 8;
    },
  ],
  [
    "completed step",
    ({ step }) => {
      step.status = "CORTEX_STEP_STATUS_DONE";
    },
  ],
  [
    "replaced step",
    ({ summary, step }) => {
      summary.waitingSteps[0]!.stepIndex = step.metadata.sourceTrajectoryStepInfo.stepIndex = 8;
    },
  ],
  [
    "replaced trajectory",
    ({ summary, step }) => {
      summary.trajectoryId = step.metadata.sourceTrajectoryStepInfo.trajectoryId = randomUUID();
    },
  ],
] as [string, (value: ReturnType<typeof fixture>) => void][])(
  "rejects a stale answer after a %s",
  async (_, change) => {
    const value = fixture();
    const form = await readQuestion(value.hub, cascadeId, 7);
    expect(form).toBeDefined();
    change(value);
    await expect(
      answerQuestion(
        value.hub,
        cascadeId,
        7,
        form!,
        {
          type: "question",
          answers: { q1: ["Blue"] },
        },
        () => false,
      ),
    ).rejects.toMatchObject({ code: "invalidState" });
    expect(value.sent).toEqual([]);
  },
);

it("rejects invalid answers and closes the dispatch window when disconnected", async () => {
  const { hub, sent } = fixture();
  const form = await readQuestion(hub, cascadeId, 7);
  for (const answers of [{ q9: ["Unknown"] }, { q1: ["Blue", "Green"] }, { q2: ["Blue", "Blue"] }])
    await expect(
      answerQuestion(
        hub,
        cascadeId,
        7,
        form!,
        {
          type: "question",
          answers,
        },
        () => false,
      ),
    ).rejects.toMatchObject({ code: "invalidRequest" });
  await expect(
    answerQuestion(
      hub,
      cascadeId,
      7,
      form!,
      {
        type: "question",
        answers: { q1: ["Blue"] },
      },
      () => true,
    ),
  ).rejects.toMatchObject({ code: "invalidState" });
  expect(sent).toEqual([]);
});
