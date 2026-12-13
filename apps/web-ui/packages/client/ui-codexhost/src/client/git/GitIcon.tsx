/** Monochrome Git icons and fixed-palette guide artwork for the right sidebar. */
import type { ReactNode } from "react";
import type { IconProps } from "@deepseek-ai/dsh-client-ui-primitives";

/** Compact monochrome Git branch glyph for tab chips, toolbars, and branch pickers. */
export function GitBranchIcon({ size = 16, className }: IconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.45}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="4.5" cy="3.5" r="1.75" />
      <circle cx="4.5" cy="12.5" r="1.75" />
      <circle cx="11.5" cy="6" r="1.75" />
      <path d="M4.5 5.25V10.75" />
      <path d="M11.5 7.75C11.5 10.1 9.5 11.25 6.25 11.25H4.5" />
    </svg>
  );
}

/** Fixed-palette 36x36 artwork matching `GuideArtworkFiles` / `GuideArtworkBrowser`. */
export function GuideArtworkGit({ size = 36, className }: IconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      aria-hidden="true"
      className={className}
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M12.5 13V23" stroke="#F06449" strokeWidth="2.2" strokeLinecap="round" />
      <path
        d="M23.5 15.5C23.5 19.6 20.4 21.8 15.2 21.8H12.5"
        stroke="#FF9178"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <circle cx="12.5" cy="10" r="3.1" fill="#F06449" />
      <circle cx="12.5" cy="26" r="3.1" fill="#F06449" />
      <circle cx="23.5" cy="12.5" r="3.1" fill="#FF9178" />
    </svg>
  );
}
