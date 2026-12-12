import clsx from "clsx";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import type { GroupNode } from "../tree.ts";
import css from "./Rows.module.css";

type RemoteHost = NonNullable<GroupNode["remote"]>;

export function HostBadge({
  host,
  variant = "workspace",
  t,
}: {
  host?: (Pick<RemoteHost, "hostId"> & Partial<RemoteHost>) | undefined;
  variant?: "workspace" | "session";
  t: WorkspaceBrowserProps["t"];
}) {
  const label = host?.displayName ?? host?.hostId ?? t("host.local");
  const status =
    host?.state === "connected"
      ? t("host.connected")
      : host?.state === "connecting"
        ? t("host.connecting")
        : host?.state !== undefined
          ? t("host.disconnected")
          : undefined;
  const description = status === undefined ? label : `${label} · ${status}`;
  const color = host !== undefined ? resolveRemotePeerColor(host.hostId, host.color) : undefined;
  return (
    <span
      className={clsx(css.hostBadge, variant === "session" && css.hostBadgeSession)}
      data-host-id={host?.hostId ?? "local"}
      data-state={host?.state ?? (host === undefined ? "local" : "unknown")}
      data-color={color}
      role="img"
      aria-label={description}
      title={description}
    >
      {host !== undefined && <span className={css.hostDot} aria-hidden="true" />}
      <span className={css.hostLabel}>{label}</span>
    </span>
  );
}
