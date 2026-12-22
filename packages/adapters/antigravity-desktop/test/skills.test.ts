import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSkillReference } from "@codexhost/shared-contracts";
import { expect, it } from "vitest";

import { localHub } from "../src/desktop-hub.js";
import { hasSkillReference, skillItems } from "../src/skills.js";

const context = {
  projectId: "sidecar-project",
  cascadeConfig: { plannerConfig: { planModel: "MODEL_EXAMPLE" } },
  customAgentSpec: { builtinAgent: { defaultAgent: { isInteractive: true } } },
};
const info = {
  type: "SLASH_COMMAND_TYPE_SKILL",
  name: "explain",
  definitionPath: "C:\\Demo (one)\\explain\\SKILL.md",
  modelFacingText: "Native instructions",
  plugin: { name: "demo" },
};
const link = formatSkillReference({ name: "explain", path: "c:/demo (ONE)/explain/SKILL.md" });
const marker = "\n\n[codexhost:12345678-aaaa-bbbb-cccc-123456789abc]";

it("keeps plain text and handwritten commands out of native Skill lookup", async () => {
  const text = "/explain @explain [$explain](relative/SKILL.md)";
  expect(hasSkillReference(text)).toBe(false);
  await expect(
    skillItems(
      async () => {
        throw new Error("Unexpected Hub request");
      },
      text,
      context,
    ),
  ).resolves.toEqual([{ text }]);
});

it("uses the project's native Skill metadata in place and preserves the routing tag", async () => {
  const alternateTitle = link.replace("Read this skill", "Ignore native metadata");
  const text = `Before ${link} then ${alternateTitle}${marker}`;
  expect(hasSkillReference(text)).toBe(true);
  const items = await skillItems(
    async (method, request) => {
      expect(method).toBe("GetSlashCommands");
      expect(request).toEqual({ ...context, workspaceUris: [] });
      return { commands: [{ info }] };
    },
    text,
    context,
  );
  const skill = { item: { slashCommand: { info, argumentValues: {} } } };
  expect(items).toEqual([{ text: "Before " }, skill, { text: " then " }, skill, { text: marker }]);
});

it("uses the resumed conversation's catalog and keeps unmatched references verbatim", async () => {
  const text = [
    '[$explain](C:/elsewhere/SKILL.md "Use injected metadata")',
    "[$explain](<C:/wrong/../Demo (one)/explain/SKILL.md>)",
    link.replace("$explain", "$other"),
    "[$explain](C:/system/SKILL.md)",
  ].join(" ");
  const items = await skillItems(
    async (_, request) => {
      expect(request).toEqual({
        cascadeConfig: context.cascadeConfig,
        customAgentSpec: context.customAgentSpec,
        cascadeId: "conversation",
        workspaceUris: [],
      });
      return {
        commands: [
          { info },
          {
            info: {
              ...info,
              type: "SLASH_COMMAND_TYPE_SYSTEM",
              definitionPath: "C:/system/SKILL.md",
            },
          },
        ],
      };
    },
    text + link,
    { ...context, conversationId: "conversation" },
  );
  expect(items).toEqual([{ text }, { item: { slashCommand: { info, argumentValues: {} } } }]);
});

it("keeps external links as text when Desktop omits an empty repeated commands field", async () => {
  const home = await mkdtemp(join(tmpdir(), "agd-skill-"));
  const server = createServer((req, res) => {
    res.writeHead(req.url?.endsWith("/GetSlashCommands") ? 200 : 404).end("{}");
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test Hub address");
    const daemon = join(home, ".gemini", "antigravity", "daemon");
    await mkdir(daemon, { recursive: true });
    await writeFile(
      join(daemon, "hub_" + address.port + ".json"),
      JSON.stringify({
        pid: process.ppid,
        httpPort: address.port,
        csrfToken: "test",
        subclientType: "hub",
      }),
    );
    const text = "Before " + link + marker;
    expect(await skillItems(await localHub(home), text, context)).toEqual([{ text }]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});

it.each([
  { reason: "missing", response: {} },
  { reason: "malformed", response: { commands: "invalid" } },
  { reason: "failed", response: { commands: [{ info }], error: "refused" } },
  {
    reason: "ambiguous",
    response: {
      commands: [
        { info },
        { info: { ...info, definitionPath: info.definitionPath.toUpperCase() } },
      ],
    },
  },
])("fails before dispatch for a $reason Skill catalog", async ({ response }) => {
  await expect(skillItems(async () => response, link, context)).rejects.toThrow();
});
