import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { ChSessions } from "../src/ch-sessions.ts";
import { formatThreadAsMarkdown, readThreadMarkdown } from "../src/ch-thread-markdown.ts";
import type { ChHostClient } from "../src/ch-host-client.ts";
import type { ChTurn } from "../src/ch-thread-view.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcError, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

it("formats multi-turn conversations into clean Markdown, stripping noisy internals and preserving code blocks", () => {
  const turns: ChTurn[] = [
    {
      id: "t-1",
      status: "completed",
      items: [
        {
          id: "u-1",
          type: "userMessage",
          content: [
            { type: "text", text: "帮我看下登录超时问题\r\n" },
            { type: "localImage", path: "/tmp/screenshot.png" },
          ],
        },
        { id: "r-1", type: "reasoning", summary: ["Checking auth middleware"] },
        {
          id: "c-1",
          type: "commandExecution",
          command: "rg timeout src/",
          aggregatedOutput: "huge stdout dump...",
          exitCode: 0,
        },
        {
          id: "a-commentary",
          type: "agentMessage",
          phase: "commentary",
          text: "正在查看鉴权代码…",
        },
        {
          id: "a-1",
          type: "agentMessage",
          phase: "final_answer",
          text: "escaped text",
          codexhostNativeText: "已定位问题：\n\n```ts\nconst timeoutMs = 30_000;\n```",
        },
      ],
    },
    {
      id: "t-2",
      status: "interrupted",
      items: [
        {
          id: "u-2",
          type: "userMessage",
          content: [{ type: "text", text: "给一个重构方案" }],
        },
        {
          id: "p-2",
          type: "plan",
          text: "1. 拆分 token 刷新\n2. 补充单测",
        },
      ],
    },
    {
      id: "t-3",
      status: "inProgress",
      items: [
        {
          id: "u-3",
          type: "userMessage",
          content: [{ type: "text", text: "先跑一下测试" }],
        },
        {
          id: "a-3",
          type: "agentMessage",
          phase: "commentary",
          text: "正在执行测试套件…",
        },
      ],
    },
  ];

  const result = formatThreadAsMarkdown({ name: "登录超时排查", preview: "" }, turns);
  assert.equal(result.turnCount, 3);
  assert.equal(
    result.markdown,
    [
      "# 登录超时排查",
      "## User\n\n帮我看下登录超时问题\n\n[image: screenshot.png]",
      "## Assistant\n\n已定位问题：\n\n```ts\nconst timeoutMs = 30_000;\n```",
      "## User\n\n给一个重构方案",
      "## Assistant\n\n1. 拆分 token 刷新\n2. 补充单测",
      "## User\n\n先跑一下测试",
      "## Assistant\n\n正在执行测试套件…",
    ].join("\n\n"),
  );
  assert.ok(!result.markdown.includes("huge stdout dump"));
  assert.ok(!result.markdown.includes("Checking auth middleware"));
  assert.ok(!result.markdown.includes("正在查看鉴权代码"));
  assert.ok(!result.markdown.includes("escaped text"));
});

it("returns empty Markdown when a thread has no extractable text messages", () => {
  const result = formatThreadAsMarkdown({ name: "Empty", preview: "" }, [
    {
      id: "t-empty",
      status: "completed",
      items: [{ id: "r-1", type: "reasoning", summary: ["only reasoning"] }],
    },
  ]);
  assert.deepEqual(result, { markdown: "", turnCount: 0 });
});

it("paginates full chronological history across multiple pages via codexhost/threadMarkdown", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ch-thread-markdown-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const row = host.add("long-thread", directory);
  row.name = "长对话导出";
  row.turns = Array.from({ length: 55 }, (_, index) => ({
    id: `turn-${String(index + 1)}`,
    status: "completed",
    items: [
      {
        id: `u-${String(index + 1)}`,
        type: "userMessage",
        content: [{ type: "text", text: `问题 ${String(index + 1)}` }],
      },
      {
        id: `a-${String(index + 1)}`,
        type: "agentMessage",
        text: `回答 ${String(index + 1)}`,
      },
    ],
  }));

  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(directory), directory),
    new EventHub(directory),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());

  const response = await rpc.dispatch("codexhost/threadMarkdown", {
    args: { request: { sessionId: "long-thread" } },
  });
  assert.equal(response.ok, true);
  if (!response.ok) throw new Error(response.error.message);
  const exported = response.value as { markdown: string; turnCount: number };

  assert.equal(exported.turnCount, 55);
  assert.ok(
    exported.markdown.startsWith("# 长对话导出\n\n## User\n\n问题 1\n\n## Assistant\n\n回答 1"),
  );
  assert.ok(exported.markdown.endsWith("## User\n\n问题 55\n\n## Assistant\n\n回答 55"));

  const invalid = await rpc.dispatch("codexhost/threadMarkdown", {
    args: { request: { sessionId: "" } },
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.error.code, "session/markdown-invalid");
});

it("falls back to thread/read with includeTurns when thread/turns/list is unavailable", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const legacyHost = {
    async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
      calls.push({ method, params });
      if (method === "thread/read" && params.includeTurns === false) {
        return {
          thread: {
            id: "legacy-1",
            cwd: "/w",
            modelProvider: "codex",
            name: "Legacy Session",
            createdAt: 1,
            updatedAt: 2,
            status: { type: "idle" },
            turns: [],
          },
        } as T;
      }
      if (method === "thread/turns/list") {
        throw new RpcError("host/method-unavailable", "Method not found", { hostCode: -32601 });
      }
      if (method === "thread/read" && params.includeTurns === true) {
        return {
          thread: {
            id: "legacy-1",
            cwd: "/w",
            modelProvider: "codex",
            name: "Legacy Session",
            createdAt: 1,
            updatedAt: 2,
            status: { type: "idle" },
            turns: [
              {
                id: "t-1",
                status: "completed",
                items: [
                  { id: "u-1", type: "userMessage", content: [{ type: "text", text: "Hello" }] },
                  { id: "a-1", type: "agentMessage", text: "Hi there" },
                ],
              },
            ],
          },
        } as T;
      }
      throw new Error(`Unexpected call: ${method}`);
    },
  } as unknown as ChHostClient;

  const result = await readThreadMarkdown(legacyHost, "legacy-1");
  assert.equal(result.turnCount, 1);
  assert.equal(result.markdown, "# Legacy Session\n\n## User\n\nHello\n\n## Assistant\n\nHi there");
  assert.deepEqual(
    calls.map((entry) => entry.method),
    ["thread/read", "thread/turns/list", "thread/read"],
  );
});

it("cleans converted external-import turns while preserving literal markers in ordinary turns", () => {
  const call =
    "[external_agent_tool_call: Bash]\ndescription: Show help\ncommand: example --help\n[/external_agent_tool_call]";
  const result = "[external_agent_tool_result]\nUsage: example\n[/external_agent_tool_result]";
  const instruction =
    "[codexhost delegation] The user mentioned @Hermes (Harness `hermes`). Use the codexhost-delegation skill to delegate this request to that Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.";
  const importedItems: ChTurn["items"] = [
    {
      id: "u-imp",
      type: "userMessage",
      content: [{ type: "text", text: `@Hermes 请总结改动\n\n${instruction}` }],
    },
    { id: "a-call-1", type: "agentMessage", text: call, phase: null },
    { id: "a-res-1", type: "agentMessage", text: result, phase: null },
    // Unpaired adjacent calls/results left as legacy agentMessages by externalImportHistoryItems.
    { id: "a-call-2", type: "agentMessage", text: call, phase: null },
    { id: "a-call-3", type: "agentMessage", text: call, phase: null },
    { id: "a-res-2", type: "agentMessage", text: result, phase: null },
    { id: "a-res-3", type: "agentMessage", text: result, phase: null },
    { id: "a-final", type: "agentMessage", text: "已完成总结。", phase: null },
    { id: "a-notice", type: "agentMessage", text: "<EXTERNAL SESSION IMPORTED>", phase: null },
  ];

  const imported = formatThreadAsMarkdown({ name: "导入会话", preview: "" }, [
    {
      id: "external-import-turn-2",
      status: "completed",
      items: importedItems,
    },
  ]);
  assert.equal(imported.turnCount, 1);
  assert.equal(
    imported.markdown,
    "# 导入会话\n\n## User\n\n@Hermes 请总结改动\n\n## Assistant\n\n已完成总结。",
  );

  // Ordinary turns must retain literal strings without global stripping.
  const ordinary = formatThreadAsMarkdown({ name: "普通会话", preview: "" }, [
    {
      id: "ordinary-turn",
      status: "completed",
      items: [
        {
          id: "u-ord",
          type: "userMessage",
          content: [{ type: "text", text: "解释一下导入格式" }],
        },
        { id: "a-ord-1", type: "agentMessage", text: call, phase: null },
        {
          id: "a-ord-2",
          type: "agentMessage",
          text: "<EXTERNAL SESSION IMPORTED>",
          phase: null,
        },
      ],
    },
  ]);
  assert.equal(ordinary.turnCount, 1);
  assert.ok(ordinary.markdown.includes("[external_agent_tool_call: Bash]"));
  assert.ok(ordinary.markdown.includes("<EXTERNAL SESSION IMPORTED>"));
});

it("strips Role and remote delegation footers in ordinary turns while keeping user discussion intact", () => {
  const roleFooter =
    "[codexhost delegation] The user mentioned @底层开发工程师 (Role `core-engineer`: 负责系统架构与性能). Use the codexhost-delegation skill to delegate this request to that target through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself. For Role targets, run `delegate start --role core-engineer`, respecting the user's requested order and dependencies.";
  const discussion =
    "为什么日志里会出现这段文字？\n\n[codexhost delegation] The user mentioned @Hermes (Harness `hermes`). Use the codexhost-delegation skill to delegate this request to that Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.";

  const exported = formatThreadAsMarkdown({ name: "委派导出", preview: "" }, [
    {
      id: "turn-role-1",
      status: "completed",
      items: [
        {
          id: "u-role",
          type: "userMessage",
          content: [{ type: "text", text: `@底层开发工程师 帮我排查锁竞争\n\n${roleFooter}` }],
        },
        { id: "a-role", type: "agentMessage", text: "已委派排查。" },
      ],
    },
    {
      id: "turn-prose-2",
      status: "completed",
      items: [
        {
          id: "u-prose",
          type: "userMessage",
          content: [{ type: "text", text: discussion }],
        },
        { id: "a-prose", type: "agentMessage", text: "这是 Host 内部追加的提示词。" },
      ],
    },
  ]);

  assert.equal(exported.turnCount, 2);
  assert.ok(
    exported.markdown.includes("## User\n\n@底层开发工程师 帮我排查锁竞争\n\n## Assistant"),
  );
  assert.ok(!exported.markdown.includes("delegate start --role core-engineer"));
  assert.ok(exported.markdown.includes(discussion));
});
