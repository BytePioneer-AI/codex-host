import { isAbsoluteWorkspacePath, pathPartsOf } from "@deepseek-ai/dsh-util-workspace-path";

/** Resolve a decoded image path beside the Host-resolved document, without following links. */
export function imagePath(documentPath: string, path: string): string {
  const raw = isAbsoluteWorkspacePath(path) ? path : pathPartsOf(documentPath).directory + path;
  const unix = raw.replaceAll("\\", "/");
  const drive = /^([A-Za-z]:)(\/|$)/u.exec(unix);
  const prefix = drive ? `${drive[1]}/` : unix.startsWith("/") ? "/" : "";
  if (prefix === "") {
    return raw;
  }
  const rest = drive ? unix.slice(drive[0].length) : unix.slice(1);
  const parts: string[] = [];
  for (const segment of rest.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return `${prefix}${parts.join("/")}`;
}
