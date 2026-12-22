// Print the settings for a relocated bundle. No writes and no service changes.
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const folders = process.argv.slice(2);
for (const folder of folders.length ? folders : [""]) {
  if (!folder || !isAbsolute(folder) || !(await stat(folder)).isDirectory()) {
    throw new Error("Usage: node config-example.mjs <absolute Host workspace directory>");
  }
}
const root = import.meta.dirname;
const sidecar = join(root, "sidecar.mjs");
const stop = join(root, "stop.mjs");
if (!(await stat(sidecar)).isFile() || !(await stat(stop)).isFile() || /[%!"\r\n]/u.test(stop)) {
  throw new Error("Use a built plugin folder without shell expansion characters.");
}
const app = join(homedir(), ".gemini", "config");
const id = "codexhost-desktop";
console.log(
  JSON.stringify(
    {
      [join(root, "..", "enabled.json")]: { version: 1, enabled: ["antigravity-desktop"] },
      [join(app, "sidecars", id, "sidecar.json")]: {
        command: process.execPath,
        args: [sidecar, ...folders.map((path) => resolve(path))],
        display_name: "CodexHost Desktop",
        restart_policy: "never",
      },
      [join(app, "hooks.json")]: {
        [id]: { Stop: [{ type: "command", command: 'node "' + stop + '"', timeout: 10 }] },
      },
      [join(app, "config.json")]: { sidecars: { [id]: { enabled: true } } },
    },
    null,
    2,
  ),
);
