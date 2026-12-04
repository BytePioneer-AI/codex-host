import { createContext, useContext, type ReactNode } from "react";

const PortalContainerContext = createContext<HTMLElement | null>(null);

/** Override the portal target container (used when mounted inside a ShadowRoot). */
export function PortalContainerProvider({
  container,
  children,
}: {
  readonly container: HTMLElement | null;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <PortalContainerContext.Provider value={container}>{children}</PortalContainerContext.Provider>
  );
}

/** Return the active portal container, defaulting to `document.body`. */
export function usePortalContainer(): HTMLElement {
  return useContext(PortalContainerContext) ?? document.body;
}
