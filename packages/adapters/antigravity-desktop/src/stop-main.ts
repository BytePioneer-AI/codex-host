import { homedir } from "node:os";
import { isEntry } from "./paths.js";
import { handleStop } from "./stop.js";

if (import.meta.main ?? isEntry(import.meta.filename)) {
  try {
    const received = Date.now();
    let raw = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) raw += chunk;
    await handleStop(homedir(), JSON.parse(raw), received);
  } catch {
    // This hook is global. Never block Antigravity or log unrelated input on failure.
  }
  process.stdout.write("{}\n");
}
