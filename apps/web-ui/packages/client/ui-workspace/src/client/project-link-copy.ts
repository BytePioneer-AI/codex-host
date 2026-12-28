import {
  writeAsyncClipboard,
  type AsyncClipboardResult,
} from "@deepseek-ai/dsh-client-ui-primitives";

export interface ProjectLinkCopierOptions {
  readonly fetchProjectLink: (workspaceId: string) => Promise<string | undefined>;
  readonly notify: (copied: boolean) => void;
  readonly writeAsync?: (
    loadText: () => Promise<string | undefined>,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<AsyncClipboardResult>;
}

/**
 * Serializes project-link copy clicks with a monotonic sequence guard so a
 * slower earlier RPC can never overwrite the clipboard or toast of a later
 * click, while starting the clipboard write synchronously in the click turn
 * to preserve browser transient user activation.
 */
export function createProjectLinkCopier(options: ProjectLinkCopierOptions): {
  copy(workspaceId: string): Promise<AsyncClipboardResult>;
  dispose(): void;
} {
  let activeSeq = 0;
  let activeController: AbortController | null = null;
  const writeAsync = options.writeAsync ?? writeAsyncClipboard;

  const abortActive = (): void => {
    activeController?.abort();
    activeController = null;
  };

  return {
    async copy(workspaceId: string): Promise<AsyncClipboardResult> {
      const seq = (activeSeq += 1);
      abortActive();
      const controller = new AbortController();
      activeController = controller;

      const result = await writeAsync(() => options.fetchProjectLink(workspaceId), {
        signal: controller.signal,
      });

      if (activeController === controller) {
        activeController = null;
      }
      if (seq !== activeSeq || result === "aborted") {
        return "aborted";
      }
      options.notify(result === "copied");
      return result;
    },
    dispose(): void {
      activeSeq += 1;
      abortActive();
    },
  };
}
