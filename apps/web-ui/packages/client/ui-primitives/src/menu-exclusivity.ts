/**
 * Document-level menu exclusivity so opening one floating menu (including the
 * composer command/trigger menu) dismisses any other open floating menu.
 */

interface MenuOpenDetail {
  readonly source: object;
  readonly trigger: Element | null;
}

const MENU_OPEN_EVENT = "dsh:menu-open";

export function announceMenuOpen(source: object, trigger: Element | null = null): void {
  if (typeof document === "undefined") return;
  document.dispatchEvent(
    new CustomEvent<MenuOpenDetail>(MENU_OPEN_EVENT, {
      detail: { source, trigger },
    }),
  );
}

export function subscribeMenuOpen(
  source: object,
  onOtherOpen: (trigger: Element | null) => void,
): () => void {
  if (typeof document === "undefined") return () => undefined;
  const listener = (event: Event): void => {
    const detail = (event as CustomEvent<MenuOpenDetail>).detail;
    if (!detail || detail.source === source) return;
    onOtherOpen(detail.trigger);
  };
  document.addEventListener(MENU_OPEN_EVENT, listener);
  return () => {
    document.removeEventListener(MENU_OPEN_EVENT, listener);
  };
}
