/** Root/subcall Tool composition with one keyed atomic dispatch path. */
import { webToolOutputPreviews } from "@codexhost/shared-contracts/constants";
import { LazyToolOutput } from "./components/LazyToolOutput.tsx";
import { memo, useMemo, type ReactNode } from "react";
import {
  RowRunningFocusProvider,
  SUPPRESSED_ROW_RUNNING_FOCUS,
  useRowRunningFocus,
  type RowRunningFocusValue,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ToolCallBlock } from "@deepseek-ai/dsh-client-ui-chat/client";
import type { ToolCallOwnerProps, ToolCallPhaseProps, ToolTreeProps } from "../contract/slots.ts";
import { toolRowModel } from "./models/tool-call-model.ts";
import { GenericToolCard } from "./toolviews/GenericToolCard.tsx";
import css from "./ToolCallTree.module.css";

function toolCallPhase(block: ToolCallBlock): ToolCallPhaseProps {
  if ("kind" in block) return { phase: "result", block };
  return block.phase === "preparing" ? { phase: "preparing", block } : { phase: "start", block };
}

/** Resolve a Tool call's wire name from its current stage. */
function callName(call: ToolCallPhaseProps): string {
  return call.phase === "result" ? (call.block.call?.name ?? "") : call.block.name;
}

/** One atomic call dispatched through the Tool-owned keyed slot. */
const ToolCall = memo(function ToolCall({
  renderSlot,
  callId,
  toolName,
  call,
  readToolOutput,
  openFile,
  cwd,
  home,
  inspectCall,
  loadImage,
  useDisclosure,
  t,
  children,
}: Pick<
  ToolTreeProps,
  | "renderSlot"
  | "openFile"
  | "cwd"
  | "inspectCall"
  | "loadImage"
  | "useDisclosure"
  | "t"
  | "readToolOutput"
> & {
  callId: string;
  toolName: string;
  call: ToolCallPhaseProps;
  home?: string | undefined;
  children?: ReactNode;
}) {
  const inheritedFocus = useRowRunningFocus();
  const callFocus = useMemo<RowRunningFocusValue | null>(() => {
    if (inheritedFocus === null || inheritedFocus.focusCallId === undefined) {
      return null;
    }
    if (inheritedFocus.focusCallId === callId) {
      return {
        shimmer: inheritedFocus.shimmer,
        ...(inheritedFocus.trailingMeta === undefined
          ? {}
          : { trailingMeta: inheritedFocus.trailingMeta }),
      };
    }
    return SUPPRESSED_ROW_RUNNING_FOCUS;
  }, [callId, inheritedFocus]);

  const owner: ToolCallOwnerProps = useMemo(
    () => ({
      callId,
      toolName,
      ...call,
      openFile,
      cwd,
      home,
      loadImage,
      useDisclosure,
      inspect:
        inspectCall === undefined
          ? undefined
          : () => {
              inspectCall(callId);
            },
    }),
    [callId, toolName, call, openFile, cwd, home, loadImage, inspectCall, useDisclosure],
  );
  const autoReviewDenied = useMemo(
    () => call.phase === "result" && toolRowModel(toolName, call.block).autoReviewDenial !== null,
    [toolName, call],
  );
  const previews = call.phase === "result" ? webToolOutputPreviews(call.block.meta) : [];
  const render = (value: ToolCallOwnerProps) =>
    autoReviewDenied ? (
      <GenericToolCard {...value} t={t} />
    ) : (
      renderSlot("tool.call.toolview", value, {
        entryKey: toolName,
        fallback: <GenericToolCard {...value} t={t} />,
      })
    );
  const renderedCall =
    call.phase === "result" && previews.length > 0 ? (
      <LazyToolOutput
        key={JSON.stringify(previews)}
        block={call.block}
        previews={previews}
        read={readToolOutput}
        useDisclosure={useDisclosure}
        t={t}
      >
        {(block, copyOutput, useDisclosure) =>
          render({ ...owner, phase: "result", block, copyOutput, useDisclosure })
        }
      </LazyToolOutput>
    ) : (
      render(owner)
    );

  return (
    <div className={css.callRow} data-chat-anchor-key={`call:${callId}`} data-chat-call-id={callId}>
      {callFocus === null ? (
        renderedCall
      ) : (
        <RowRunningFocusProvider value={callFocus}>{renderedCall}</RowRunningFocusProvider>
      )}
      {children}
    </div>
  );
});

const ToolCallBranch = memo(function ToolCallBranch({
  renderSlot,
  block,
  readToolOutput,
  cwd,
  home,
  openFile,
  inspectCall,
  loadImage,
  useDisclosure,
  t,
}: Pick<
  ToolTreeProps,
  | "renderSlot"
  | "cwd"
  | "openFile"
  | "inspectCall"
  | "loadImage"
  | "useDisclosure"
  | "t"
  | "readToolOutput"
> & {
  block: ToolCallBlock;
  home?: string | undefined;
}) {
  const call = useMemo(() => toolCallPhase(block), [block]);
  return (
    <ToolCall
      renderSlot={renderSlot}
      callId={call.block.callId}
      toolName={callName(call)}
      call={call}
      readToolOutput={readToolOutput}
      openFile={openFile}
      cwd={cwd}
      home={home}
      inspectCall={inspectCall}
      useDisclosure={useDisclosure}
      loadImage={loadImage}
      t={t}
    >
      {call.phase !== "preparing" && call.block.subCalls.length > 0 ? (
        <div className={css.subCalls} data-subcalls>
          {call.block.subCalls.map((child) => (
            <ToolCallBranch
              key={child.callId}
              renderSlot={renderSlot}
              block={child}
              readToolOutput={readToolOutput}
              cwd={cwd}
              home={home}
              openFile={openFile}
              inspectCall={inspectCall}
              useDisclosure={useDisclosure}
              loadImage={loadImage}
              t={t}
            />
          ))}
        </div>
      ) : null}
    </ToolCall>
  );
});

/**
 * Render one root Tool call and its recursive children through the same
 * atomic keyed dispatch.
 * @param props - whole-Tool owner data and the Tool-owned child-slot share.
 * @returns the Tool call tree.
 */
export function ToolCallTree({
  renderSlot,
  node,
  readToolOutput,
  cwd,
  openFile,
  inspectCall,
  loadImage,
  useDisclosure,
  useHostInfo,
  t,
}: ToolTreeProps) {
  const home = useHostInfo((info) => info.home);
  return (
    <ToolCallBranch
      renderSlot={renderSlot}
      block={node.data.root}
      readToolOutput={readToolOutput}
      cwd={cwd}
      home={home}
      openFile={openFile}
      inspectCall={inspectCall}
      useDisclosure={useDisclosure}
      loadImage={loadImage}
      t={t}
    />
  );
}
