import { useCallback, useLayoutEffect, useState } from "react";
import type { UiCardInteractionMode } from "@codexhost/shared-contracts";

const MAX_ACTIVE_PREVIEWS = 6;
type SetActive = (active: boolean) => void;
const previews = new Set<SetActive>();

function activate(frame: SetActive): void {
  previews.delete(frame);
  previews.add(frame);
  if (previews.size > MAX_ACTIVE_PREVIEWS) {
    const oldest = previews.values().next().value!;
    previews.delete(oldest);
    oldest(false);
  }
  frame(true);
}

/** Admit previews before mounting their documents. Blocking prompts and stages own their lifetime. */
export function useHtmlFrameLru(props: {
  interactionMode: UiCardInteractionMode;
  readonly?: boolean | undefined;
  fillContainer?: boolean | undefined;
}) {
  const exempt =
    props.fillContainer === true || (props.interactionMode === "blocking" && !props.readonly);
  const [active, setActive] = useState(false);
  useLayoutEffect(() => {
    if (exempt) return;
    activate(setActive);
    return () => {
      previews.delete(setActive);
    };
  }, [exempt]);

  const touch = useCallback(() => {
    if (previews.delete(setActive)) previews.add(setActive);
  }, []);
  return { active: exempt || active, touch, reload: () => activate(setActive) };
}
