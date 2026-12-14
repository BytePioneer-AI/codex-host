/**
 * Browser half: the `file` resource provider over `remote.workspaceFiles`.
 *
 * `types.ts` is what the protocol publishes, `change-feed.ts` shares one Host
 * `changes` stream per session, `provider.ts` turns it and `stat` into a value
 * stream, and this module only wires them into `ctx.resources`.
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-gateway/client";
import type {} from "@deepseek-ai/dsh-client-resources/client";
import { ChangeFeed } from "./change-feed.ts";
import { createFileResourceProvider } from "./provider.ts";
import { OFFICE_TO_PDF_CLIENT_REMOTE } from "./office-to-pdf-descriptor.ts";

export type {
  WorkspaceFileParams,
  WorkspaceFileChangeEvidence,
  WorkspaceFileChangeHunk,
} from "./types.ts";

/** Required browser services: the resource model, the Remote carrier and its namespace. */
export const inject = ["resources", "remote", "remote.workspaceFiles"];

/**
 * Client plugin body: register the `file` provider for this plugin's lifetime.
 * @param ctx - client root context carrying `resources` and the Remote face.
 */
export async function apply(ctx: ClientContext): Promise<void> {
  const changes = new ChangeFeed(ctx.remote);
  const provider = createFileResourceProvider(ctx.remote, changes);
  ctx.effect(() => {
    const release = ctx.resources.register(provider);
    // Teardown waits for every session stream still closing, so the plugin
    // leaves no Host stream behind.
    return async () => {
      release();
      await changes.settle();
    };
  }, "workspace-files: file resource provider");
  if (ctx.get("remote.officeToPdf" as never) === undefined) {
    await ctx.remote.$mount(OFFICE_TO_PDF_CLIENT_REMOTE);
  }
}
