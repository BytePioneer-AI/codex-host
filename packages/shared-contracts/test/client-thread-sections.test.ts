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
  const move = { threadId: "thread", sectionId: section.id, beforeThreadId: null };
  expect(clientThreadSectionMoveSchema.parse({ ...move, extra: true })).toEqual(move);
  expect(clientThreadSectionMoveSchema.safeParse({ ...move, beforeThreadId: 42 }).success).toBe(
    false,
  );
  expect(
    clientThreadSectionMoveSchema.safeParse({ ...move, expectedSourceSectionId: null }).success,
  ).toBe(false);
  expect(
    clientThreadSectionMoveSchema.safeParse({ ...move, expectedSourceSectionId: section.id })
      .success,
  ).toBe(false);
  const removal = { threadId: move.threadId, sectionId: null, expectedSourceSectionId: section.id };
  expect(clientThreadSectionMoveSchema.parse({ ...removal, extra: true })).toEqual(removal);
});
