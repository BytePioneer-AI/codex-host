/** Shared vN-1 | vN visual compare flip state and `[` / `]` keyboard shortcuts for Diagram & Web viewers. */
import { useEffect, useState } from "react";
import type { ArtifactViewerMode } from "../artifacts-store.ts";

export function useVisualCompareFlip(
  mode: ArtifactViewerMode,
  resetKey: string,
): {
  readonly compareSide: "from" | "to";
  readonly setCompareSide: (side: "from" | "to") => void;
} {
  const [compareSide, setCompareSide] = useState<"from" | "to">("to");

  useEffect(() => {
    setCompareSide("to");
  }, [resetKey]);

  useEffect(() => {
    if (mode !== "compare") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "[") {
        event.preventDefault();
        setCompareSide("from");
      } else if (event.key === "]") {
        event.preventDefault();
        setCompareSide("to");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode]);

  return { compareSide, setCompareSide };
}
