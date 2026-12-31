import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { sync } from "./sync.mjs";

const help = [
  "node tools/desktop-project-sync/run.mjs [--interactive | --apply | --rollback <backup-id>]",
  "Preview by default. Quit Codex Desktop before applying or rolling back.",
  "Uses CODEX_HOME or ~/.codex. Only local project registrations and assignments are eligible.",
].join("\n");

// 不终止用户进程。无法检查时同样停止，避免与 Desktop 的内存状态竞争。
function checkDesktop() {
  const options = { encoding: "utf8", windowsHide: true, timeout: 10000 };
  const running =
    process.platform === "win32"
      ? execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            String.raw`$ErrorActionPreference='Stop'
Get-Process | Where-Object {
  $_.Name -eq 'ChatGPT' -or ($_.Name -eq 'Codex' -and
    (!$_.Path -or (
      $_.Path -notmatch '\\OpenAI\\Codex\\bin\\(?:[a-f0-9]{16}\\){0,1}codex\.exe$' -and
      $_.Path -notmatch '\\app\\resources\\codex\.exe$'
    )))
} | Select-Object -ExpandProperty Id`,
          ],
          options,
        ).trim() !== ""
      : execFileSync("ps", ["-A", "-o", "comm="], options)
          .split("\n")
          .some((line) => /(?:^|\/)(?:Codex|ChatGPT)$/u.test(line.trim()));
  if (running) throw new Error("Quit Codex Desktop before syncing or rolling back.");
}

try {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      apply: { type: "boolean" },
      interactive: { type: "boolean" },
      rollback: { type: "string" },
    },
  });
  if (values.help) console.log(help);
  else {
    if (
      [values.apply, values.interactive, values.rollback !== undefined].filter(Boolean).length > 1
    )
      throw new Error(help);
    if (values.apply || values.rollback !== undefined) checkDesktop();
    const home = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
    const report = sync(home, values);
    if (report.restored) console.log("Restored settings:", report.restored);
    else {
      console.log(values.apply ? "Sync" : "Preview");
      for (const row of report.changes)
        console.log(
          row.register ? "+" : "=",
          JSON.stringify(row.name),
          "+",
          row.threads,
          "thread(s)",
        );
      console.log(
        "New projects:",
        report.changes.filter((row) => row.register).length,
        "New assignments:",
        report.changes.reduce((sum, row) => sum + row.threads, 0),
      );
      console.log(
        "Skipped projects:",
        report.skippedProjects,
        "Skipped assignments:",
        report.skippedThreads,
      );
      if (report.backup)
        console.log("To undo: node tools/desktop-project-sync/run.mjs --rollback", report.backup);
      else if (values.interactive && report.changes.length) {
        console.log(
          "请退出官方桌面端，核对上面的项目。+ 表示补回项目，= 表示已有项目，数字为待补会话数。",
        );
        const input = createInterface({ input: process.stdin, output: process.stdout });
        try {
          const choice = await input.question("备份并补齐以上项目和会话？[y/N] ");
          if (choice.trim().toLowerCase() === "y") {
            checkDesktop();
            const applied = sync(home, { apply: true, preview: report });
            console.log("已同步。回滚命令为");
            console.log('node "' + process.argv[1] + '" --rollback', applied.backup);
          }
        } finally {
          input.close();
        }
      } else if (report.changes.length)
        console.log("Quit Codex Desktop and rerun with --apply to sync.");
      else if (values.interactive) console.log("当前没有可自动补齐的项目或会话。");
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
