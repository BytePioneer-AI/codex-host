/** Host lookup for folders dropped onto the composer, and the codec for their chips. */
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import {
  HOST_PATH_REFERENCE_SOURCE,
  serializeHostPathReference,
} from "@deepseek-ai/dsh-client-ui-conversation/host-path-reference";
import { droppedFolderApi } from "./api.ts";

export function registerDroppedFolders(ctx: Context): void {
  ctx.provide("droppedFolderResolution", {
    resolve: (sessionId, folder) =>
      droppedFolderApi.resolve({
        sessionId,
        name: folder.name,
        children: [...folder.children],
        complete: folder.complete,
        ...(folder.lastModified === undefined ? {} : { lastModified: folder.lastModified }),
        ...(folder.path === undefined ? {} : { path: folder.path }),
      }),
  });
  // Host path chips carry no menu; the source exists so a send can serialize them.
  ctx.effect(() =>
    ctx.inputTriggers.registerSource({
      trigger: "@",
      name: HOST_PATH_REFERENCE_SOURCE,
      showGroupTitle: false,
      codec: {
        clipboardText: (ref) => ref,
        serialize: async (ref) => serializeHostPathReference(ref),
      },
      candidates: async () => [],
      onPick: () => undefined,
    }),
  );
}
