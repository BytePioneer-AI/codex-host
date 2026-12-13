import type { ReactElement } from "react";
import type { WebHandoffState } from "@codexhost/shared-contracts";
import type { RenderEntry } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatNodeStore } from "../contract/snapshot.ts";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import { HandoffDivider } from "./HandoffDivider.tsx";
import divider from "./HandoffDivider.module.css";

export function insertHandbackMarkers(
  rows: ReactElement[],
  entries: readonly RenderEntry[],
  nodes: ChatNodeStore,
  handback: { state: WebHandoffState; openSession: (id: string) => void },
  t: ChatViewSlotProps["t"],
): void {
  const { received, sent } = handback.state;
  const markers = [];
  if (received)
    markers.push({
      time: received.createdAtMs,
      element: (
        <HandoffDivider
          key={`return-${received.createdAtMs}`}
          handoff={received}
          onOpenSource={handback.openSession}
          t={t}
        />
      ),
    });
  if (sent)
    markers.push({
      time: sent.createdAtMs,
      element: (
        <div key={`sent-${sent.createdAtMs}`} className={divider.dividerBar} data-handback-sent="">
          <span className={divider.line} aria-hidden="true" />
          <button
            type="button"
            className={divider.trigger}
            onClick={() => handback.openSession(sent.threadId)}
          >
            {t("handback.sent", { title: sent.title })}
          </button>
          <span className={divider.line} aria-hidden="true" />
        </div>
      ),
    });
  for (const marker of markers.sort((a, b) => b.time - a.time)) {
    const at = entries.findIndex((entry) => {
      if (entry.kind !== "node") return false;
      const location = nodes.get(entry.key)?.location;
      return (
        (location?.kind === "turn" || location?.kind === "step") &&
        (location.turn.start?.time ?? 0) > marker.time
      );
    });
    rows.splice(at < 0 ? entries.length : at, 0, marker.element);
  }
}
