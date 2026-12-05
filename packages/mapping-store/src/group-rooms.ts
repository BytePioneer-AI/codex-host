import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";

import {
  groupMessageSchema,
  groupRoomIdSchema,
  groupRoomSchema,
  groupTaskBoardStateSchema,
  normalizeGroupRoomMaxAgentHops,
  type GroupMessage,
  type GroupRoom,
  type GroupTaskBoardState,
} from "@codexhost/shared-contracts";

export interface ReadGroupMessagesOptions {
  fromSeq?: number;
  toSeq?: number;
  beforeSeq?: number;
  limit?: number;
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function atomicWrite(file: string, text: string): Promise<void> {
  const temp = `${file}.tmp-${randomUUID()}`;
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Group Room files are independent of native Thread records. MappingStore serializes writes. */
export class GroupRooms {
  constructor(
    private readonly directory: string,
    private readonly diagnose?: (message: string) => void,
  ) {}

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    await Promise.all(
      (await readdir(this.directory))
        .filter((name) => name.includes(".tmp-"))
        .map((name) => rm(path.join(this.directory, name), { force: true })),
    );
  }

  async list(): Promise<GroupRoom[]> {
    const names = await readdir(this.directory);
    const ids = names
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .filter((id) => groupRoomIdSchema.safeParse(id).success);
    const rooms = (await Promise.all(ids.map((id) => this.get(id)))).filter(
      (room) => room !== null,
    );
    return rooms.sort(
      (a, b) =>
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.roomId.localeCompare(b.roomId),
    );
  }

  async get(roomId: string): Promise<GroupRoom | null> {
    const file = this.roomFile(roomId);
    const text = await readText(file);
    if (text === null) return null;
    try {
      const room = normalizeGroupRoomMaxAgentHops(groupRoomSchema.parse(JSON.parse(text)));
      if (room.roomId !== roomId) throw new Error("Room ID does not match filename");
      return room;
    } catch (error) {
      this.diagnose?.(`${file}: ${String(error)}`);
      return null;
    }
  }

  async save(room: GroupRoom): Promise<GroupRoom> {
    const parsed = normalizeGroupRoomMaxAgentHops(groupRoomSchema.parse(room));
    await atomicWrite(this.roomFile(parsed.roomId), `${JSON.stringify(parsed, null, 2)}\n`);
    return parsed;
  }

  async delete(roomId: string): Promise<boolean> {
    const deleted = await unlink(this.roomFile(roomId)).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    await rm(this.messageFile(roomId), { force: true });
    await rm(this.memoryFile(roomId), { force: true });
    await rm(this.tasksFile(roomId), { force: true });
    return deleted;
  }

  async readMemory(roomId: string): Promise<string> {
    return (await readText(this.memoryFile(roomId))) ?? "";
  }

  async writeMemory(roomId: string, content: string): Promise<string> {
    if (!(await this.get(roomId))) throw new Error(`Group Room not found: ${roomId}`);
    const file = this.memoryFile(roomId);
    if (content.length === 0) {
      await rm(file, { force: true });
      return "";
    }
    await atomicWrite(file, content);
    return content;
  }

  async readTasks(roomId: string): Promise<GroupTaskBoardState> {
    const file = this.tasksFile(roomId);
    const text = await readText(file);
    if (text === null) return { nextShortId: 1, tasks: [] };
    try {
      const parsed = groupTaskBoardStateSchema.parse(JSON.parse(text));
      const tasks = parsed.tasks.filter((task) => task.roomId === roomId);
      const maxShortId = tasks.reduce((max, task) => Math.max(max, task.shortId), 0);
      return {
        nextShortId: Math.max(parsed.nextShortId, maxShortId + 1),
        tasks,
      };
    } catch (error) {
      this.diagnose?.(`${file}: ${String(error)}`);
      return { nextShortId: 1, tasks: [] };
    }
  }

  async writeTasks(roomId: string, state: GroupTaskBoardState): Promise<GroupTaskBoardState> {
    if (!(await this.get(roomId))) throw new Error(`Group Room not found: ${roomId}`);
    const parsed = groupTaskBoardStateSchema.parse(state);
    for (const task of parsed.tasks) {
      if (task.roomId !== roomId) {
        throw new Error("Task room ID does not match target room");
      }
    }
    const maxShortId = parsed.tasks.reduce((max, task) => Math.max(max, task.shortId), 0);
    const normalized: GroupTaskBoardState = {
      nextShortId: Math.max(parsed.nextShortId, maxShortId + 1),
      tasks: parsed.tasks,
    };
    await atomicWrite(this.tasksFile(roomId), `${JSON.stringify(normalized, null, 2)}\n`);
    return normalized;
  }

  async appendMessage(message: GroupMessage): Promise<GroupMessage> {
    const parsed = groupMessageSchema.parse(message);
    const { roomId, seq } = parsed;
    if (!(await this.get(roomId))) throw new Error(`Group Room not found: ${roomId}`);
    const file = this.messageFile(roomId);
    const text = (await readText(file)) ?? "";
    const last = this.parseMessages(roomId, file, text).at(-1);
    if (last && seq <= last.seq)
      throw new Error(`Group message seq must be greater than ${last.seq}`);

    // Publish a complete JSONL snapshot while preserving every existing line.
    const separator = text && !text.endsWith("\n") ? "\n" : "";
    await atomicWrite(file, `${text}${separator}${JSON.stringify(parsed)}\n`);
    return parsed;
  }

  async readMessages(
    roomId: string,
    { fromSeq = 1, toSeq = Infinity, beforeSeq = Infinity, limit }: ReadGroupMessagesOptions = {},
  ): Promise<{ messages: GroupMessage[]; hasMore: boolean }> {
    const file = this.messageFile(roomId);
    const text = (await readText(file)) ?? "";
    const messages = this.parseMessages(roomId, file, text).filter(
      ({ seq }) => seq >= fromSeq && seq <= toSeq && seq < beforeSeq,
    );
    if (limit !== undefined && messages.length > limit) {
      return { messages: messages.slice(messages.length - limit), hasMore: true };
    }
    return { messages, hasMore: false };
  }

  private parseMessages(roomId: string, file: string, text: string): GroupMessage[] {
    const messages: GroupMessage[] = [];
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    for (const [index, line] of lines.entries()) {
      try {
        const message = groupMessageSchema.parse(JSON.parse(line));
        if (message.roomId !== roomId) throw new Error("Message room ID does not match filename");
        const last = messages.at(-1);
        if (last && message.seq <= last.seq) throw new Error("Message seq is not increasing");
        messages.push(message);
      } catch (error) {
        this.diagnose?.(`${file}:${index + 1}: ${String(error)}`);
      }
    }
    return messages;
  }

  private roomFile(roomId: string): string {
    return path.join(this.directory, `${groupRoomIdSchema.parse(roomId)}.json`);
  }

  private messageFile(roomId: string): string {
    return path.join(this.directory, `${groupRoomIdSchema.parse(roomId)}.messages.jsonl`);
  }

  private memoryFile(roomId: string): string {
    return path.join(this.directory, `${groupRoomIdSchema.parse(roomId)}.memory.md`);
  }

  private tasksFile(roomId: string): string {
    return path.join(this.directory, `${groupRoomIdSchema.parse(roomId)}.tasks.json`);
  }
}
