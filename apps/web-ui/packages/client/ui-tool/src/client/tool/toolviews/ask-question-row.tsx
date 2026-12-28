import type { ReactNode } from "react";
import { IconQuestionOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-agent/types";
import type { PropsLocale, PropsRenderSlots } from "@deepseek-ai/dsh-client-ui-slots";
// Merges the userQuestions key into SessionProjectionMap for useProjection.
import type {} from "@deepseek-ai/dsh-user-questions/types";
import type { ToolCallViewProps } from "../../contract/slots.ts";
import { deriveAskQuestionPresentation } from "../models/ask-question-card-model.ts";
import { toolRowModel } from "../models/tool-call-model.ts";
import { AskQuestionCard } from "../components/AskQuestionCard.tsx";
import { ToolRow } from "../components/ToolRow.tsx";
import { CONVERSATION_NS as NS } from "../../locale.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type AskQuestionRowProps = ToolCallViewProps &
  PropsRenderSlots<"tool.call.ask-question"> &
  PropsLocale<"conversation">;

/** Renders an active, answered, cancelled, interrupted, or closed question set directly inline. */
export function AskQuestionRow({
  callId,
  toolName,
  block,
  inspect,
  useDisclosure,
  useProjection,
  renderSlot,
  t,
}: AskQuestionRowProps) {
  const model = toolRowModel(toolName, block);
  const answerable = useProjection(
    "userQuestions",
    (view) => view?.active.some((row) => row.callId === callId) ?? false,
  );
  const settled = useProjection("userQuestions", (view) =>
    view?.settled.find((row) => row.callId === callId),
  );
  const queuedReply = useProjection("inbox", (view) => {
    const matches = (message: unknown): boolean => {
      const source = isRecord(message) ? message.source : undefined;
      return isRecord(source) && source.kind === "user-question-reply" && source.callId === callId;
    };
    return view?.["next-step"].find(matches) ?? view?.["next-turn"].find(matches);
  });

  const presentation = deriveAskQuestionPresentation({
    callId,
    toolName,
    block,
    answerable,
    settled,
    queuedReply,
    t,
  });

  const staticView: ReactNode =
    presentation.card !== null ? (
      <AskQuestionCard
        card={presentation.card}
        inspect={inspect}
        inspectLabel={inspect === undefined ? undefined : t("row.inspect")}
      />
    ) : (
      <ToolRow
        useDisclosure={useDisclosure}
        t={t}
        variant={model.variant}
        toolName={toolName}
        icon={<IconQuestionOutlineRegular />}
        title={t(model.titleKey)}
        summary={presentation.summary}
        bodyRaw={model.bodyRaw}
        output={model.output}
        state={presentation.state}
        inspect={inspect}
      />
    );

  if (presentation.interactive) {
    return renderSlot(
      "tool.call.ask-question",
      { callId, fallback: staticView, inspect },
      { fallback: staticView },
    );
  }

  return staticView;
}

/** Registers the ask-user-question conversation row and its inline interactive child slot. */
export const askQuestionToolview = {
  name: "ask-question-toolview",
  inject: ["slots"],
  apply(ctx: Context): void {
    ctx.slots.inject("tool.call.toolview", () =>
      ctx.slots.register(
        {
          name: "tool.call.toolview",
          key: "ask_user_question",
          locale: NS,
          children: { "tool.call.ask-question": { kind: "single", scope: "session" } },
        },
        AskQuestionRow,
      ),
    );
  },
};
