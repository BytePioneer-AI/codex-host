import type { ChItem } from "./ch-thread-types.ts";

// Codex versions that flatten a handoff into UserMessage use this exact
// envelope. Ordinary Web submissions have a clientId even when they quote it.
const ENVELOPE =
  /^<realtime_delegation>\n(?:  <source>([a-z_]+)<\/source>\n)?  <input>([^<>]*)<\/input>\n(?:  <transcript_delta>([^<>]*)<\/transcript_delta>\n)?<\/realtime_delegation>$/u;

function decodeText(text: string): string {
  return text.replace(/&(amp|lt|gt);/gu, (entity) => {
    if (entity === "&lt;") return "<";
    if (entity === "&gt;") return ">";
    return "&";
  });
}

/** Undefined is an ordinary item. Null is an internal handoff without a displayable utterance. */
export function nativeRealtimeInput(item: ChItem): string | null | undefined {
  if (
    item.type !== "userMessage" ||
    item.clientId != null ||
    !Array.isArray(item.content) ||
    item.content.length !== 1
  )
    return undefined;
  const part = item.content[0];
  if (
    part?.type !== "text" ||
    typeof part.text !== "string" ||
    (Array.isArray(part.text_elements) && part.text_elements.length > 0)
  )
    return undefined;
  const envelope = ENVELOPE.exec(part.text);
  if (!envelope) return undefined;
  const [, source, input, transcript] = envelope;
  if (source || !input?.trim()) return null;
  const text = decodeText(input).trim();
  if (transcript !== undefined) {
    // When the speaker input is missing, Codex can put the entire context in
    // <input>. Only a complete user row can corroborate the delegated speech.
    const rows = decodeText(transcript).split(/(?:^|\n)(?=(?:user|assistant): )/u);
    if (!rows.some((row) => row.startsWith("user: ") && row.slice(6).trim() === text)) return null;
  }
  return text;
}
