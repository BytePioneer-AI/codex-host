import { writeFile } from "node:fs/promises";
import path from "node:path";

export async function acpFixtureCommand(script: string): Promise<string> {
  if (process.platform !== "win32") return script;
  const command = `${script}.cmd`;
  await writeFile(command, `@"${process.execPath}" "%~dp0${path.basename(script)}"\r\n`);
  return command;
}
