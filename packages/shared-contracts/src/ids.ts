import { z } from "zod";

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

export const HARNESS_THINKING_OPTION_ID_MAX_LENGTH = 128;

export const harnessThinkingOptionIdSchema = opaqueIdSchema
  .max(HARNESS_THINKING_OPTION_ID_MAX_LENGTH)
  .regex(/^[A-Za-z0-9._~-]+$/u, "Thinking option ID must use transport-safe characters")
  .brand<"HarnessThinkingOptionId">();
export type HarnessThinkingOptionId = z.infer<typeof harnessThinkingOptionIdSchema>;

export const hostInteractionIdSchema = opaqueIdSchema.brand<"HostInteractionId">();
export type HostInteractionId = z.infer<typeof hostInteractionIdSchema>;

export const REMOTE_PEER_HOST_ID_PREFIX = "remote-peer:";
export const REMOTE_PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/u;
export const remotePeerIdSchema = z.string().regex(REMOTE_PEER_ID_PATTERN);
export const remotePeerHostIdSchema = z.string().regex(/^remote-peer:[a-zA-Z0-9_-]{1,64}$/u);
export type RemotePeerHostId = z.infer<typeof remotePeerHostIdSchema>;
