import type { GroupMember, GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import { packGroupContextWithImages } from "./group-context-packer.js";
import { GroupWakeSuperseded } from "./group-native-turns.js";
import type { GroupRoomLocks } from "./group-room-locks.js";

/** Reserve only the selected message. The caller persists this before native dispatch. */
export function reserveGroupSteer(
  room: GroupRoom,
  member: GroupMember,
  message: GroupMessage,
  flight: { turnId?: string; isPrivate?: boolean },
  expectedTurnId?: string,
) {
  const { turnId } = flight;
  if (
    !turnId ||
    (expectedTurnId !== undefined && expectedTurnId !== turnId) ||
    Boolean(flight.isPrivate) !== (message.visibleToMemberIds !== undefined) ||
    member.steeredSeqs?.includes(message.seq) ||
    member.acknowledgedSeqs?.includes(message.seq)
  )
    return;
  const { context, imagePaths, packedMessageCount } = packGroupContextWithImages(room, member, [
    message,
  ]);
  if (packedMessageCount !== 1) return;
  member.steeredSeqs = [...(member.steeredSeqs ?? []), message.seq];
  return {
    turnId,
    context,
    imagePaths,
    memberId: member.memberId,
    viaPeer: member.hostId !== undefined,
  };
}

export function releaseGroupSteer(member: GroupMember, seq: number): boolean {
  if (!member.steeredSeqs?.includes(seq)) return false;
  const other = member.steeredSeqs.filter((n) => n !== seq);
  if (other.length) member.steeredSeqs = other;
  else delete member.steeredSeqs;
  return true;
}

export function unconfirmedSteerNotice(member: GroupMember, seq: number) {
  return {
    senderType: "system" as const,
    content:
      "Could not confirm delivery of #" +
      seq +
      " to " +
      member.displayName +
      ". Check the member's Turn before resending.",
    mentionedMemberIds: [],
    visibleToMemberIds: [member.memberId],
    hopCount: 0,
  };
}

type Result = boolean | "unconfirmed";

/** One Flight can outlive several interruptions. Only actual native acknowledgements
 * authorize additional user inputs when extracting a public group reply. */
export class GroupSteerReceipts {
  // Native history is ordered by input, even when a later receipt arrives first.
  readonly #inputs = new Set<Promise<string | undefined>>();

  async send(
    locks: GroupRoomLocks,
    roomId: string,
    reservation: NonNullable<ReturnType<typeof reserveGroupSteer>>,
    current: () => boolean,
    submit: (beforeSend: () => void) => Promise<Result>,
    recoverRefusal: () => Promise<void>,
    diagnose: (error: unknown) => void,
  ): Promise<Result> {
    const input = Promise.withResolvers<string | undefined>();
    this.#inputs.add(input.promise);
    const released = Promise.withResolvers<"unconfirmed">();
    const receipt = locks
      .steer(
        roomId,
        reservation.memberId,
        (beforeSend) =>
          submit(() => {
            if (!current()) throw new GroupWakeSuperseded();
            beforeSend(reservation.viaPeer);
          }),
        () => released.resolve("unconfirmed"),
        recoverRefusal,
      )
      .catch((error: unknown) => {
        diagnose(error);
        return false;
      })
      .then((result) => {
        if (result !== true) this.#inputs.delete(input.promise);
        input.resolve(result === true ? reservation.context : undefined);
        return result;
      });
    return Promise.race([receipt, released.promise]);
  }

  async confirmed(): Promise<readonly string[] | undefined> {
    const inputs = (await Promise.all(this.#inputs)).filter((text) => text !== undefined);
    return inputs.length ? inputs : undefined;
  }
}
