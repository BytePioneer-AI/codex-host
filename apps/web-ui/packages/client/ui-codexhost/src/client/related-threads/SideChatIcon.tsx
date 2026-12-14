/** Monochrome SVG conversation-branch icon for the independent Side Chat right-sidebar tab. */
import type { ReactNode } from "react";
import type { IconProps } from "@deepseek-ai/dsh-client-ui-primitives";

/** Crisp monochrome SVG showing a side conversation branching off a main thread. */
export function SideChatBranchIcon({ size = 16, className }: IconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="3.25" cy="3.25" r="1.25" />
      <circle cx="3.25" cy="12.75" r="1.25" />
      <path d="M3.25 4.5v7" />
      <path d="M3.25 10.25C3.25 8.15 4.45 6.5 6.5 6.5" />
      <rect x="6.5" y="2.75" width="7.5" height="7" rx="1.75" />
      <path d="M8.75 5.35h3M8.75 7.35h1.85" />
    </svg>
  );
}
