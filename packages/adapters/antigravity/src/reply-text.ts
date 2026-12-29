import { maskGroupMentionCode } from "@codexhost/shared-contracts";

const contextHeaders = [
  "CHARACTER_LIMIT_HINT\nuser\n<USER_REQUEST>\n",
  "CHARACTER_LIMIT_HINT\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.",
].flatMap((header) => [header, header.replaceAll("\n", "\r\n")]);

/** ACP can echo native context after an answer. Keep the raw text for SQLite reply matching. */
export class AntigravityReplyText {
  raw = "";
  #pending = "";
  #hidden = false;

  append(delta: string): string {
    this.raw += delta;
    if (this.#hidden) return "";
    const chunk = this.#pending + delta;
    this.#pending = "";
    const atStart = chunk.length === this.raw.length;
    if (!atStart && !chunk.includes("\n") && !chunk.endsWith("\r")) return chunk;
    // A virtual newline lets the first line use the same header and split-prefix checks.
    const probe = atStart ? "\n" + chunk : chunk;
    for (const match of probe.matchAll(/\r?\n|\r$/gu)) {
      const suffix = probe.slice(match.index + match[0].length);
      const start = Math.max(0, match.index - (atStart ? 1 : 0));
      const header = contextHeaders.find((candidate) => suffix.startsWith(candidate));
      if (header) {
        // Check only a confirmed header, and only the prefix already available on the wire.
        const offset = this.raw.length - suffix.length;
        const prose = maskGroupMentionCode(this.raw.slice(0, offset + header.length));
        if (!prose.startsWith("CHARACTER_LIMIT_HINT", offset)) continue;
        this.#hidden = true;
        return chunk.slice(0, start);
      }
      // text.append cannot retract a partial header once sent.
      if (contextHeaders.some((candidate) => candidate.startsWith(suffix))) {
        this.#pending = chunk.slice(start);
        return chunk.slice(0, start);
      }
    }
    return chunk;
  }

  finish(): string {
    const tail = this.#pending;
    this.#pending = "";
    return tail;
  }
}

export function visiblePlannerText(raw: string): string {
  if (!raw.includes("CHARACTER_LIMIT_HINT")) return raw;
  const reply = new AntigravityReplyText();
  return reply.append(raw) + reply.finish();
}
