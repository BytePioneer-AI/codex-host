import { z } from "zod";

import {
  HARNESS_THINKING_OPTION_ID_MAX_LENGTH,
  isValidHarnessThinkingOptionId,
} from "./thinking-id-pure.js";

export { HARNESS_THINKING_OPTION_ID_MAX_LENGTH, isValidHarnessThinkingOptionId };

const opaqueIdSchema = z.string().refine((value) => value.trim().length > 0, {
  message: "Identifier must not be empty or whitespace",
});

export const harnessIdSchema = opaqueIdSchema.brand<"HarnessId">();
export type HarnessId = z.infer<typeof harnessIdSchema>;

export const hostThreadIdSchema = opaqueIdSchema.brand<"HostThreadId">();
export type HostThreadId = z.infer<typeof hostThreadIdSchema>;

export const hostTurnIdSchema = opaqueIdSchema.brand<"HostTurnId">();
export type HostTurnId = z.infer<typeof hostTurnIdSchema>;

export const hostItemIdSchema = opaqueIdSchema.brand<"HostItemId">();
export type HostItemId = z.infer<typeof hostItemIdSchema>;

export const harnessThinkingOptionIdSchema = opaqueIdSchema
  .refine(isValidHarnessThinkingOptionId, "Invalid Thinking option ID")
  .brand<"HarnessThinkingOptionId">();
export type HarnessThinkingOptionId = z.infer<typeof harnessThinkingOptionIdSchema>;

export const hostInteractionIdSchema = opaqueIdSchema.brand<"HostInteractionId">();
export type HostInteractionId = z.infer<typeof hostInteractionIdSchema>;

export const REMOTE_PEER_HOST_ID_PREFIX = "remote-peer:";
export const REMOTE_PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/u;
export const remotePeerIdSchema = z.string().regex(REMOTE_PEER_ID_PATTERN);
export const remotePeerHostIdSchema = z.string().regex(/^remote-peer:[a-zA-Z0-9_-]{1,64}$/u);
export type RemotePeerHostId = z.infer<typeof remotePeerHostIdSchema>;

export const remoteGroupRoomIdSchema = z.string().regex(/^remote:[A-Za-z0-9_-]{8,512}$/u);
export const groupRoomIdSchema = z.union([z.uuidv4(), remoteGroupRoomIdSchema]);
export const groupMemberIdSchema = z.uuidv4();
export type GroupRoomId = z.infer<typeof groupRoomIdSchema>;
export type GroupMemberId = z.infer<typeof groupMemberIdSchema>;
