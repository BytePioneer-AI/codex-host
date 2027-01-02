import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import type { NativeClientReply } from "./native-client-channel.js";

const object = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const invalidPage = (): NativeClientReply => ({
  error: { code: -32603, message: "Invalid native history page" },
});

type Request = (method: string, params: JsonObject) => Promise<NativeClientReply>;

export function requestNativeHistory(method: string, params: JsonObject, request: Request) {
  if (method === "thread/turns/list" && params.itemsView === "full" && params.deferImages === true)
    return readDeferredTurns(params, request);
  if (method === "thread/timeline/list" && params.codexhostTranscriptOnly === true)
    return readTranscriptPage(params, request);
  return request(method, params);
}

async function readTranscriptPage(params: JsonObject, request: Request) {
  // 时间线不支持 deferImages。语音投影仅需要普通条目的位置和用户交接文本。
  const { codexhostTranscriptOnly: _local, ...native } = params;
  const reply = await request("thread/timeline/list", native);
  if ("error" in reply || !object(reply.result) || !Array.isArray(reply.result.data)) return reply;
  for (const entry of reply.result.data) {
    if (!object(entry) || entry.type !== "item" || !object(entry.item)) continue;
    const { type, id, content } = entry.item;
    if (
      type === "userMessage" &&
      Array.isArray(content) &&
      content.length === 1 &&
      object(content[0]) &&
      content[0].type === "text"
    )
      continue;
    if (typeof type === "string" && typeof id === "string") entry.item = { type, id };
  }
  return reply;
}

// 单轮也可能超过 V8 的字符串上限。官方 full 视图不延迟图片，必须先取轮次再逐页读条目。
async function readDeferredTurns(params: JsonObject, request: Request): Promise<NativeClientReply> {
  const { threadId } = params;
  if (typeof threadId !== "string") return invalidPage();
  const page = await request("thread/turns/list", { ...params, itemsView: "notLoaded" });
  if ("error" in page) return page;
  if (!object(page.result) || !Array.isArray(page.result.data)) return invalidPage();
  const data: JsonObject[] = [];
  for (const turn of page.result.data) {
    if (!object(turn) || typeof turn.id !== "string" || !turn.id) return invalidPage();
    const items: JsonValue[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const reply = await request("thread/items/list", {
        threadId,
        turnId: turn.id,
        sortDirection: "asc",
        limit: 128,
        deferImages: true,
        ...(cursor ? { cursor } : {}),
      });
      if ("error" in reply) return reply;
      if (!object(reply.result) || !Array.isArray(reply.result.data)) return invalidPage();
      for (const entry of reply.result.data) {
        if (!object(entry) || entry.turnId !== turn.id || !object(entry.item)) return invalidPage();
        const item = { ...entry.item };
        for (const key of ["startedAtMs", "completedAtMs"]) {
          if (entry[key] != null) item[key] = entry[key];
        }
        items.push(item);
      }
      const next = reply.result.nextCursor;
      if (next == null) break;
      if (typeof next !== "string" || !next || seen.has(next) || !reply.result.data.length)
        return invalidPage();
      seen.add(next);
      cursor = next;
    } while (cursor);
    data.push({ ...turn, items, itemsView: "full" });
  }
  return { result: { ...page.result, data } };
}
