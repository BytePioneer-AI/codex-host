import { z } from "zod";

const expiry = z.iso.datetime({ offset: true });
const declaration = /^\[\[临时 ([^\]\s]+)\]\][ \t]+\S/u;

export function temporaryMemoryLine(
  text: string,
  until = new Date(Date.now() + 48 * 3600_000).toISOString(),
) {
  if (!text.trim() || /[\r\n]/u.test(text))
    throw new Error("Provide a single non-empty memory line");
  if (!expiry.safeParse(until).success || !(Date.parse(until) > Date.now())) {
    throw new Error("Provide a future ISO timestamp including a time zone");
  }
  return `[[临时 ${until}]] ${text.trim()}`;
}

export function projectGroupMemory(markdown: string, nowMs: number) {
  if (!markdown.includes("[[临时 ")) return { content: markdown, nextExpiryMs: undefined };
  let fence: string | undefined;
  let nextExpiryMs: number | undefined;
  const content = markdown
    .split(/(?<=\n)/u)
    .filter((line) => {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)/u.exec(line);
      if (fence) {
        if (match?.[1]?.startsWith(fence) && !match[2]?.trim()) fence = undefined;
        return true;
      }
      if (match?.[1] && (!match[1].startsWith("`") || !match[2]?.includes("`"))) {
        fence = match[1];
        return true;
      }
      const until = declaration.exec(line)?.[1];
      if (!until || !expiry.safeParse(until).success) return true;
      const expiresMs = Date.parse(until);
      if (!Number.isFinite(expiresMs)) return true;
      if (expiresMs <= nowMs) return false;
      nextExpiryMs = Math.min(nextExpiryMs ?? expiresMs, expiresMs);
      return true;
    })
    .join("");
  return { content, nextExpiryMs };
}
