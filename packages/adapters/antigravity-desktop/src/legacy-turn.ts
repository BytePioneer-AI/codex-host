import { lstat, readFile, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { dataRoot, isId } from "./paths.js";

// A legacy Host mapping can refer to one input by its original step number.
// Only that conversation's explicit local binding authorizes this exception.
export async function legacyTurn(home: string, id: string) {
  if (!isId(id)) return;
  const file = join(dataRoot(home), "legacy-turns", id + ".json");
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 1024 || relative(file, await realpath(file))) return;
    const value = JSON.parse(await readFile(file, "utf8"));
    if (isId(value?.requestId) && Number.isSafeInteger(value.step) && value.step >= 0)
      return { requestId: value.requestId, step: value.step as number };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError))
      throw error;
  }
}
