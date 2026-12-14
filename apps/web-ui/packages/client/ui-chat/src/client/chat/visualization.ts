/** Recognize only a complete, local visualize directive. Keep malformed input as Markdown. */
const START = "\uE200visualize\uE202";
const END = "\uE201";

/** Parse the original source to preserve JSON escapes in absolute Windows paths. */
export function visualizationReference(source: string) {
  const text = source.trim();
  if (!text.startsWith(START) || !text.endsWith(END) || text.length > 32_768) return;
  let value: unknown;
  try {
    value = JSON.parse(text.slice(START.length, -END.length));
  } catch {
    return;
  }
  if (!value || typeof value !== "object" || !("path" in value)) return;
  const path = value.path;
  if (
    typeof path !== "string" ||
    path.length > 8192 ||
    path.trim() !== path ||
    /[\u0000-\u001f\u007f?#]/u.test(path) ||
    !/\.html?$/iu.test(path) ||
    /^[\\/]{2}/u.test(path) ||
    (/^[a-z][a-z0-9+.-]*:/iu.test(path) && !/^[a-z]:[\\/]/iu.test(path))
  )
    return;
  const title =
    "title" in value && typeof value.title === "string" ? value.title.trim().slice(0, 160) : "";
  return { path, title, wide: "mode" in value && value.mode === "wide" };
}
