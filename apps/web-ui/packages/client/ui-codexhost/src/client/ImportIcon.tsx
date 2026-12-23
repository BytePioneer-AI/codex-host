/** Sidebar entry icon for the import panel. */
import type { ReactNode } from "react";
import { Download } from "lucide-react";
import type { PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";

/**
 * Render the import glyph at the size the sidebar requests.
 * @param props - the sidebar's icon share.
 * @returns the icon element.
 */
export function ImportIcon({ size }: PropsRuntime<"sidebar.panellist">): ReactNode {
  return <Download size={size <= 16 ? 16 : 17} strokeWidth={1.85} aria-hidden="true" />;
}
