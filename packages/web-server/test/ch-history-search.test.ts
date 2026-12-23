/**
 * 后端单会话未加载历史检索与按需直达（`ch-history-search.ts` + `ChThreadHistory`）的聚焦单元测试。
 */
import assert from "node:assert/strict";
import { it } from "node:test";
import { ChThreadHistory } from "../src/ch-thread-history.ts";
import {
  findInThreadHistory,
  loadThreadHistoryTurn,
  matchTurnText,
} from "../src/ch-history-search.ts";
import type { ChTurn } from "../src/ch-thread-view.ts";
import { FakeChHost } from "./support/ch-host.ts";

/** 构造多轮长会话：第 1、3、10 轮含目标关键词（分散在思考正文、工具参数与答复），工具输出含干扰词。 */
function buildLongTurns(total = 12): ChTurn[] {
  return Array.from({ length: total }, (_, index) => {
    const i = index + 1;
    return {
      id: `turn-${i}`,
      status: "completed",
      startedAt: 1_700_000_000 + i * 360,
      completedAt: 1_700_000_304 + i * 360,
      items: [
        {
          id: `user-${i}`,
          type: "userMessage",
          content: [{ type: "text", text: `第 ${i} 轮排查请求` }],
        },
        {
          id: `reasoning-${i}`,
          type: "reasoning",
          summary: [
            i === 2 ? "检查 **connection_pool** 空闲回收参数与超时阈值" : `常规思考步骤 ${i}`,
          ],
          content: [],
        },
        {
          id: `tool-${i}`,
          type: "commandExecution",
          command: i === 4 ? 'rg -n "connection_pool" src/db/' : `echo step-${i}`,
          // 工具输出中的干扰词在 Phase 1/2 均不应命中。
          aggregatedOutput: `TOOL_OUTPUT_NOISE connection_pool_output_only line ${i}`,
          exitCode: 0,
        },
        {
          id: `agent-${i}`,
          type: "agentMessage",
          text:
            i === 11
              ? "已定位 `connection_pool` 泄漏点并补充了连接释放保护。"
              : `已完成第 ${i} 轮常规检查。`,
        },
      ],
    };
  });
}

it("scans unloaded older pages read-only in chronological order without mutating loaded window or indexing tool outputs", async () => {
  const host = new FakeChHost();
  const row = host.add("long-thread", "/repo");
  row.turns = buildLongTurns(12);
  const history = new ChThreadHistory(host, row, "codex", () => {});

  // 首次刷新仅拉取最近 5 轮（turn-8 ~ turn-12），turn-1 ~ turn-7 仍未加载。
  await history.refresh();
  assert.equal(history.thread.turns.length, 5);
  assert.equal(history.hasMoreHistory, true);
  assert.equal(history.hasTurn("turn-2"), false);
  assert.equal(history.hasTurn("turn-4"), false);

  const frontendFirstSeq = history.log.firstSeq;
  const pageCallsBefore = host.requests.filter((r) => r.method === "thread/turns/list").length;

  const result = await findInThreadHistory(history, {
    query: "connection_pool",
    matchCase: false,
    beforeSeq: frontendFirstSeq,
  });

  // 未加载区域中仅 turn-2（思考正文）与 turn-4（命令参数）命中，按时间从旧到新排列；
  // 绝不命中其他轮次的工具输出 `connection_pool_output_only`，也不把未加载轮次提前注入 view.thread.turns。
  assert.equal(result.truncated, false);
  assert.equal(result.totalMatches, 2);
  assert.deepEqual(
    result.matches.map((m) => ({ turnId: m.turnId, count: m.matchCount })),
    [
      { turnId: "turn-2", count: 1 },
      { turnId: "turn-4", count: 1 },
    ],
  );
  assert.equal(history.thread.turns.length, 5);

  const pageCallsAfterFirst = host.requests.filter((r) => r.method === "thread/turns/list").length;
  assert.ok(pageCallsAfterFirst > pageCallsBefore);

  // 同一会话二次修改搜索词时应复用只读页缓存，不向 Host 重复发起 `thread/turns/list`。
  const cachedResult = await findInThreadHistory(history, {
    query: "CONNECTION_POOL",
    matchCase: true,
    beforeSeq: frontendFirstSeq,
  });
  assert.equal(cachedResult.totalMatches, 0);
  const pageCallsAfterSecond = host.requests.filter((r) => r.method === "thread/turns/list").length;
  assert.equal(pageCallsAfterSecond, pageCallsAfterFirst);

  // 工具结果独有词绝不命中。
  const noiseOnly = await findInThreadHistory(history, {
    query: "TOOL_OUTPUT_NOISE",
    matchCase: false,
    beforeSeq: frontendFirstSeq,
  });
  assert.equal(noiseOnly.totalMatches, 0);
});

it("loads history on demand through ensureTurnLoaded and returns exact turn anchor seq for loadThrough", async () => {
  const host = new FakeChHost();
  const row = host.add("long-thread-jump", "/repo");
  row.turns = buildLongTurns(12);
  const history = new ChThreadHistory(host, row, "codex", () => {});

  await history.refresh();
  const initialFirstSeq = history.log.firstSeq;
  assert.equal(history.hasTurn("turn-2"), false);

  // 先扫描建立缓存，再点击直达 turn-2。
  const search = await findInThreadHistory(history, {
    query: "connection_pool",
    matchCase: false,
    beforeSeq: initialFirstSeq,
  });
  assert.equal(search.matches[0]?.turnId, "turn-2");

  const pageCallsBeforeLoad = host.requests.filter((r) => r.method === "thread/turns/list").length;
  const loaded = await loadThreadHistoryTurn(history, "turn-2");
  assert.equal(loaded.loaded, true);
  assert.equal(typeof loaded.seq, "number");
  assert.equal(typeof loaded.renderTurn, "number");
  assert.ok((loaded.seq as number) < initialFirstSeq);
  assert.equal(history.hasTurn("turn-2"), true);

  // 复用 searchPageCache，无需再额外请求 Host 分页。
  const pageCallsAfterLoad = host.requests.filter((r) => r.method === "thread/turns/list").length;
  assert.equal(pageCallsAfterLoad, pageCallsBeforeLoad);

  // 当服务端已经加载了 turn-2、但前端尚未拉取（beforeSeq 仍为旧的 initialFirstSeq）时，
  // 再次查询可直接从服务端内存返回带 seq/renderTurn 的命中项。
  const inMemEarlier = await findInThreadHistory(history, {
    query: "connection_pool",
    matchCase: false,
    beforeSeq: initialFirstSeq,
  });
  assert.equal(inMemEarlier.totalMatches, 2);
  assert.equal(inMemEarlier.matches[0]?.turnId, "turn-2");
  assert.equal(inMemEarlier.matches[0]?.seq, loaded.seq);
  assert.equal(inMemEarlier.matches[0]?.renderTurn, loaded.renderTurn);
});

it("strips markdown markers consistently and stops cleanly on aborted signal", async () => {
  const sampleTurn: ChTurn = {
    id: "turn-md",
    status: "completed",
    items: [
      {
        id: "msg-1",
        type: "agentMessage",
        text: "请检查 **连接池** 和 `RetryPolicy` 的 [配置文档](https://example.com)",
      },
    ],
  };
  const found = matchTurnText(sampleTurn, "连接池 和 RetryPolicy", false, 10);
  assert.equal(found.count, 1);
  assert.ok(found.snippet.includes("连接池"));

  const host = new FakeChHost();
  const row = host.add("abort-test", "/repo");
  row.turns = buildLongTurns(12);
  const history = new ChThreadHistory(host, row, "codex", () => {});
  await history.refresh();

  const abort = new AbortController();
  abort.abort();
  const aborted = await findInThreadHistory(history, {
    query: "connection_pool",
    matchCase: false,
    beforeSeq: history.log.firstSeq,
    signal: abort.signal,
  });
  assert.deepEqual(aborted, { matches: [], totalMatches: 0, truncated: false });
});
