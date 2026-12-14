/**
 * Unified 1.5px stroke minimalist vector icons for the lazy-loaded Git workbench chunk.
 *
 * Kept strictly inside the async `GitWorkbench` chunk (never imported by entry modules)
 * to preserve zero synchronous shared chunks in `lib/client.js`.
 */
import type { ReactNode } from "react";

export interface GitWorkbenchIconProps {
  readonly size?: number;
  readonly className?: string;
}

const baseProps = (size: number, className?: string) => ({
  width: size,
  height: size,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  className,
  "aria-hidden": true as const,
});

export function StageIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 3.25V12.75" />
      <path d="M3.25 8H12.75" />
    </svg>
  );
}

export function UnstageIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3.5 8H12.5" />
    </svg>
  );
}

export function DiscardIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M5.75 4.25L2.75 7.25L5.75 10.25" />
      <path d="M3.25 7.25H9.25C11.32 7.25 13 8.82 13 10.75C13 12.15 12.1 13.25 10.75 13.25H8.5" />
    </svg>
  );
}

export function FolderIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M2.25 4.5C2.25 3.81 2.81 3.25 3.5 3.25H6.35L7.65 4.75H12.5C13.19 4.75 13.75 5.31 13.75 6V11.75C13.75 12.44 13.19 13 12.5 13H3.5C2.81 13 2.25 12.44 2.25 11.75V4.5Z" />
    </svg>
  );
}

export function FolderOpenIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M2.25 11.75V4.5C2.25 3.81 2.81 3.25 3.5 3.25H6.25L7.55 4.75H12C12.69 4.75 13.25 5.31 13.25 6V7" />
      <path d="M2.35 12.15L3.6 7.85C3.76 7.35 4.22 7 4.75 7H13.15C13.72 7 14.13 7.55 13.97 8.1L12.82 12.1C12.67 12.63 12.19 13 11.64 13H3.25C2.63 13 2.18 12.74 2.35 12.15Z" />
    </svg>
  );
}

export function FolderPlusIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M2.25 4.5C2.25 3.81 2.81 3.25 3.5 3.25H6.35L7.65 4.75H12.5C13.19 4.75 13.75 5.31 13.75 6V11.75C13.75 12.44 13.19 13 12.5 13H3.5C2.81 13 2.25 12.44 2.25 11.75V4.5Z" />
      <path d="M8 7.25V10.75" />
      <path d="M6.25 9H9.75" />
    </svg>
  );
}

export function RepoIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3.5 2.75H11.5C12.19 2.75 12.75 3.31 12.75 4V12.5C12.75 12.91 12.41 13.25 12 13.25H4.5C3.67 13.25 3 12.58 3 11.75V3.25C3 2.97 3.22 2.75 3.5 2.75Z" />
      <path d="M3 10.5H12.75" />
      <path d="M6 5.5H9.75" />
    </svg>
  );
}

export function TreeViewIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3 3.5H13" />
      <path d="M6.25 8H13" />
      <path d="M8.5 12.5H13" />
      <path d="M4.25 3.5V12.5H8.5" />
      <path d="M4.25 8H6.25" />
    </svg>
  );
}

export function FlatViewIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3 4H13" />
      <path d="M3 8H13" />
      <path d="M3 12H13" />
    </svg>
  );
}

export function SearchIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="7.25" cy="7.25" r="4.25" />
      <path d="M10.5 10.5L13.5 13.5" />
    </svg>
  );
}

export function ClearIcon({ size = 13, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4.5 4.5L11.5 11.5" />
      <path d="M11.5 4.5L4.5 11.5" />
    </svg>
  );
}

export function CloseIcon({ size = 13, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4.25 4.25L11.75 11.75" />
      <path d="M11.75 4.25L4.25 11.75" />
    </svg>
  );
}

export function SparkleIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 2.25L9.35 6.15L13.25 7.5L9.35 8.85L8 12.75L6.65 8.85L2.75 7.5L6.65 6.15L8 2.25Z" />
      <path d="M12.5 2.75V4.5" />
      <path d="M11.625 3.625H13.375" />
    </svg>
  );
}

export function ChevronDownIcon({ size = 13, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4.25 6.25L8 10L11.75 6.25" />
    </svg>
  );
}

export function ChevronRightIcon({ size = 13, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M6.25 4.25L10 8L6.25 11.75" />
    </svg>
  );
}

export function ChevronLeftIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M9.75 4.25L6 8L9.75 11.75" />
    </svg>
  );
}

export function PullIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 2.5V11" />
      <path d="M4.75 8L8 11.25L11.25 8" />
      <path d="M3.25 13.5H12.75" />
    </svg>
  );
}

export function PushIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 13.5V5" />
      <path d="M4.75 8L8 4.75L11.25 8" />
      <path d="M3.25 2.5H12.75" />
    </svg>
  );
}

export function RefreshIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M13 8A5 5 0 1 1 11.45 4.35" />
      <path d="M13 2.75V5.25H10.5" />
    </svg>
  );
}

export function PrevHunkIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 12.5V3.5" />
      <path d="M4.5 7L8 3.5L11.5 7" />
    </svg>
  );
}

export function NextHunkIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 3.5V12.5" />
      <path d="M4.5 9L8 12.5L11.5 9" />
    </svg>
  );
}

export function CheckIcon({ size = 13, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3.25 8.25L6.5 11.5L12.75 4.75" />
    </svg>
  );
}

export function CopyIcon({ size = 12, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="5.5" y="5.5" width="7.75" height="7.75" rx="1.5" />
      <path d="M10.5 5.5V4.25C10.5 3.42 9.83 2.75 9 2.75H4.25C3.42 2.75 2.75 3.42 2.75 4.25V9C2.75 9.83 3.42 10.5 4.25 10.5H5.5" />
    </svg>
  );
}

export function GitBranchIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="4.5" cy="3.5" r="1.75" />
      <circle cx="4.5" cy="12.5" r="1.75" />
      <circle cx="11.5" cy="5.5" r="1.75" />
      <path d="M4.5 5.25V10.75" />
      <path d="M11.5 7.25C11.5 9.25 9.8 10 6.25 10.25" />
    </svg>
  );
}

export function GitEmptyIcon({ size = 24, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle cx="7" cy="6" r="2.25" />
      <circle cx="7" cy="18" r="2.25" />
      <circle cx="17" cy="9" r="2.25" />
      <path d="M7 8.25V15.75" />
      <path d="M17 11.25C17 14 14.75 15.25 9.25 15.5" />
    </svg>
  );
}

export function DiffEmptyIcon({ size = 24, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="3.5" y="4" width="17" height="16" rx="2.5" />
      <path d="M12 4V20" />
      <path d="M6.5 9H9.5" />
      <path d="M14.5 9H17.5" />
      <path d="M16 7.5V10.5" />
      <path d="M6.5 14H9.5" />
      <path d="M14.5 14H17.5" />
    </svg>
  );
}

export function StashIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2.25" y="3" width="11.5" height="3" rx="0.75" />
      <path d="M3.25 6V12.25C3.25 12.8 3.7 13.25 4.25 13.25H11.75C12.3 13.25 12.75 12.8 12.75 12.25V6" />
      <path d="M6.25 9H9.75" />
    </svg>
  );
}

export function ExpandAllIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M5 6L8 3L11 6" />
      <path d="M5 10L8 13L11 10" />
    </svg>
  );
}

export function CollapseAllIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M5 3.5L8 6.5L11 3.5" />
      <path d="M5 12.5L8 9.5L11 12.5" />
    </svg>
  );
}

export function ClockHistoryIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="8" cy="8" r="5.25" />
      <path d="M8 5.25V8.25L10.25 9.5" />
    </svg>
  );
}

export function SplitPaneIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2.25" y="3" width="11.5" height="10" rx="1.5" />
      <path d="M8 3V13" />
    </svg>
  );
}

export function UnifiedPaneIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2.25" y="3" width="11.5" height="10" rx="1.5" />
      <path d="M4.75 6.25H11.25" />
      <path d="M4.75 9.75H9.25" />
    </svg>
  );
}

export function LockIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="3.5" y="7.25" width="9" height="6" rx="1.25" />
      <path d="M5.5 7.25V5.25C5.5 3.87 6.62 2.75 8 2.75C9.38 2.75 10.5 3.87 10.5 5.25V7.25" />
    </svg>
  );
}

export function UnlockIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="3.5" y="7.25" width="9" height="6" rx="1.25" />
      <path d="M5.5 7.25V5.25C5.5 3.87 6.62 2.75 8 2.75C9.02 2.75 9.89 3.36 10.28 4.25" />
    </svg>
  );
}

export function ArrowLeftIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M12.5 8H3.5" />
      <path d="M7 4.5L3.5 8L7 11.5" />
    </svg>
  );
}

export function ArrowRightIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3.5 8H12.5" />
      <path d="M9 4.5L12.5 8L9 11.5" />
    </svg>
  );
}

export function DoubleChevronRightIcon({ size = 12, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4.25 4.5L7.75 8L4.25 11.5" />
      <path d="M8.5 4.5L12 8L8.5 11.5" />
    </svg>
  );
}

export function TrashIcon({ size = 13, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3 4.5H13" />
      <path d="M6 4.5V3.25C6 2.84 6.34 2.5 6.75 2.5H9.25C9.66 2.5 10 2.84 10 3.25V4.5" />
      <path d="M4.5 4.5L5.1 12.25C5.15 12.82 5.63 13.25 6.2 13.25H9.8C10.37 13.25 10.85 12.82 10.9 12.25L11.5 4.5" />
    </svg>
  );
}

export function ApplyStashIcon({ size = 13, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 2.75V10.25" />
      <path d="M5 7.5L8 10.5L11 7.5" />
      <path d="M3.25 13H12.75" />
    </svg>
  );
}

export function PopStashIcon({ size = 13, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 10.25V2.75" />
      <path d="M5 5.5L8 2.5L11 5.5" />
      <path d="M3.25 13H12.75" />
    </svg>
  );
}

export function MoreHorizontalIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)} fill="currentColor" stroke="none">
      <circle cx="3.5" cy="8" r="1.2" />
      <circle cx="8" cy="8" r="1.2" />
      <circle cx="12.5" cy="8" r="1.2" />
    </svg>
  );
}

export function AlertTriangleIcon({ size = 13, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 2.5L13.75 12.75H2.25L8 2.5Z" />
      <path d="M8 6.25V9.25" />
      <circle cx="8" cy="11.25" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function UnfoldAllIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M5.25 5.25L8 2.5L10.75 5.25" />
      <path d="M5.25 10.75L8 13.5L10.75 10.75" />
      <path d="M3 8H13" />
    </svg>
  );
}

export function FoldAllIcon({ size = 14, className }: GitWorkbenchIconProps): ReactNode {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M5.25 3L8 5.75L10.75 3" />
      <path d="M5.25 13L8 10.25L10.75 13" />
      <path d="M3 8H13" />
    </svg>
  );
}
