import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { AntigravityTransportError } from "./acp-types.js";
import { antigravityHome } from "./usage-statistics.js";

export interface AntigravityBaseInstructions {
  agentName: string;
  text: string;
}

export function isShortBaseAgentName(value: unknown): value is string {
  return typeof value === "string" && /^codexhost-crew-[a-f0-9]{32}$/u.test(value);
}

export async function ensureShortBaseAgent(
  instructions: AntigravityBaseInstructions,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  if (!isShortBaseAgentName(instructions.agentName) || !instructions.text.trim()) {
    throw new AntigravityTransportError("unsupported", "Invalid Antigravity Crew agent settings");
  }
  const directory = path.join(antigravityHome(environment), ".gemini", "config", "agents");
  const file = path.join(directory, `${instructions.agentName}.md`);
  const temp = path.join(directory, `.${randomUUID()}.tmp`);
  const contents = [
    "---",
    `name: ${instructions.agentName}`,
    "description: An executor launched by CodexHost",
    "mainAgent: true",
    "subagent: false",
    "---",
    instructions.text,
  ].join("\n");
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(temp, contents, { flag: "wx", mode: 0o600 });
    try {
      await link(temp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // A native conversation retains its agent name across cold resume. Reuse
      // only the original definition, including when two transports reopen it.
      if (!(await lstat(file)).isFile() || (await readFile(file, "utf8")) !== contents)
        throw new Error("The saved Antigravity Crew agent was changed");
    } finally {
      await rm(temp, { force: true });
    }
  } catch (error) {
    throw new AntigravityTransportError(
      "unsupported",
      "Antigravity could not prepare the short-prompt Crew agent",
      { cause: error },
    );
  }
}
