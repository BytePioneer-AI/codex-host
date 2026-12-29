import {
  harnessAccountInspectParamsSchema,
  harnessAccountInspectResultSchema,
  type HarnessAccountInspectParams,
} from "@codexhost/shared-contracts";

/** Negotiate once per connection. An older Host can still supply the unscoped list,
 * but a failed per-source request must never be retried as a whole-Harness read. */
export function createAccountInspector(
  send: (params: HarnessAccountInspectParams) => Promise<unknown>,
  isInvalidParams: (error: unknown) => boolean,
) {
  let metadata = true;
  return async (input: HarnessAccountInspectParams) => {
    const params = harnessAccountInspectParamsSchema.parse(input);
    if (metadata) {
      try {
        return harnessAccountInspectResultSchema.parse(
          await send({ ...params, includeSnapshotMetadata: true }),
        );
      } catch (error) {
        if (params.billingSourceId || !isInvalidParams(error)) throw error;
        metadata = false;
      }
    }
    return harnessAccountInspectResultSchema.parse(await send(params));
  };
}
