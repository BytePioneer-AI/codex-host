import { z } from "zod";
export {
  webToolOutputPreviews,
  type WebToolOutputPreview,
  type WebToolOutputReference,
} from "./web-constants.js";

/** A tool text fragment in one immutable Web rendering generation. Not an access credential. */
export const webToolOutputReferenceSchema = z.object({
  sessionId: z.string().min(1),
  epoch: z.string().min(1),
  turn: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
  callId: z.string().min(1),
  part: z.number().int().nonnegative(),
  version: z.string().min(1),
});
export const webToolOutputPreviewSchema = z.object({
  reference: webToolOutputReferenceSchema,
  length: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
