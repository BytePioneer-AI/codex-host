/** Controls are mounted only for authenticated local access to a background Web. */
import { useEffect, useState, type ReactNode } from "react";
import { SettingsRow, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { WebAccessState, WebBackgroundState } from "@codexhost/shared-contracts";
import { useConnectDevicesAdapter } from "./connect-devices-host-adapter.ts";

type Translate = PropsLocale<"codexhostImport">["t"];

export interface DirectRestart {
  /** The listening state Web is restarting into, or null when it is not restarting. */
  target: boolean | null;
  error: string | undefined;
  start: (enabled: boolean) => void;
  fail: (message: string | undefined) => void;
}

/** Waits for Web to return with the requested listener before offering connection links. */
export function useDirectRestart(
  restored: (data: WebAccessState) => void,
  timeoutMessage: string,
): DirectRestart {
  const adapter = useConnectDevicesAdapter();
  const [target, setTarget] = useState<boolean | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (target === null) return;
    let cancelled = false;
    const deadline = Date.now() + 60_000;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const data = await adapter.accessToken.get();
        if (cancelled) return;
        if (data.background?.lan === target) {
          restored(data);
          setTarget(null);
          return;
        }
      } catch (cause) {
        if (cancelled) return;
        // Connection failures are expected while the supervisor restarts Web.
        if (!adapter.isTransientRestartError(cause)) {
          setError(cause instanceof Error ? cause.message : String(cause));
          setTarget(null);
          return;
        }
      }
      if (Date.now() >= deadline) {
        setError(timeoutMessage);
        setTarget(null);
        return;
      }
      if (!cancelled)
        timer = setTimeout(() => {
          void check();
        }, 1_000);
    };
    timer = setTimeout(() => {
      void check();
    }, 1_000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [adapter, target, restored, timeoutMessage]);
  return { target, error, start: setTarget, fail: setError };
}

export function AutostartControl({
  state,
  disabled,
  restored,
  t,
}: {
  state: WebBackgroundState;
  disabled: boolean;
  restored: (data: WebAccessState) => void;
  t: Translate;
}): ReactNode {
  const adapter = useConnectDevicesAdapter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const issue =
    error ?? (state.autostart.status === "invalid" ? state.autostart.reason : undefined);
  return (
    <SettingsRow
      data-background-controls=""
      title={t("connectDevices.autostart")}
      description={issue}
      descriptionTone={issue !== undefined ? "error" : "default"}
      descriptionRole={error !== undefined ? "alert" : undefined}
      control={
        <Switch
          label={t("connectDevices.autostart")}
          checked={state.autostart.status === "on"}
          disabled={busy || disabled}
          onChange={(enabled) => {
            setBusy(true);
            setError(undefined);
            void adapter.accessToken
              .autostart(enabled)
              .then(async () => {
                restored(await adapter.accessToken.get());
              })
              .catch((cause: unknown) => {
                setError(cause instanceof Error ? cause.message : String(cause));
              })
              .finally(() => setBusy(false));
          }}
        />
      }
    />
  );
}
