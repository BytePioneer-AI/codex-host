import { isAbsoluteWorkspacePath, pathPartsOf } from "@deepseek-ai/dsh-util-workspace-path";
import type { ChatFileMentions } from "@deepseek-ai/dsh-client-ui-chat/client";

/** Recognize local absolute file names; network paths and ambiguous code stay inert. */
export function inlineFilePath(value: string): string | undefined {
  if (
    value.trim() !== value ||
    !isAbsoluteWorkspacePath(value) ||
    /[\x00-\x1f\x7f<>"`|*?]/u.test(value) ||
    /^[/\\]{2}/u.test(value) ||
    /\s--?[A-Za-z0-9]/u.test(value) ||
    /[;&]/u.test(value)
  )
    return undefined;
  const name = value.split(/[/\\]/u).at(-1) ?? "";
  return /\.[\p{L}\p{N}]{1,16}$/u.test(name) ? value : undefined;
}

/** Use the viewed Thread's opener, including its Host identity and normal preview errors. */
export const chatFileMentions: ChatFileMentions = {
  forClosing: (owner) => ({
    resolve: (value) => {
      const path = inlineFilePath(value);
      if (path === undefined) return undefined;
      return { label: pathPartsOf(path).name, title: path, open: () => owner.openFile(path) };
    },
  }),
};
