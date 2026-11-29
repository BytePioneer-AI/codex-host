import { expect, it } from "vitest";
import {
  CLIENT_THREAD_SECTION_MUTATIONS,
  clientThreadSectionMoveSchema,
  clientThreadSectionMutationResultSchema,
  clientThreadSectionsSchema,
} from "../src/client-channel.js";

it("strips extensions from section responses without relaxing write parameters", () => {
  const appearance = { icon: null, color: "blue" };
  const section = { id: "research", name: "Research", appearance };
  const extended = { ...section, extra: true, appearance: { ...appearance, extra: true } };
  expect(
    clientThreadSectionsSchema.parse({
      threadSectionsV1: true,
      sections: [{ ...extended, threads: [] }],
      extra: true,
    }),
  ).toEqual({ threadSectionsV1: true, sections: [{ ...section, threads: [] }] });
  const confirmed = { status: "confirmed", sectionId: section.id, section, syncPending: false };
  expect(
    clientThreadSectionMutationResultSchema.parse({ ...confirmed, section: extended, extra: true }),
  ).toEqual(confirmed);
  expect(clientThreadSectionMutationResultSchema.parse({ status: "unknown", extra: true })).toEqual(
    {
      status: "unknown",
    },
  );
  expect(
    CLIENT_THREAD_SECTION_MUTATIONS.update.params.safeParse({
      sectionId: section.id,
      name: section.name,
      appearance: extended.appearance,
    }).success,
  ).toBe(false);
  for (const field of ["beforeThreadId", "expectedSourceSectionId"]) {
    expect(
      clientThreadSectionMoveSchema.safeParse({
        threadId: "thread",
        sectionId: section.id,
        [field]: null,
      }).success,
    ).toBe(false);
  }
});
