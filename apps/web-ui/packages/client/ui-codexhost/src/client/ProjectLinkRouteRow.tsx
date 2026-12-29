import {
  webAccessRouteKind,
  type WebAccessRouteKind,
  type WebAccessState,
} from "@codexhost/shared-contracts";
import {
  SelectField,
  SettingsRow,
  type SelectFieldOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { connectionRouteLabel } from "./connection-route-label.ts";

export function ProjectLinkRouteRow({
  data,
  busy,
  onChange,
  t,
}: PropsLocale<"codexhostImport"> & {
  data: WebAccessState;
  busy: boolean;
  onChange: (route: WebAccessRouteKind | null) => void;
}) {
  const selected = data.projectLinkRoute;
  const available = [
    ...new Set(data.networkUrls.map(({ kind }) => webAccessRouteKind(kind, data.relay?.kind))),
  ];
  if (selected === undefined || (selected === null && available.length < 2)) return null;

  const label = (kind: WebAccessRouteKind) =>
    kind === "tailscale-https"
      ? t("connectDevices.kindTailscaleHttps")
      : t(connectionRouteLabel[kind]);
  const options: SelectFieldOption<WebAccessRouteKind | "auto">[] = [
    { value: "auto", label: t("connectDevices.projectLinkRouteAuto") },
    ...available.map((kind) => ({ value: kind, label: label(kind) })),
  ];
  const unavailable = selected !== null && !available.includes(selected);
  if (unavailable) options.push({ value: selected, label: label(selected), disabled: true });
  return (
    <SettingsRow
      title={t("connectDevices.projectLinkRoute")}
      description={unavailable ? t("connectDevices.projectLinkRouteUnavailable") : undefined}
      control={
        <SelectField<WebAccessRouteKind | "auto">
          size="sm"
          ariaLabel={t("connectDevices.projectLinkRoute")}
          value={selected ?? "auto"}
          options={options}
          disabled={busy}
          onChange={(next) => onChange(next === "auto" ? null : next)}
        />
      }
    />
  );
}
