import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";

import {
  groupMessageSchema,
  groupRoomIdSchema,
  groupRoomSchema,
  normalizeGroupRoomMaxAgentHops,
  type GroupMessage,
  type GroupRoom,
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
}
