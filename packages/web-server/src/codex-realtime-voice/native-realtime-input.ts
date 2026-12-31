import type { ChItem } from "../ch-thread-types.ts";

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

// A list preview carries no clientId, may have its whitespace folded, and may be cut short.
const PREVIEW =
  /^<realtime_delegation>\s+(?:<source>([a-z_]+)<\/source>\s+)?<input>([^<>]*)<\/input>(?:\s+<transcript_delta>([^<>]*))?/u;

/** Replace a voice handoff preview with the speech it carries, or "" when it has none. */
export function realtimePreviewText(preview: string): string {
  const envelope = PREVIEW.exec(preview);
  if (!envelope) return preview;
  const [, source, input = "", transcript = ""] = envelope;
  const text = decodeText(input).trim();
  const speech = decodeText(transcript);
  if (text && !source && (!speech || speech.includes(`user: ${text}`))) return text;
  return /^user: (.+)$/mu.exec(speech)?.[1]?.trim() ?? "";
}

type RealtimeInput =
  { kind: "ordinary" } | { kind: "internal" } | { kind: "transcript"; text: string };
const ordinary = { kind: "ordinary" } as const;
const internal = { kind: "internal" } as const;

export function nativeRealtimeInput(item: ChItem): RealtimeInput {
  if (
    item.type !== "userMessage" ||
    item.clientId != null ||
    !Array.isArray(item.content) ||
    item.content.length !== 1
  )
    return ordinary;
  const part = item.content[0];
  if (
    part?.type !== "text" ||
    typeof part.text !== "string" ||
    (Array.isArray(part.text_elements) && part.text_elements.length > 0)
  )
    return ordinary;
  const envelope = ENVELOPE.exec(part.text);
  if (!envelope) return ordinary;
  const [, source, input, transcript] = envelope;
  if (source || !input?.trim()) return internal;
  const text = decodeText(input).trim();
  if (transcript !== undefined) {
    // When the speaker input is missing, Codex can put the entire context in
    // <input>. Only a complete user row can corroborate the delegated speech.
    const rows = decodeText(transcript).split(/(?:^|\n)(?=(?:user|assistant): )/u);
    if (!rows.some((row) => row.startsWith("user: ") && row.slice(6).trim() === text))
      return internal;
  }
  return { kind: "transcript", text };
}
