/** Loading mark shown on a phone while a main panel's page chunk arrives. */
import type { ReactNode } from "react";
import { StateDot } from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./PanelPageFallback.module.css";

export function PanelPageFallback({ label }: { readonly label: string }): ReactNode {
  return (
    <div className={css.fallback} role="status" aria-busy="true" aria-label={label}>
      <StateDot state="ongoing" size={20} />
    </div>
  );
}
