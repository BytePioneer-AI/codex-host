/** Compact Harness icon resolver shared by Role collectible cards and the Role editor. */
import { useSyncExternalStore, type ReactNode } from "react";
import {
  harnessIconSources,
  harnessIconSourcesVersion,
  IconDataOutlineRegular,
  RemotePluginIcon,
  RoleBadgeGlyph,
  subscribeHarnessIconSources,
} from "@deepseek-ai/dsh-client-ui-primitives";

export interface RoleHarnessIconProps {
  readonly harnessId?: string | undefined;
  readonly hostId?: string | undefined;
  readonly size?: number;
  readonly className?: string | undefined;
}

export function RoleHarnessIcon({
  harnessId,
  hostId,
  size = 14,
  className,
}: RoleHarnessIconProps): ReactNode {
  useSyncExternalStore(
    subscribeHarnessIconSources,
    harnessIconSourcesVersion,
    harnessIconSourcesVersion,
  );
  if (!harnessId) {
    return <RoleBadgeGlyph size={size} className={className} />;
  }
  const icon = harnessIconSources(harnessId, hostId);
  if (harnessId === "codex") {
    return (
      <img
        src={icon.src}
        width={size}
        height={size}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={className}
        data-native-codex-icon=""
        style={{ flex: "none", display: "block" }}
      />
    );
  }
  return (
    <RemotePluginIcon
      id={harnessId}
      src={icon.src}
      presentationUrl={icon.presentationUrl}
      {...(icon.presentation === undefined ? {} : { presentation: icon.presentation })}
      size={size}
      {...(className === undefined ? {} : { className })}
      fallback={<IconDataOutlineRegular size={size} className={className} />}
    />
  );
}
