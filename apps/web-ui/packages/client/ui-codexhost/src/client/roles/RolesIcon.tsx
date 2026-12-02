/** Sidebar entry glyph for the Roles gallery panel. */
import type { ReactNode } from "react";
import { RoleBadgeGlyph } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";

export function RolesIcon({ size }: PropsRuntime<"sidebar.panellist">): ReactNode {
  return <RoleBadgeGlyph size={size} />;
}
