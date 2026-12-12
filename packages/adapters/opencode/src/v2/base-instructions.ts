import { randomUUID } from "node:crypto";
import type { OpenCodeClient } from "@opencode/client";
import { parse, type ParseError } from "jsonc-parser";

export async function primaryAgents(client: OpenCodeClient, cwd: string) {
  const { data } = await client.agent.list({ location: { directory: cwd } });
  return data.filter(({ mode }) => mode !== "subagent");
}

export function baseInstructionsConfig(
  content: string | undefined,
  agents: string[],
  text: string,
) {
  const errors: ParseError[] = [];
  const config = content === undefined ? {} : parse(content, errors, { allowTrailingComma: true });
  if (errors.length || !config || typeof config !== "object" || Array.isArray(config))
    throw new Error("OpenCode inline configuration cannot be combined with base instructions");
  const marker = randomUUID();
  const entries = { ...config.agents };
  const updated = Object.fromEntries(
    agents.map((id) => [
      id,
      { ...Object.getOwnPropertyDescriptor(entries, id)?.value, system: marker },
    ]),
  );
  // Prevent OpenCode's config variable interpolation from interpreting literal prompt text.
  // Escaped braces are restored by its JSON parser after the interpolation step.
  return JSON.stringify({ ...config, agents: { ...entries, ...updated } }).replaceAll(
    JSON.stringify(marker),
    () => JSON.stringify(text).replaceAll("{", "\\u007b"),
  );
}

export async function verifyBaseInstructions(
  client: OpenCodeClient,
  cwd: string,
  text: string,
  selectedAgent?: string,
) {
  const agents = await primaryAgents(client, cwd);
  if (
    !agents.length ||
    agents.some(({ system }) => system !== text) ||
    (selectedAgent !== undefined && !agents.some(({ id }) => id === selectedAgent))
  )
    throw new Error("OpenCode did not apply the base instructions to its primary agents");
}
