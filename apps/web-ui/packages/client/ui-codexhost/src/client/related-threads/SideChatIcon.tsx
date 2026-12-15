/** Side Chat bubble-plus icons matching official Codex Desktop iconography. */
import type { ReactNode } from "react";
import type { IconProps } from "@deepseek-ai/dsh-client-ui-primitives";

/** Crisp monochrome SVG chat bubble with a centered plus for tabs, lists, and badges. */
export function SideChatBranchIcon({ size = 16, className }: IconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M10.56 12.61A5.45 5.45 0 1 1 12.46 10.93Q12.7 12.1 13.15 12.95Q12.15 12.85 10.56 12.61Z" />
      <path d="M8 5.65v4.3M5.85 7.8h4.3" />
    </svg>
  );
}

/** 36x36 right-sidebar guide artwork aligned with `GuideArtworkFiles` / `GuideArtworkBrowser`. */
export function GuideArtworkSideChat({ size = 36, className }: IconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M22.65 26.34A9.9 9.9 0 1 1 26.21 23.14Q26.6 25.3 27.45 26.9Q25.6 26.75 22.65 26.34Z" />
      <path d="M18 13.8v7.6M14.2 17.6h7.6" />
    </svg>
  );
}
