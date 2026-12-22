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
  .refine(
    (id) => id.length <= HARNESS_THINKING_OPTION_ID_MAX_LENGTH,
    "Thinking option ID is too long",
  )
  .refine((id) => !/\p{Cc}/u.test(id), "Thinking option ID must not contain control characters")
  // Unicode mode combines valid UTF-16 pairs before checking for lone surrogates.
  .refine((id) => !/[\uD800-\uDFFF]/u.test(id), "Thinking option ID must be well-formed UTF-16")
  .brand<"HarnessThinkingOptionId">();
export type HarnessThinkingOptionId = z.infer<typeof harnessThinkingOptionIdSchema>;

export const hostInteractionIdSchema = opaqueIdSchema.brand<"HostInteractionId">();
export type HostInteractionId = z.infer<typeof hostInteractionIdSchema>;

export const REMOTE_PEER_HOST_ID_PREFIX = "remote-peer:";
export const REMOTE_PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/u;
export const remotePeerIdSchema = z.string().regex(REMOTE_PEER_ID_PATTERN);
export const remotePeerHostIdSchema = z.string().regex(/^remote-peer:[a-zA-Z0-9_-]{1,64}$/u);
export type RemotePeerHostId = z.infer<typeof remotePeerHostIdSchema>;
