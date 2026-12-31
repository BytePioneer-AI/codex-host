import { externalImportHistoryItems } from "./ch-external-import-history.ts";
import { conversationItems } from "./ch-file-operations.ts";
import { isAutoResumeMessage, isNativeResumeMessage } from "./ch-resume.ts";
import { isFinishedTurnStatus, type ChItem, type ChTurn } from "./ch-thread-types.ts";
import { nativeBrowserCommentary } from "./native-browser-commentary.ts";
import { nativeHeartbeatText } from "./native-heartbeat.ts";
import { nativeRealtimeInput } from "./codex-realtime-voice/native-realtime-input.ts";

export const REALTIME_HANDOFF = Symbol("realtime handoff");
type DisplayItem = ChItem & { [REALTIME_HANDOFF]?: true };

export function displayItems(turn: ChTurn, harnessId: string): DisplayItem[] {
  const items = conversationItems(turn).filter((item) => !isAutoResumeMessage(item));
  if (harnessId !== "codex") return items;
  const visible = externalImportHistoryItems(turn, items).flatMap((item) => {
    if (isNativeResumeMessage(item) || isAutoResumeMessage(item)) return [];
    const speech = nativeRealtimeInput(item);
    if (speech.kind === "internal") return [];
    return [
      speech.kind === "ordinary"
        ? item
        : { ...item, [REALTIME_HANDOFF]: true, content: [{ type: "text", text: speech.text }] },
    ];
  });
  return visible.map((item, index) => {
    if (item.type !== "agentMessage") return item;
    const original = String(item.codexhostNativeText ?? item.text ?? "");
    let text: string;
    if (item.phase === "commentary") {
      // Native messages can lack a status. A following item also closes the commentary.
      const settled =
        isFinishedTurnStatus(turn.status) ||
        index < visible.length - 1 ||
        (typeof item.status === "string" && isFinishedTurnStatus(item.status));
      text = nativeBrowserCommentary(original, settled);
    } else if (item.phase == null || item.phase === "final_answer") {
      text = nativeHeartbeatText(original, isFinishedTurnStatus(turn.status));
    } else return item;
    return text === original ? item : { ...item, text, codexhostNativeText: text };
  });
}
