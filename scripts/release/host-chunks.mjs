import { readFile } from "node:fs/promises";
import path from "node:path";
import { relativeModuleSpecifiers } from "./harness-plugins-metadata.mjs";

export function isHostChunk(relative) {
  return /^app\/host-chunk-[A-Z0-9]{8}\.mjs$/u.test(relative);
}

/** Only ship chunks reachable through literal imports from the packaged Host entry. */
export async function validateHostChunks(
  root,
  files,
  { extractSpecifiers = relativeModuleSpecifiers } = {},
) {
  const remaining = new Set(files.filter(isHostChunk));
  const reachable = new Set(["app/host-runtime.mjs"]);
  for (const file of reachable) {
    const source = await readFile(path.join(root, file), "utf8");
    for (const specifier of extractSpecifiers(source, file)) {
      const target = `app/${specifier.slice(2)}`;
      if (!specifier.startsWith("./") || !isHostChunk(target))
        throw new Error(`Invalid Host chunk import in ${file}: ${specifier}`);
      if (reachable.has(target)) continue;
      if (!remaining.delete(target)) throw new Error(`Missing Host chunk: ${target}`);
      reachable.add(target);
    }
  }
  if (remaining.size) throw new Error(`Unreferenced Host chunks: ${[...remaining].join(", ")}`);
}
