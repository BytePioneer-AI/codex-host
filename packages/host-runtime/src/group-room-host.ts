import { randomUUID } from "node:crypto";
import type { MappingStore } from "@codexhost/mapping-store";
import {
  DEFAULT_GROUP_MAX_AGENT_HOPS,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupsAddMemberParams,
  type GroupsCreateParams,
  type GroupsGetParams,
  type GroupsPostMessageParams,
  type GroupsReadMessagesParams,
  type GroupsRemoveMemberParams,
  type GroupsUpdateMemberParams,
  type GroupsUpdateParams,
} from "@codexhost/shared-contracts";
import { DelegationControlError, type ThreadWatchGroupSource } from "./delegation-types.js";
import { packGroupContextWithImages } from "./group-context-packer.js";
import { canonicalizeAgentGroupMentions, parseGroupMentions } from "./group-mention-parser.js";
import {
  planGroupMember,
  validateGroupRoster,
  type GroupMemberThreads,
} from "./group-room-members.js";

export type GroupRoomStore = Pick<
  MappingStore,
  | "listGroupRooms"
  | "getGroupRoom"
  | "saveGroupRoom"
  | "deleteGroupRoom"
  | "appendGroupMessage"
  | "readGroupMessages"
>;

interface GroupRoomHostOptions extends GroupMemberThreads {
  store: GroupRoomStore;
  startTurn(
    threadId: string,
    context: string,
    claimWake: () => boolean,
    imagePaths?: readonly string[],
  ): Promise<string | null>;
  activeTurn(threadId: string): string | null | undefined;
  changed(roomId: string): void;
  diagnose(error: unknown): void;
}
interface Wake {
  roomId: string;
  sourceSeq: number;
  memberId: string;
  originMemberId: string;
  epoch: number;
  hop: number;
}
type FinalText = () => string | undefined | Promise<string | undefined>;
interface Flight {
  wake: Wake;
  roomTitle: string;
  turnId?: string;
  early: Map<string, FinalText>;
  completing?: boolean;
}

const now = () => new Date().toISOString();
const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);
const wakeKey = (wake: Wake) => `${wake.roomId}:${wake.memberId}`;
const memberEpochKey = (roomId: string, memberId: string) => `${roomId}:${memberId}`;

export class GroupRoomHost {
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #pending = new Map<string, Map<string, Wake>>();
  readonly #flights = new Map<string, Flight>();
  readonly #pumps = new Set<string>();
  readonly #nudged = new Set<string>();
  readonly #brakeEpochs = new Map<string, number>();
  readonly #memberEpochs = new Map<string, number>();
  #closed = false;

  constructor(private readonly options: GroupRoomHostOptions) {}

  close(): void {
    this.#closed = true;
    this.#pending.clear();
    this.#flights.clear();
    this.#brakeEpochs.clear();
    this.#memberEpochs.clear();
  }

  #wakeValid(roomId: string, originMemberId: string, epoch: number): boolean {
    if (epoch < (this.#brakeEpochs.get(roomId) ?? 0)) return false;
    return epoch >= (this.#memberEpochs.get(memberEpochKey(roomId, originMemberId)) ?? 0);
  }

  #lock<T>(roomId: string, work: () => Promise<T>): Promise<T> {
    const result = (this.#locks.get(roomId) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.#locks.set(roomId, result);
    const clean = () => {
      if (this.#locks.get(roomId) === result) this.#locks.delete(roomId);
    };
    void result.then(clean, clean);
    return result;
  }

  async #room(roomId: string): Promise<GroupRoom> {
    const room = await this.options.store.getGroupRoom(roomId);
    if (!room) throw invalid(`Group Room not found: ${roomId}`);
    return room;
  }

  async #save(room: GroupRoom): Promise<GroupRoom> {
    room.updatedAt = now();
    const saved = await this.options.store.saveGroupRoom(room);
    this.options.changed(room.roomId);
    return saved;
  }

  async list() {
    return { rooms: await this.options.store.listGroupRooms() };
  }

  get({ roomId, beforeSeq, limit = 50 }: GroupsGetParams) {
    return this.#lock(roomId, async () => {
      const room = await this.options.store.getGroupRoom(roomId);
      if (!room) return { room: null, messages: [], hasMore: false };
      return {
        room,
        ...(await this.options.store.readGroupMessages(roomId, {
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
          limit,
        })),
      };
    });
  }

  read({ roomId, fromSeq, toSeq, limit }: GroupsReadMessagesParams) {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      if (fromSeq !== undefined && toSeq !== undefined && fromSeq > toSeq)
        throw invalid("fromSeq must not exceed toSeq");
      const { messages } = await this.options.store.readGroupMessages(roomId, {
        ...(fromSeq === undefined ? {} : { fromSeq }),
        ...(toSeq === undefined ? {} : { toSeq }),
        ...(limit === undefined ? {} : { limit }),
      });
      return { roomId, messages, totalSeq: room.lastSeq };
    });
  }

  async create(input: GroupsCreateParams) {
    const room: GroupRoom = {
      roomId: randomUUID(),
      title: input.title ?? "Group Chat",
      defaultCwd: input.defaultCwd,
      unmentionedPolicy: input.unmentionedPolicy ?? "none",
      allowAgentMentions: input.allowAgentMentions ?? true,
      maxAgentHops: input.maxAgentHops ?? DEFAULT_GROUP_MAX_AGENT_HOPS,
      lastSeq: 0,
      rosterVersion: 1,
      humanEpoch: 0,
      relayPaused: false,
      pinned: false,
      createdAt: now(),
      updatedAt: now(),
      members: [],
    };
    const plans: Awaited<ReturnType<typeof planGroupMember>>[] = [];
    for (const inputMember of input.members) {
      const plan = await planGroupMember(room, inputMember, this.options);
      room.members.push(plan.member);
      plans.push(plan);
    }
    validateGroupRoster(room);
    const createdThreads: Array<{ memberIndex: number; displayName: string; threadId: string }> =
      [];
    try {
      for (const [memberIndex, { member, start }] of plans.entries()) {
        if (start) {
          member.threadId = (await start()).threadId;
          createdThreads.push({
            memberIndex,
            displayName: member.displayName,
            threadId: member.threadId,
          });
        }
      }
      validateGroupRoster(room);
      return { room: await this.#save(room) };
    } catch (error) {
      if (createdThreads.length > 0) {
        const code = error instanceof DelegationControlError ? error.code : "DELEGATION_FAILED";
        const message = error instanceof Error ? error.message : String(error);
        const existingDetails = error instanceof DelegationControlError ? error.details : undefined;
        throw new DelegationControlError(code, message, {
          ...existingDetails,
          createdThreads,
        });
      }
      throw error;
    }
  }

  update({ roomId, ...patch }: GroupsUpdateParams) {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      if (patch.title !== undefined) room.title = patch.title;
      if (patch.unmentionedPolicy !== undefined) room.unmentionedPolicy = patch.unmentionedPolicy;
      if (patch.allowAgentMentions !== undefined)
        room.allowAgentMentions = patch.allowAgentMentions;
      if (patch.maxAgentHops !== undefined) room.maxAgentHops = patch.maxAgentHops;
      if (patch.pinned !== undefined) room.pinned = patch.pinned;
      if (patch.relayPaused !== undefined) room.relayPaused = patch.relayPaused;
      validateGroupRoster(room);
      this.#clearPending(
        roomId,
        (wake) =>
          wake.hop > 0 &&
          (room.relayPaused || !room.allowAgentMentions || wake.hop > room.maxAgentHops),
      );
      return { room: await this.#save(room) };
    });
  }

  delete({ roomId }: { roomId: string }) {
    return this.#lock(roomId, async () => {
      this.#clearPending(roomId, () => true);
      this.#brakeEpochs.delete(roomId);
      const prefix = `${roomId}:`;
      for (const key of this.#memberEpochs.keys()) {
        if (key.startsWith(prefix)) this.#memberEpochs.delete(key);
      }
      const deleted = await this.options.store.deleteGroupRoom(roomId);
      if (deleted) this.options.changed(roomId);
      return { deleted };
    });
  }

  addMember({ roomId, member: input }: GroupsAddMemberParams) {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      const { member, start } = await planGroupMember(room, input, this.options);
      room.members.push(member);
      room.rosterVersion++;
      validateGroupRoster(room);
      if (start) {
        member.threadId = (await start()).threadId;
        validateGroupRoster(room);
      }
      return { room: await this.#save(room), member };
    });
  }

  updateMember({ roomId, memberId, ...patch }: GroupsUpdateMemberParams) {
    return this.#lock(roomId, async () => {
      const room = await this.#room(roomId);
      const member = room.members.find((m) => m.memberId === memberId);
      if (!member) throw invalid("Group member not found");
      if (member.status === "removed" && patch.status !== undefined && patch.status !== "removed")
        throw invalid("Add the Thread again to rejoin the group");
      const normalizedPatch = {
        ...patch,
        ...(patch.displayName !== undefined ? { displayName: patch.displayName.trim() } : {}),
      };
      const changed = Object.entries(normalizedPatch).some(
        ([key, value]) => value !== member[key as keyof GroupMember],
      );
      if (!changed) return { room, member };
      Object.assign(member, normalizedPatch);
      room.rosterVersion++;
      validateGroupRoster(room);
      if (member.status !== "active")
        this.#clearPending(roomId, (wake) => wake.memberId === memberId);
      return { room: await this.#save(room), member };
    });
  }

  async removeMember(input: GroupsRemoveMemberParams) {
    return { room: (await this.updateMember({ ...input, status: "removed" })).room };
  }

  post(input: GroupsPostMessageParams) {
    return this.#lock(input.roomId, async () =>
      this.#publish(await this.#room(input.roomId), input),
    );
  }

  watchSource(threadId: string): ThreadWatchGroupSource | undefined {
    const flight = this.#flights.get(threadId);
    if (!flight?.turnId || flight.completing || this.options.activeTurn(threadId) !== flight.turnId)
      return undefined;
    return {
      roomId: flight.wake.roomId,
      roomTitle: flight.roomTitle,
      sourceSeq: flight.wake.sourceSeq,
    };
  }

  postFromCli(input: GroupsPostMessageParams, handles: readonly string[], threadId?: string) {
    return this.#lock(input.roomId, async () => {
      const room = await this.#room(input.roomId);
      const member = threadId
        ? room.members.find((m) => m.threadId === threadId && m.status !== "removed")
        : undefined;
      if (threadId && !member)
        throw new DelegationControlError(
          "FORBIDDEN",
          "The calling Thread is not a member of this room",
        );
      const targets = handles
        .filter((handle) => handle !== "all")
        .map((handle) => {
          const target = room.members.find((m) => m.handle === handle && m.status !== "removed");
          if (!target) throw invalid(`Unknown group handle @${handle}`);
          return target.memberId;
        });
      return this.#publish(
        room,
        {
          ...input,
          ...(handles.length ? { targetMemberIds: targets } : {}),
          ...(!member && handles.includes("all") ? { mentionAll: true } : {}),
        },
        member,
        member ? this.#flights.get(member.threadId) : undefined,
      );
    });
  }

  async #append(
    room: GroupRoom,
    entry: Omit<GroupMessage, "roomId" | "seq" | "messageId" | "createdAt">,
  ) {
    // Recover the sequence if the process exited between appending JSONL and saving the room.
    const tail = (await this.options.store.readGroupMessages(room.roomId, { limit: 1 }))
      .messages[0];
    const seq = Math.max(room.lastSeq, tail?.seq ?? 0) + 1;
    const message = await this.options.store.appendGroupMessage({
      ...entry,
      roomId: room.roomId,
      seq,
      messageId: randomUUID(),
      createdAt: now(),
    });
    room.lastSeq = seq;
    return message;
  }

  async #publish(
    room: GroupRoom,
    input: GroupsPostMessageParams,
    sender?: GroupMember,
    flight?: Flight,
    sourceTurnId?: string,
  ) {
    const senderType = sender ? "agent" : "user";
    const content = sender
      ? canonicalizeAgentGroupMentions(input.content, room.members, sender.memberId)
      : input.content;
    const parsed = parseGroupMentions({
      content,
      senderType,
      members: room.members,
      senderMemberId: sender?.memberId,
    });
    const mentionAll = !sender && (input.mentionAll === true || parsed.mentionAll);
    const active = room.members.filter(
      (m) => m.status === "active" && m.memberId !== sender?.memberId,
    );
    const named = new Set([...parsed.memberIds, ...(input.targetMemberIds ?? [])]);
    const mentioned = active.filter((m) => mentionAll || named.has(m.memberId));
    let targets = mentioned;
    if (!sender && !mentionAll && !parsed.addressed && input.targetMemberIds === undefined) {
      targets =
        room.unmentionedPolicy === "all"
          ? active
          : room.unmentionedPolicy === "last_speaker"
            ? active.filter((m) => m.memberId === room.lastSpeakerMemberId)
            : [];
    }
    const activeTurn = sender ? this.options.activeTurn(sender.threadId) : undefined;
    const matchingFlight =
      flight?.turnId && (sourceTurnId ?? activeTurn) === flight.turnId ? flight : undefined;
    const wake = matchingFlight?.wake;
    const hop = sender ? (wake?.hop ?? 0) : 0;
    const originMemberId = sender ? (wake?.originMemberId ?? sender.memberId) : "";
    const epoch = sender ? (wake?.epoch ?? room.humanEpoch) : room.humanEpoch + 1;
    const relayAllowed =
      !sender ||
      (room.allowAgentMentions &&
        !room.relayPaused &&
        this.#wakeValid(room.roomId, originMemberId, epoch) &&
        (wake
          ? wake.roomId === room.roomId && wake.memberId === sender.memberId
          : !flight && Boolean(activeTurn)));
    const breaker = Boolean(sender && relayAllowed && targets.length && hop >= room.maxAgentHops);
    const message = await this.#append(room, {
      senderType,
      content,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      mentionedMemberIds: mentioned.map((m) => m.memberId),
      hopCount: hop,
      ...(mentionAll ? { mentionAll: true } : {}),
      ...(input.replyToSeq !== undefined ? { replyToSeq: input.replyToSeq } : {}),
      ...(sender
        ? {
            senderMemberId: sender.memberId,
            senderHandle: sender.handle,
            senderName: sender.displayName,
            senderThreadId: sender.threadId,
            sourceTurnId: sourceTurnId ?? activeTurn ?? undefined,
          }
        : {}),
    });
    const wasPaused = room.relayPaused;
    if (sender) room.lastSpeakerMemberId = sender.memberId;
    else {
      room.humanEpoch = epoch;
      room.relayPaused = false;
      const roomWideBrake =
        wasPaused || mentionAll || (!parsed.addressed && input.targetMemberIds === undefined);
      if (roomWideBrake) {
        this.#brakeEpochs.set(room.roomId, epoch);
      } else {
        for (const targetId of new Set([...named, ...targets.map((m) => m.memberId)])) {
          this.#memberEpochs.set(memberEpochKey(room.roomId, targetId), epoch);
        }
      }
    }
    if (breaker) {
      room.relayPaused = true;
      await this.#append(room, {
        senderType: "system",
        content: `Automatic relay reached the ${room.maxAgentHops}-hop limit. Waiting for human input.`,
        mentionedMemberIds: [],
        hopCount: hop,
      });
    }
    const saved = await this.#save(room);
    if (breaker) {
      this.#clearPending(room.roomId, (queued) => queued.hop > 0);
    } else if (!sender) {
      this.#clearPending(
        room.roomId,
        (queued) =>
          queued.hop > 0 && !this.#wakeValid(room.roomId, queued.originMemberId, queued.epoch),
      );
    }
    if (!relayAllowed || breaker) targets = [];
    for (const member of targets)
      this.#enqueue(member.threadId, {
        roomId: room.roomId,
        sourceSeq: message.seq,
        memberId: member.memberId,
        originMemberId: sender ? originMemberId : member.memberId,
        epoch,
        hop: sender ? hop + 1 : 0,
      });
    return { room: saved, message, awakenedMemberIds: targets.map((m) => m.memberId) };
  }

  #clearPending(roomId: string, clear: (wake: Wake) => boolean) {
    for (const [threadId, wakes] of this.#pending) {
      for (const [key, wake] of wakes) if (wake.roomId === roomId && clear(wake)) wakes.delete(key);
      if (!wakes.size) this.#pending.delete(threadId);
    }
  }

  #enqueue(threadId: string, wake: Wake) {
    this.#keepWake(threadId, wake);
    this.threadIdle(threadId);
  }

  #keepWake(threadId: string, wake: Wake) {
    if (this.#closed) return;
    const wakes = this.#pending.get(threadId) ?? new Map<string, Wake>();
    const key = wakeKey(wake);
    const old = wakes.get(key);
    if (old && old.hop === 0 && wake.hop > 0) return;
    if (!old || old.epoch < wake.epoch || (old.epoch === wake.epoch && wake.hop <= old.hop)) {
      wakes.set(key, wake);
    }
    this.#pending.set(threadId, wakes);
  }

  threadIdle(threadId: string): void {
    if (this.#closed || !this.#pending.has(threadId)) return;
    if (this.#pumps.has(threadId)) {
      this.#nudged.add(threadId);
      return;
    }
    if (this.#flights.has(threadId)) return;
    this.#pumps.add(threadId);
    void this.#drain(threadId)
      .catch(this.options.diagnose)
      .finally(() => {
        this.#pumps.delete(threadId);
        if (this.#nudged.delete(threadId)) this.threadIdle(threadId);
      });
  }

  async #eligible(wake: Wake) {
    const room = await this.options.store.getGroupRoom(wake.roomId);
    if (
      !room ||
      (wake.hop > 0 &&
        (!this.#wakeValid(room.roomId, wake.originMemberId, wake.epoch) ||
          room.relayPaused ||
          !room.allowAgentMentions ||
          wake.hop > room.maxAgentHops))
    )
      return null;
    const member = room.members.find((m) => m.memberId === wake.memberId && m.status === "active");
    return member ? { room, member } : null;
  }

  async #drain(threadId: string) {
    while (!this.#closed && !this.#flights.has(threadId)) {
      if (this.options.activeTurn(threadId)) return;
      const wakes = this.#pending.get(threadId);
      const next = wakes?.entries().next().value;
      if (!wakes || !next) return;
      const [key, wake] = next;
      const prepared = await this.#lock(wake.roomId, async () => {
        if (wakes.get(key) !== wake || this.#closed) return null;
        const target = await this.#eligible(wake);
        if (!target) {
          wakes.delete(key);
          return null;
        }
        const { room, member } = target;
        const { messages } = await this.options.store.readGroupMessages(wake.roomId, {
          fromSeq: member.lastDeliveredSeq + 1,
        });
        const { context, imagePaths } = packGroupContextWithImages(room, member, messages);
        return { room, member, context, imagePaths };
      });
      if (!prepared) {
        if (!wakes.size && this.#pending.get(threadId) === wakes) this.#pending.delete(threadId);
        continue;
      }
      if (wakes.get(key) !== wake || this.#closed) continue;
      const flight: Flight = {
        wake: { ...wake },
        roomTitle: prepared.room.title,
        early: new Map(),
      };
      this.#flights.set(threadId, flight);
      // Claim only at the native send boundary. New posts can cancel or coalesce until then.
      let claimed = false;
      const claimWake = () => {
        if (this.#closed || wakes.get(key) !== wake) return false;
        wakes.delete(key);
        claimed = true;
        return true;
      };
      try {
        const turnId = await this.options.startTurn(
          threadId,
          prepared.context,
          claimWake,
          prepared.imagePaths,
        );
        if (!turnId) continue;
        flight.turnId = turnId;
        await this.#lock(wake.roomId, async () => {
          const room = await this.options.store.getGroupRoom(wake.roomId);
          const member = room?.members.find(
            (m) => m.memberId === wake.memberId && m.status !== "removed",
          );
          if (!room || !member) return;
          member.lastDeliveredSeq = prepared.room.lastSeq;
          member.lastRosterVersion = prepared.room.rosterVersion;
          await this.options.store.saveGroupRoom(room);
        });
      } catch (error) {
        if (error instanceof DelegationControlError && error.code === "THREAD_BUSY") {
          if (claimed)
            await this.#lock(wake.roomId, async () => {
              const target = await this.#eligible(wake);
              if (target) this.#keepWake(threadId, wake);
            });
          return;
        }
        if (wakes.get(key) === wake) wakes.delete(key);
        this.options.diagnose(error);
      } finally {
        if (!wakes.size && this.#pending.get(threadId) === wakes) this.#pending.delete(threadId);
        if (!flight.turnId) this.#flights.delete(threadId);
      }
      if (flight.turnId) {
        const finalText = flight.early.get(flight.turnId);
        flight.early.clear();
        if (finalText) this.turnCompleted(threadId, flight.turnId, finalText);
      }
    }
  }

  releaseFlights(predicate: (threadId: string) => boolean): void {
    for (const [threadId, flight] of this.#flights) {
      if (flight.completing || !predicate(threadId)) continue;
      this.#flights.delete(threadId);
      this.threadIdle(threadId);
    }
  }

  turnCompleted(threadId: string, turnId: string, finalText: FinalText): void {
    const flight = this.#flights.get(threadId);
    if (!flight) {
      this.threadIdle(threadId);
      return;
    }
    if (!flight.turnId) {
      flight.early.set(turnId, finalText);
      this.threadIdle(threadId);
      return;
    }
    if (flight.turnId !== turnId || flight.completing) return;
    flight.completing = true;
    void this.#complete(threadId, turnId, flight, finalText)
      .catch(this.options.diagnose)
      .finally(() => {
        this.#flights.delete(threadId);
        this.threadIdle(threadId);
      });
  }

  async #complete(threadId: string, turnId: string, flight: Flight, finalText: FinalText) {
    const { roomId, memberId } = flight.wake;
    const content = await finalText();
    if (this.#closed || !content?.trim()) return;
    await this.#lock(roomId, async () => {
      const room = await this.options.store.getGroupRoom(roomId);
      const sender = room?.members.find(
        (m) => m.memberId === memberId && m.threadId === threadId && m.status !== "removed",
      );
      if (room && sender) await this.#publish(room, { roomId, content }, sender, flight, turnId);
    });
  }
}
