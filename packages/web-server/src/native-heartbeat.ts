/** Display-only projection of native Codex automation receipts; never rewrite stored history. */
export function nativeHeartbeatText(text: string, complete: boolean): string {
  let offset = 0;
  let fence: { marker: string; length: number } | undefined;
  for (const line of text.split(/(?<=\n)/u)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (delimiter) {
      if (!fence) fence = { marker: delimiter[0]!, length: delimiter.length };
      else if (
        delimiter[0] === fence.marker &&
        delimiter.length >= fence.length &&
        line.trim() === delimiter
      )
        fence = undefined;
    } else if (!fence) {
      const candidate = /^ {0,3}(<[^\n]*)/u.exec(line)?.[1]?.toLowerCase() ?? "";
      const opening = "<heartbeat>";
      if (
        candidate.startsWith(opening) ||
        (!complete && candidate.length > 0 && opening.startsWith(candidate))
      ) {
        const prefix = text.slice(0, offset).trimEnd();
        // Native receipts arrive in deltas. Keep their protocol body off the screen until settled.
        if (!complete) return prefix;
        const receipt =
          /^\s*<heartbeat>\s*<automation_id>\s*([^<>]+?)\s*<\/automation_id>\s*<decision>\s*(NOTIFY|DONT_NOTIFY)\s*<\/decision>\s*<message>\s*([\s\S]*?)\s*<\/message>\s*<\/heartbeat>/iu.exec(
            text.slice(offset),
          );
        if (!receipt) return text;
        const body = receipt[3]!.trim();
        const message = /^<!\[CDATA\[([\s\S]*)\]\]>$/u.exec(body)?.[1]?.trim() ?? body;
        // Empty or nested envelopes cannot supply an unambiguous user-facing summary.
        if (!message || /<\/?(?:heartbeat|automation_id|decision|message)>/iu.test(message))
          return text;
        const suffix = text.slice(offset + receipt[0].length).replace(/^(?:[ \t]*\r?\n)+/u, "");
        // Multiple or stray envelopes are ambiguous; keep the original reply intact.
        if (
          /<\/?heartbeat(?=[\s/>]|$)|<\/?(?:h|he|hea|hear|heart|heartb|heartbe|heartbea)?$/iu.test(
            suffix.trimEnd(),
          )
        )
          return text;
        return [prefix, suffix].filter((part) => part.trim()).join("\n\n") || message;
      }
    }
    offset += line.length;
  }
  return complete ? text : text.trimEnd();
}
