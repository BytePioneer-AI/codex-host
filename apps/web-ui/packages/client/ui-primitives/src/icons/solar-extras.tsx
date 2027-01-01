import { forwardRef } from "react";
import { IconBase, type IconProps } from "@solar-icons/react/lib/index";

/** Single-weight glyphs on Solar's 24 × 24 grid. */
function lineIcon(path: string) {
  return forwardRef<SVGSVGElement, IconProps>(function LineIcon(props, ref) {
    return (
      <IconBase ref={ref} strokeWidth={1.5} {...props}>
        <path d={path} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
      </IconBase>
    );
  });
}

export const BrowserWindowIcon = lineIcon(
  "M2 12c0-7.5 1-8.5 10-8.5S22 4.5 22 12s-1 8.5-10 8.5S2 19.5 2 12ZM2.4 9h19.2M6 6.4h.1m2.9 0h.1",
);
export const CornerDownLeftIcon = lineIcon("M21 5v4c0 5-1 6-6 6H3m5-5-5 5 5 5");
export const CornerLeftUpIcon = lineIcon("M19 21h-4c-5 0-6-1-6-6V3M4 8l5-5 5 5");
export const SplitIcon = lineIcon(
  "M12 22v-7c0-5-8-4-8-10V2m-2 2 2-2 2 2m6 11c0-5 8-4 8-10V2m-2 2 2-2 2 2",
);
export const TextWrapIcon = lineIcon("M3 5h18M3 11h14a4 4 0 0 1 0 8h-5m3-3-3 3 3 3M3 18h4");

const heading = "M3 5v14M12 5v14M3 12h9";
export const Heading1Icon = lineIcon(`${heading}M16 13l3-2v8`);
export const Heading2Icon = lineIcon(`${heading}M16 13c.6-3 5-2.7 5 0 0 2-4 3-5 6h5`);
export const Heading3Icon = lineIcon(`${heading}M16 11.5c5-2.3 7 3.5 2 3.5 5 0 3 5.8-2 3.5`);

const file = "M13 2H10C4.8 2 4 3 4 8v8c0 5 1 6 6 6h4c5 0 6-1 6-6V9L13 2Zm0 0v3c0 3 .8 4 4 4h3";
export const FileDiffIcon = lineIcon(`${file}M7 10h4M9 8v4M8 16h8`);
export const PdfFileIcon = lineIcon(
  `${file}M12 12c-1-3-2-1-1 1s3 4 5 3-1-2-5 0-4 4-2 2c1-1 2-3 3-6Z`,
);

/** Clean minimalist capsule microphone on Solar's 24 × 24 grid (no cluttered inner grill lines). */
export const MinimalMicrophoneIcon = lineIcon(
  "M12 2.75a3.25 3.25 0 0 0-3.25 3.25v5.5a3.25 3.25 0 0 0 6.5 0V6A3.25 3.25 0 0 0 12 2.75ZM5.75 11.25a6.25 6.25 0 0 0 12.5 0M12 17.5v3.5M9.25 21h5.5",
);

/** Muted counterpart of {@link MinimalMicrophoneIcon} with a crisp diagonal slash break. */
export const MinimalMicrophoneOffIcon = lineIcon(
  "M8.95 4.89A3.25 3.25 0 0 1 15.25 6v5.5M8.75 11.5a3.25 3.25 0 0 0 3.75 3.21M5.75 11.25a6.25 6.25 0 0 0 8.6 5.79M18.25 11.25c0 1.04-.25 2.02-.7 2.87M12 17.5v3.5M9.25 21h5.5M3.5 3.5l17 17",
);
