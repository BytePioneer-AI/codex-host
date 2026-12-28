/** Image references from an assistant message, independent of presentation details like titles. */
import { relative } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";

const cached = new WeakMap<object, { text: string; urls: ReadonlySet<string> }>();

/** Path spellings a local image can have in an assistant's Markdown. */
export function markdownImagePaths(path: string, cwd?: string): readonly string[] {
  const forward = path.replaceAll("\\", "/");
  const paths = [forward];
  if (/^[a-z]:\//iu.test(forward)) paths.push("/" + forward);
  if (cwd) {
    const local = relative(cwd, path).replaceAll("\\", "/");
    paths.push(local, "./" + local);
  }
  return paths;
}

export function markdownImages(item: object, text: string): ReadonlySet<string> {
  const previous = cached.get(item);
  if (previous?.text === text) return previous.urls;
  const urls = new Set<string>();
  const references = new Set<string>();
  const definitions = new Map<string, string>();
  const add = (url: string) => {
    try {
      urls.add(decodeURIComponent(url).replaceAll("\\", "/"));
    } catch {
      // A literal percent is valid in a local filename.
      urls.add(url.replaceAll("\\", "/"));
    }
  };
  const nodes = fromMarkdown(text).children;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if ("children" in node) {
      for (const child of node.children) nodes.push(child);
    } else if (node.type === "image") add(node.url);
    else if (node.type === "imageReference") references.add(node.identifier);
    else if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
  }
  for (const id of references) {
    const url = definitions.get(id);
    if (url) add(url);
  }
  cached.set(item, { text, urls });
  return urls;
}
