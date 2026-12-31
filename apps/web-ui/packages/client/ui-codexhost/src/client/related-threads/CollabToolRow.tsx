import { useMemo, type ReactNode } from "react";
import type { RelatedThreadTarget } from "@codexhost/shared-contracts";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { RELATED_THREADS_LOCALE_NS } from "./related-threads-locales.ts";
import type { RelatedThreadsStore } from "./related-threads-store.ts";
import { SubagentActivityDisclosure } from "./SubagentGroupRow.tsx";
import {
  isEmptySubagentWait,
  parseCollabPayload,
  type ToolBlockLike,
} from "./subagent-group-model.ts";

export interface CollabToolRowInjected {
  readonly store: RelatedThreadsStore;
  readonly openRelatedAside: (target: RelatedThreadTarget) => void;
  readonly getLocale: () => string;
}

export type CollabToolRowProps = {
  readonly block: ToolBlockLike;
} & PropsRuntime<"tool.call.toolview"> &
  CollabToolRowInjected &
  PropsLocale<typeof RELATED_THREADS_LOCALE_NS>;

/**
 * Fallback renderer for any standalone `subagent_collab` tool call rendered outside a
 * per-Turn `subagentGroup` (for example nested subcalls). Uses the exact same borderless
 * Codex Desktop activity disclosure row.
 */
export function CollabToolRow({
  sessionId,
  block,
  store,
  openRelatedAside,
  getLocale,
  useDisclosure,
  t,
}: CollabToolRowProps): ReactNode {
  const { expanded: open, setExpanded: setOpen } = useDisclosure();
  const collab = useMemo(() => parseCollabPayload(block), [block]);
  const collabs = useMemo(() => (collab && !isEmptySubagentWait(collab) ? [collab] : []), [collab]);

  if (collabs.length === 0) return null;

  return (
    <SubagentActivityDisclosure
      sessionId={sessionId}
      collabs={collabs}
      open={open}
      setOpen={setOpen}
      store={store}
      openRelatedAside={openRelatedAside}
      locale={getLocale()}
      t={t}
    />
  );
}
