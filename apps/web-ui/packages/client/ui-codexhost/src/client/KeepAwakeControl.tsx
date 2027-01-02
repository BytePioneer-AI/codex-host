/** Desktop-shell switch that keeps this computer awake while a task runs; absent elsewhere. */
import { useEffect, useState, type ReactNode } from "react";
import { SettingsRow, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";

interface KeepAwakeBridge {
  get(): Promise<boolean>;
  set(enabled: boolean): Promise<boolean>;
}

export function KeepAwakeControl({ t }: { t: PropsLocale<"codexhostImport">["t"] }): ReactNode {
  const bridge = (window as Window & { __codexhostKeepAwake?: KeepAwakeBridge })
    .__codexhostKeepAwake;
  const [enabled, setEnabled] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    bridge?.get().then(
      (value) => {
        if (live) setEnabled(value);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [bridge]);
  if (bridge === undefined || enabled === undefined) return null;
  return (
    <SettingsRow
      title={t("connectDevices.keepAwakeTasks")}
      description={error ?? t("connectDevices.keepAwakeTasksHint")}
      descriptionTone={error === undefined ? "default" : "error"}
      descriptionRole={error === undefined ? undefined : "alert"}
      control={
        <Switch
          label={t("connectDevices.keepAwakeTasks")}
          checked={enabled}
          disabled={busy}
          onChange={(next) => {
            setBusy(true);
            setError(undefined);
            bridge
              .set(next)
              .then(setEnabled, (cause: unknown) => {
                setError(cause instanceof Error ? cause.message : String(cause));
              })
              .finally(() => setBusy(false));
          }}
        />
      }
    />
  );
}
