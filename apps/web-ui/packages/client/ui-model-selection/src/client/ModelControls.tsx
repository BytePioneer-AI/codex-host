/** One composer seat with separate Fast, model/effort and native Harness controls. */
import { useSyncExternalStore } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { ModelSelectInjected } from "./slots.ts";
import { FastToggle } from "./FastToggle.tsx";
import { HarnessSelect } from "./HarnessSelect.tsx";
import { ModelSelect } from "./ModelSelect.tsx";
import css from "./HarnessSelect.module.css";

const noopSubscribe = () => () => {};
const noopHostId = () => undefined;

/** Share the existing per-session directory instead of introducing a second selected Harness state. */
export function ModelControls(
  props: ModelSelectInjected & { locked: boolean } & PropsLocale<"model">,
) {
  const { iconHost, handoff, openConnections, ...modelProps } = props;
  const remoteHostId = useSyncExternalStore(
    iconHost?.subscribe ?? noopSubscribe,
    iconHost?.getHostId ?? noopHostId,
  );
  const available = props.available && !remoteHostId?.startsWith("remote-wsl:");
  if (!available) return null;
  return (
    <div className={css.controls}>
      <FastToggle {...modelProps} available={available} />
      <ModelSelect {...modelProps} available={available} />
      <HarnessSelect
        {...modelProps}
        available={available}
        {...(iconHost === undefined ? {} : { iconHost })}
        {...(handoff === undefined ? {} : { handoff })}
        {...(openConnections === undefined ? {} : { openConnections })}
      />
    </div>
  );
}
