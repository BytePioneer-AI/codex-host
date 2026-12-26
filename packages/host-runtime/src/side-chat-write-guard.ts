import {
  getCallerAuthContext,
  DelegationControlError,
  type DelegationControlRegistration,
} from "./delegation-types.js";
import { parseThreadReferenceInput } from "./remote-peer-delegation.js";

/**
 * Blocks an attached side chat from mutating (sending, cancelling, renaming, answering, or mailing)
 * its parent thread through the host control plane while keeping read-only access and self-writes open.
 */
export async function assertCallerMayMutateThread(
  registrations: Iterable<DelegationControlRegistration>,
  input: { readonly callerThreadId?: string | undefined; readonly threadId: string },
): Promise<void> {
  const authContext = getCallerAuthContext(input);
  if (authContext?.kind === "external-client") return;
  const effectiveCallerId =
    authContext?.kind === "agent"
      ? (authContext.boundThreadId ?? input.callerThreadId)
      : input.callerThreadId;
  if (!effectiveCallerId) return;
  const normalizedTarget = input.threadId.startsWith("thread://")
    ? parseThreadReferenceInput(input.threadId).threadId
    : input.threadId;
  if (effectiveCallerId === normalizedTarget) return;
  for (const registration of registrations) {
    if (!registration.attachedParent) continue;
    const parentId = await registration.attachedParent(effectiveCallerId);
    if (parentId === normalizedTarget) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "Attached side chat cannot mutate its parent thread",
      );
    }
  }
}
