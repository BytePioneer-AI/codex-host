import { useCallback, useLayoutEffect, useState } from "react";
import type { UiCardInteractionMode } from "@codexhost/shared-contracts";

export const MAX_ACTIVE_HTML_PREVIEWS = 6;
type SetActive = (active: boolean) => void;

export function isHtmlFrameLruExempt(props: {
  interactionMode: UiCardInteractionMode;
  readonly?: boolean | undefined;
  fillContainer?: boolean | undefined;
}): boolean {
  return props.fillContainer === true || (props.interactionMode === "blocking" && !props.readonly);
}

export function createHtmlFrameLruPool(maxActive = MAX_ACTIVE_HTML_PREVIEWS) {
  const previews = new Set<SetActive>();
  return {
    get size(): number {
      return previews.size;
    },
    activate(frame: SetActive): void {
      previews.delete(frame);
      previews.add(frame);
      if (previews.size > maxActive) {
        const oldest = previews.values().next().value!;
        previews.delete(oldest);
        oldest(false);
      }
      frame(true);
    },
    touch(frame: SetActive): void {
      if (previews.delete(frame)) previews.add(frame);
    },
    delete(frame: SetActive): void {
      previews.delete(frame);
    },
  };
}

const defaultPool = createHtmlFrameLruPool();

/** Admit previews before mounting their documents. Blocking prompts and stages own their lifetime. */
export function useHtmlFrameLru(props: {
  interactionMode: UiCardInteractionMode;
  readonly?: boolean | undefined;
  fillContainer?: boolean | undefined;
}) {
  const exempt = isHtmlFrameLruExempt(props);
  const [active, setActive] = useState(false);
  useLayoutEffect(() => {
    if (exempt) return;
    defaultPool.activate(setActive);
    return () => {
      defaultPool.delete(setActive);
    };
  }, [exempt]);

  const touch = useCallback(() => {
    defaultPool.touch(setActive);
  }, []);
  return { active: exempt || active, touch, reload: () => defaultPool.activate(setActive) };
}
