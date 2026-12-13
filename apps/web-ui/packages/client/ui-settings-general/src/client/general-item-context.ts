import { createContext, useContext, type ReactNode } from "react";

export type RenderGeneralItemFn = (id: string) => ReactNode;

const GeneralItemRenderContext = createContext<RenderGeneralItemFn | null>(null);

export const GeneralItemRenderProvider = GeneralItemRenderContext.Provider;

export function useRenderGeneralItem(): RenderGeneralItemFn {
  const renderItem = useContext(GeneralItemRenderContext);
  if (renderItem === null) {
    throw new Error("settings.general.item renderer is unavailable outside SettingsPanel");
  }
  return renderItem;
}
