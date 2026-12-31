/** Safely resolve a relative path within an artifact (rejects traversal, absolute paths, and URLs). */
export function resolveArtifactRelativePath(entryPath: string, reference: string): string | null {
  const cleanRef = reference.split(/[?#]/u)[0]?.trim() ?? "";
  if (
    cleanRef.length === 0 ||
    /^(?:[a-z][a-z\d+.-]*:|[/\\])/iu.test(cleanRef) ||
    cleanRef.includes("\0")
  ) {
    return null;
  }
  const baseSegments = entryPath.split("/").slice(0, -1);
  const refSegments = cleanRef.split("/");
  const stack = [...baseSegments];
  for (const seg of refSegments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.length > 0 ? stack.join("/") : null;
}
